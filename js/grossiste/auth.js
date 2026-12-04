/**
 * Pharma-Garde v26.0 — Espace Grossiste : Authentification Supabase JWT & Annuaire Sécurisé
 * • Zéro compte démo (Ubipharm/Laborex/Africapharm supprimés), zéro _local_pwd_hash,
 *   zéro filtre .or() interpolé, CSPRNG via crypto.getRandomValues
 * • Vérification JWT obligatoire (`verifyAuthSession`), `PASSWORD_RECOVERY` (`updatePassword`)
 * • Annuaire B2B réel via RPC `get_public_wholesalers_directory` (zéro PII exposée)
 * Expose : window.GrossisteAuth
 */
(function (window) {
  'use strict';

  const SESSION_KEY = 'pharmagarde_wholesaler_session';
  const LEGACY_KEYS = [
    'pharmagarde_wholesaler_session',
    'pharmagarde_wholesalers_directory',
    'pharmagarde_wholesaler_catalog_v9',
    'pharmagarde_wholesaler_orders_v9',
    'pharmagarde_wholesaler_campaigns_v9',
    'pharmagarde_ws_credits_v11',
    'pharmagarde_ws_bl_signatures_v11',
    'pg_grossiste_auto_confirm_v95',
    'pg_b2b_restock_proposals_v95'
  ];

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function sanitizePhone(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d.slice(0, 9);
  }

  function generateCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(6);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = (Date.now() + i * 37) & 255;
    }
    let s = 'GR-';
    for (let i = 0; i < bytes.length; i++) {
      s += chars.charAt(bytes[i] % chars.length);
    }
    return s;
  }

  function validatePassword(pwd) {
    const p = String(pwd || '');
    if (p.length < 8) return 'Le mot de passe doit comporter au moins 8 caractères.';
    if (!/[A-Z]/.test(p)) return 'Le mot de passe doit contenir au moins 1 majuscule (A-Z).';
    if (!/[a-z]/.test(p)) return 'Le mot de passe doit contenir au moins 1 minuscule (a-z).';
    if (!/[0-9]/.test(p)) return 'Le mot de passe doit contenir au moins 1 chiffre (0-9).';
    return null;
  }

  function isValidWholesalerObj(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const id = String(obj.id || '');
    if (!UUID_RE.test(id)) return false;
    return true;
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return isValidWholesalerObj(parsed) ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function saveSession(wholesaler) {
    if (!isValidWholesalerObj(wholesaler)) return;
    try {
      localStorage.removeItem(SESSION_KEY);
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        id: wholesaler.id,
        wholesaler_code: wholesaler.wholesaler_code || '',
        company_name: wholesaler.company_name || '',
        manager_name: wholesaler.manager_name || '',
        license_number: wholesaler.license_number || '',
        rccm_number: wholesaler.rccm_number || '',
        email: wholesaler.email || '',
        phone: wholesaler.phone || '',
        whatsapp: wholesaler.whatsapp || '',
        city: wholesaler.city || 'Douala',
        quarter: wholesaler.quarter || '',
        address: wholesaler.address || '',
        lat: Number(wholesaler.lat) || 4.0511,
        lng: Number(wholesaler.lng) || 9.7085,
        delivery_zones: Array.isArray(wholesaler.delivery_zones) ? wholesaler.delivery_zones : [],
        min_order_amount: Number(wholesaler.min_order_amount) || 50000,
        delivery_delay_hours: Number(wholesaler.delivery_delay_hours) || 12,
        opening_hours: wholesaler.opening_hours || '07:30 - 18:30',
        status: wholesaler.status || 'open',
        is_verified: Boolean(wholesaler.is_verified),
        verification_status: wholesaler.verification_status || 'pending',
        subscription_status: wholesaler.subscription_status || 'trial',
        subscription_plan: wholesaler.subscription_plan || 'trial',
        trial_ends_at: wholesaler.trial_ends_at || null,
        subscription_expires_at: wholesaler.subscription_expires_at || null
      }));
    } catch (e) {}
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
      LEGACY_KEYS.forEach((k) => {
        try { localStorage.removeItem(k); } catch (e) {}
      });
    } catch (e) {}
  }

  /**
   * Vérifie la session JWT Supabase au démarrage et recharge le profil frais depuis `wholesalers`.
   */
  async function verifyAuthSession() {
    try {
      if (!window.supabase || !window.supabase.auth) {
        clearSession();
        return null;
      }
      const { data: sessData, error: sessErr } = await window.supabase.auth.getSession();
      const user = !sessErr && sessData && sessData.session ? sessData.session.user : null;
      if (!user || !user.id) {
        clearSession();
        return null;
      }

      const { data: wsRow, error: wsErr } = await window.supabase
        .from('wholesalers')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();

      if (wsErr || !wsRow) {
        clearSession();
        return null;
      }
      saveSession(wsRow);
      return wsRow;
    } catch (e) {
      clearSession();
      return null;
    }
  }

  /**
   * Récupère l'annuaire B2B des grossistes vérifiés via la RPC sécurisée (zéro PII, zéro faux grossiste).
   */
  async function fetchAllWholesalers() {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') return [];
    try {
      const { data, error } = await window.supabase.rpc('get_public_wholesalers_directory');
      if (error) throw error;
      return Array.isArray(data) ? data : [];
    } catch (e) {
      console.warn('[GrossisteAuth] fetchAllWholesalers error:', e);
      return [];
    }
  }

  async function login(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) {
      throw new Error('Veuillez renseigner votre email professionnel et votre mot de passe.');
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'authentification indisponible.');
    }

    const { data: authData, error: authErr } = await window.supabase.auth.signInWithPassword({
      email: cleanEmail,
      password: String(password)
    });
    if (authErr || !authData || !authData.user) {
      throw new Error('Identifiants incorrects ou compte grossiste introuvable.');
    }

    const { data: wsRow, error: wsErr } = await window.supabase
      .from('wholesalers')
      .select('*')
      .eq('id', authData.user.id)
      .maybeSingle();

    if (wsErr || !wsRow) {
      await window.supabase.auth.signOut().catch(() => {});
      throw new Error('Aucun profil Grossiste-Répartiteur associé à ce compte. Utilisez « Inscription B2B ».');
    }

    saveSession(wsRow);
    return wsRow;
  }

  async function register(payload) {
    const p = payload || {};
    const companyName = String(p.company_name || '').trim();
    const managerName = String(p.manager_name || '').trim();
    const licenseNumber = String(p.license_number || '').trim().toUpperCase();
    const rccmNumber = String(p.rccm_number || '').trim();
    const cleanEmail = String(p.email || '').trim().toLowerCase();
    const cleanPhone = sanitizePhone(p.phone);
    const cleanWa = sanitizePhone(p.whatsapp || p.phone);
    const pwd = String(p.password || '');
    const pwdConfirm = p.password_confirm !== undefined ? String(p.password_confirm || '') : pwd;

    if (!companyName || !managerName || !licenseNumber || !cleanEmail || !cleanPhone) {
      throw new Error('Veuillez remplir tous les champs obligatoires (*).');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      throw new Error('Adresse email professionnelle invalide.');
    }
    if (!/^[26]\d{8}$/.test(cleanPhone)) {
      throw new Error('Numéro de téléphone camerounais invalide (9 chiffres commençant par 6 ou 2).');
    }
    const pwdErr = validatePassword(pwd);
    if (pwdErr) throw new Error(pwdErr);
    if (pwd !== pwdConfirm) {
      throw new Error('Les deux mots de passe ne correspondent pas.');
    }
    if (!p.cgu_accepted) {
      throw new Error('Veuillez attester de votre agrément DPML/ONPC et accepter les CGU B2B.');
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'inscription indisponible.');
    }

    const minOrder = Math.max(0, Number(p.min_order_amount) || 50000);
    const delayHours = Math.min(168, Math.max(1, parseInt(p.delivery_delay_hours, 10) || 12));
    const city = String(p.city || 'Douala').trim() || 'Douala';
    const quarter = String(p.quarter || '').trim();
    const hubs = window.CAMEROON_DEPARTMENT_HUBS || {};
    const hub = hubs[city] || { lat: 4.0511, lng: 9.7085 };

    const { data: signUpData, error: signUpErr } = await window.supabase.auth.signUp({
      email: cleanEmail,
      password: pwd,
      options: { data: { role: 'wholesaler', name: companyName } }
    });
    if (signUpErr) {
      if (/already|registered|exists/i.test(signUpErr.message || '')) {
        throw new Error('Cet email professionnel est déjà enregistré. Connectez-vous avec votre mot de passe.');
      }
      throw signUpErr;
    }
    if (!signUpData || !signUpData.user || !signUpData.user.id) {
      throw new Error('Échec de création du compte utilisateur.');
    }

    const newWholesaler = {
      id: signUpData.user.id,
      wholesaler_code: generateCode(),
      company_name: companyName,
      manager_name: managerName,
      license_number: licenseNumber,
      rccm_number: rccmNumber || null,
      email: cleanEmail,
      phone: cleanPhone,
      whatsapp: cleanWa || cleanPhone,
      city,
      quarter: quarter || null,
      address: String(p.address || [quarter, city].filter(Boolean).join(', ')).trim(),
      lat: Number.isFinite(Number(p.lat)) ? Number(p.lat) : hub.lat,
      lng: Number.isFinite(Number(p.lng)) ? Number(p.lng) : hub.lng,
      delivery_zones: Array.isArray(p.delivery_zones) && p.delivery_zones.length > 0 ? p.delivery_zones : [city],
      min_order_amount: minOrder,
      delivery_delay_hours: delayHours,
      opening_hours: String(p.opening_hours || '07:30 - 18:30').trim(),
      status: 'open',
      cgu_accepted_at: new Date().toISOString()
    };

    const { data: inserted, error: insertErr } = await window.supabase
      .from('wholesalers')
      .insert([newWholesaler])
      .select('*')
      .single();

    if (insertErr) {
      throw new Error('Erreur d\'enregistrement du profil grossiste : ' + (insertErr.message || 'vérifiez les données saisies'));
    }

    const finalProfile = inserted || newWholesaler;
    saveSession(finalProfile);
    return finalProfile;
  }

  async function resetPassword(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      throw new Error('Veuillez saisir une adresse email professionnelle valide.');
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'authentification indisponible.');
    }
    const { error } = await window.supabase.auth.resetPasswordForEmail(cleanEmail, {
      redirectTo: window.location.origin + '/grossiste.html?reset=true'
    });
    if (error) throw error;
    return true;
  }

  async function updatePassword(newPassword, confirmPassword) {
    const pwdErr = validatePassword(newPassword);
    if (pwdErr) throw new Error(pwdErr);
    if (String(newPassword) !== String(confirmPassword)) {
      throw new Error('Les deux mots de passe ne correspondent pas.');
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'authentification indisponible.');
    }
    const { error } = await window.supabase.auth.updateUser({ password: String(newPassword) });
    if (error) throw error;
    await window.supabase.auth.signOut().catch(() => {});
    clearSession();
    return true;
  }

  async function signOut() {
    clearSession();
    if (window.supabase && window.supabase.auth) {
      try { await window.supabase.auth.signOut(); } catch (e) {}
    }
  }

  window.GrossisteAuth = {
    getDirectory: () => [],
    fetchAllWholesalers,
    verifyAuthSession,
    loadSession,
    saveSession,
    clearSession,
    login,
    register,
    resetPassword,
    updatePassword,
    signOut,
    validatePassword,
    sanitizePhone
  };
})(window);
