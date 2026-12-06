/**
 * Pharma-Garde v11.0 — Portail Privilégié Super-Administrateur Plateforme
 * ───────────────────────────────────────────────────────────────────────
 * • Accès privilégié sécurisé (empreintes SHA-256 individuelles + Supabase
 *   `platform_admins` + anti-bruteforce) dans les 4 espaces.
 * • Gestion Multi-Super-Administrateurs : inscrire de nouveaux Super-Admins
 *   (nom, email, rôle, code d'accès individuel SHA-256) et supprimer / révoquer
 *   un administrateur (protection contre la suppression du dernier Super-Admin).
 * • Workflow de Validation & Certification ONCP / DPML : file d'approbation
 *   pour Officines, Délégués Médicaux et Grossistes-Répartiteurs (Badge Vérifié ✓).
 * • Console Super-Admin (6 onglets) : Vue Globale, Validation ONCP/DPML,
 *   Modération Officines, Abonnements, Super-Admins, Sécurité & Audit CSV.
 *
 * Expose : window.PGAdmin
 */
(function (window) {
  'use strict';

  const SESSION_KEY = 'pharmagarde_super_admin_session';
  const VERIFY_KEY = 'pharmagarde_oncp_verifications_v11';
  const AUDIT_KEY = 'pharmagarde_super_admin_audit';
  const LOCK_KEY = 'pharmagarde_super_admin_lock';
  const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 heures

  // v28.0 : Authentification Super-Admin 100 % serveur (Edge Function `admin-auth` PBKDF2/HMAC ou Supabase Auth `super_admin`).
  // Zéro repli localStorage / empreinte locale exploitable hors-ligne.

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function currentPageSpace() {
    const p = (location.pathname || '').toLowerCase();
    if (p.includes('pharmacien')) return 'pharmacy';
    if (p.includes('medecin')) return 'doctor';
    if (p.includes('etablissement')) return 'facility';
    if (p.includes('delegue')) return 'delegate';
    if (p.includes('grossiste')) return 'wholesaler';
    return 'client';
  }

  // ── Registre Certifications ONCP / DPML ────────────────────────
  function getVerificationMap() {
    try { return JSON.parse(localStorage.getItem(VERIFY_KEY) || '{}'); } catch (e) { return {}; }
  }
  function saveVerificationMap(map) {
    try { localStorage.setItem(VERIFY_KEY, JSON.stringify(map)); } catch (e) { }
  }
  function getVerificationStatus(role, id) {
    const map = getVerificationMap();
    return map[`${role}:${id}`] || 'pending';
  }
  function isVerified(role, id) {
    return getVerificationStatus(role, id) === 'verified';
  }
  function verifiedBadge(role, id) {
    return isVerified(role, id)
      ? '<span style="display:inline-flex;align-items:center;gap:3px;padding:2px 7px;border-radius:999px;background:rgba(16,185,129,0.18);border:1px solid #10b981;color:#34d399;font-size:10px;font-weight:800;">✓ Vérifié ONCP/DPML</span>'
      : '';
  }

  function getSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || !obj.expiresAt || Date.now() > obj.expiresAt) {
        sessionStorage.removeItem(SESSION_KEY);
        return null;
      }
      return obj;
    } catch (e) { return null; }
  }

  function isAdmin() { return !!getSession(); }

  function logAudit(action, details) {
    try {
      const sess = getSession();
      const list = JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]');
      list.unshift({
        ts: new Date().toISOString(),
        actor: (sess && sess.email) || 'system',
        space: currentPageSpace(),
        action: String(action || ''),
        details: String(details || '')
      });
      localStorage.setItem(AUDIT_KEY, JSON.stringify(list.slice(0, 150)));
    } catch (e) { }
  }

  function getAuditLogs() {
    try { return JSON.parse(localStorage.getItem(AUDIT_KEY) || '[]'); } catch (e) { return []; }
  }

  function notify(msg, type) {
    if (window.PG && typeof PG.toast === 'function') { PG.toast(msg, type || 'success'); return; }
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'success');
      m.textContent = (window.I18n && I18n.translateText) ? I18n.translateText(String(msg || '')) : msg;
      t.classList.add('show');
      setTimeout(() => t.classList.remove('show'), 3600);
    }
  }

  function checkBruteForceLock() {
    try {
      const state = JSON.parse(sessionStorage.getItem(LOCK_KEY) || '{"fails":0,"until":0}');
      if (state.until && Date.now() < state.until) return Math.ceil((state.until - Date.now()) / 1000);
      return 0;
    } catch (e) { return 0; }
  }

  function recordAuthFailure() {
    try {
      const state = JSON.parse(sessionStorage.getItem(LOCK_KEY) || '{"fails":0,"until":0}');
      state.fails = (state.fails || 0) + 1;
      if (state.fails >= 5) { state.until = Date.now() + 60000; state.fails = 0; }
      sessionStorage.setItem(LOCK_KEY, JSON.stringify(state));
    } catch (e) { }
  }

  function clearAuthFailures() { try { sessionStorage.removeItem(LOCK_KEY); } catch (e) { } }

  async function authenticate(masterCode, adminEmail) {
    const lockedSec = checkBruteForceLock();
    if (lockedSec > 0) throw new Error(`Trop de tentatives. Réessayez dans ${lockedSec}s.`);

    const code = String(masterCode || '').trim();
    if (!code) throw new Error('Veuillez saisir le code maître Administrateur.');

    const cleanEmail = String(adminEmail || '').trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) {
      throw new Error('Veuillez saisir votre email Administrateur valide (ex : admin@pharmagarde.cm).');
    }
    let matchedAdmin = null;
    let serverToken = null;
    let serverErrMsg = '';

    // 1. Vérification prioritaire côté serveur via Edge Function `admin-auth` (PBKDF2 + HMAC + rate-limit IP DB)
    if (window.supabase && window.supabase.functions) {
      try {
        const { data, error } = await window.supabase.functions.invoke('admin-auth', {
          body: { action: 'login', email: cleanEmail, code, space: currentPageSpace() }
        });
        if (!error && data && data.success && data.admin) {
          matchedAdmin = data.admin;
          serverToken = data.token || null;
        } else if (data && data.error) {
          serverErrMsg = String(data.error);
        } else if (error && error.context && typeof error.context.json === 'function') {
          try {
            const j = await error.context.json();
            if (j && j.error) serverErrMsg = String(j.error);
          } catch (e) { }
        }
      } catch (e) { }
    }

    // 2. Vérification Supabase Auth + `platform_admins` (si email + mot de passe Supabase fournis)
    if (!matchedAdmin && window.supabase && cleanEmail) {
      try {
        const { data: authData } = await window.supabase.auth.signInWithPassword({ email: cleanEmail, password: code });
        if (authData && authData.user) {
          const role = authData.user.app_metadata && authData.user.app_metadata.role;
          if (role === 'super_admin' || role === 'admin') {
            matchedAdmin = { full_name: authData.user.email, email: cleanEmail, role: 'super_admin' };
          } else {
            const { data: row } = await window.supabase
              .from('platform_admins')
              .select('*')
              .eq('email', cleanEmail)
              .eq('is_active', true)
              .maybeSingle();
            if (row) matchedAdmin = row;
          }
        }
      } catch (e) { }
    }

    // v28.0 : Zéro repli localStorage hors-ligne — la vérification est strictement serveur (`admin-auth` / Supabase Auth).
    if (!matchedAdmin) {
      recordAuthFailure();
      throw new Error(serverErrMsg || 'Code ou identifiant Administrateur invalide (vérification serveur requise).');
    }

    clearAuthFailures();
    const session = {
      id: matchedAdmin.id || 'adm_session',
      full_name: matchedAdmin.full_name || 'Super Administrateur',
      role: matchedAdmin.role || 'super_admin',
      email: matchedAdmin.email || cleanEmail || 'admin@pharmagarde.cm',
      token: serverToken,
      startedAt: Date.now(),
      expiresAt: matchedAdmin.expiresAt || (Date.now() + SESSION_TTL_MS)
    };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    logAudit('ADMIN_LOGIN', `Connexion privilégiée (${session.email}) sur ${currentPageSpace()}`);
    renderFloatingBar();
    applySpacePrivileges();
    return session;
  }

  function logout() {
    const sess = getSession();
    if (sess && sess.token && window.supabase && window.supabase.functions) {
      try {
        window.supabase.functions.invoke('admin-auth', {
          body: { action: 'logout', token: sess.token, space: currentPageSpace() }
        }).catch(() => { });
      } catch (e) { }
    }
    logAudit('ADMIN_LOGOUT', 'Verrouillage et révocation session Administrateur');
    sessionStorage.removeItem(SESSION_KEY);
    const bar = document.getElementById('pg-admin-floating-bar');
    if (bar) bar.remove();
    closeModals();
    notify('🔒 Session Administrateur révoquée et verrouillée.', 'info');
  }

  // ── Privilèges & Ouverture Console dans chaque espace ───────────
  async function enterCurrentSpaceAsAdmin(customTarget) {
    if (!isAdmin()) { openUnlockModal(() => enterCurrentSpaceAsAdmin(customTarget)); return; }
    const space = currentPageSpace();
    logAudit('ADMIN_ENTER_SPACE', space);
    if (space === 'client') {
      if (window.Payment && typeof Payment.createSession === 'function') Payment.createSession('ADMIN_PASS_' + Date.now(), Payment.getSavedClientPhone ? Payment.getSavedClientPhone() : '');
      const ws = document.getElementById('welcome-screen');
      if (ws && !ws.classList.contains('hidden')) { const btn = document.getElementById('btn-espace-client'); if (btn) btn.click(); }
      if (window.App && typeof App.updateSessionUI === 'function') App.updateSessionUI();
      notify('👑 Pass Admin actif sur l\'Espace Patient', 'success');
    } else {
      openConsoleModal();
    }
  }

  function applySpacePrivileges() {
    if (!isAdmin()) return;
    if (currentPageSpace() === 'client' && window.Payment && !Payment.hasActiveSession()) {
      Payment.createSession('ADMIN_PASS_' + Date.now(), Payment.getSavedClientPhone ? Payment.getSavedClientPhone() : '');
    }
  }

  // ── Barre flottante inter-espaces ──────────────────────────────
  function renderFloatingBar() {
    let bar = document.getElementById('pg-admin-floating-bar');
    if (!isAdmin()) { if (bar) bar.remove(); return; }
    if (bar) bar.remove();
    const space = currentPageSpace();
    bar = document.createElement('div');
    bar.id = 'pg-admin-floating-bar';
    bar.className = 'pg-admin-bar';
    bar.innerHTML = `
      <span class="pg-admin-bar__badge">👑 SUPER-ADMIN</span>
      <a href="index.html" class="pg-admin-bar__btn ${space === 'client' ? 'active' : ''}">👤 Patient</a>
      <a href="pharmacien.html" class="pg-admin-bar__btn ${space === 'pharmacy' ? 'active' : ''}">🏥 Pharmacie</a>
      <a href="medecin.html" class="pg-admin-bar__btn ${space === 'doctor' ? 'active' : ''}">🩺 Médecin</a>
      <a href="etablissement.html" class="pg-admin-bar__btn ${space === 'facility' ? 'active' : ''}">🔬 Labo/Hôp.</a>
      <a href="delegue.html" class="pg-admin-bar__btn ${space === 'delegate' ? 'active' : ''}">💼 Délégué</a>
      <a href="grossiste.html" class="pg-admin-bar__btn ${space === 'wholesaler' ? 'active' : ''}">🏭 Grossiste</a>
      <span class="pg-admin-bar__sep"></span>
      <button type="button" class="pg-admin-bar__btn pg-admin-bar__btn--gold" id="pg-admin-open-console">📊 Console Super-Admin</button>
      <button type="button" class="pg-admin-bar__btn pg-admin-bar__btn--danger" id="pg-admin-lock-btn" title="Verrouiller Admin">🔒</button>
    `;
    document.body.appendChild(bar);
    document.getElementById('pg-admin-open-console').addEventListener('click', openConsoleModal);
    document.getElementById('pg-admin-lock-btn').addEventListener('click', logout);
  }

  let pendingSuccessCallback = null;
  function closeModals() {
    ['pg-admin-unlock-overlay', 'pg-admin-console-overlay'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.remove('active');
    });
  }

  function openUnlockModal(onSuccess) {
    if (isAdmin()) {
      if (typeof onSuccess === 'function') onSuccess(); else openConsoleModal();
      return;
    }
    pendingSuccessCallback = typeof onSuccess === 'function' ? onSuccess : null;
    let overlay = document.getElementById('pg-admin-unlock-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'pg-admin-unlock-overlay';
      overlay.className = 'pg-admin-modal-overlay';
      overlay.innerHTML = `
        <div class="pg-admin-modal pg-admin-modal--sm">
          <div class="pg-admin-modal__head">
            <h3 class="pg-admin-modal__title">👑 Accès Privilégié Administrateur</h3>
            <button type="button" class="btn btn--icon" id="pg-admin-unlock-close" style="color:#94a3b8;">✕</button>
          </div>
          <div class="pg-admin-modal__body">
            <p style="font-size:12.5px; color:#94a3b8; margin:0 0 14px; line-height:1.5;">
              Identifiez-vous comme Super-Administrateur Pharma-Garde pour accéder aux 6 espaces, valider les agréments ONCP/ONMC/DPML/MINSANTE et gérer l'équipe d'administrateurs.
            </p>
            <div class="form-group" style="margin-bottom:12px;">
              <label class="form-label" style="color:#fbbf24;">Email Administrateur *</label>
              <input type="email" id="pg-admin-email-input" class="form-input" placeholder="admin@pharmagarde.cm" autocomplete="username" required>
            </div>
            <div class="form-group" style="margin-bottom:14px;">
              <label class="form-label" style="color:#fbbf24;">Code d'Accès Super-Admin *</label>
              <input type="password" id="pg-admin-code-input" class="form-input" placeholder="••••••••••••" autocomplete="current-password">
            </div>
            <div id="pg-admin-unlock-err" style="display:none; color:#f87171; font-size:12px; font-weight:700; margin-bottom:10px;"></div>
            <button type="button" id="pg-admin-unlock-submit" class="btn btn--primary btn--block" style="background:linear-gradient(135deg,#fbbf24,#d97706)!important; color:#0f172a!important; border:none!important; font-weight:900;">
              🔓 Activer le Mode Administrateur
            </button>
          </div>
        </div>
      `;
      document.body.appendChild(overlay);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModals(); });
      document.getElementById('pg-admin-unlock-close').addEventListener('click', closeModals);
      const submit = async () => {
        const errEl = document.getElementById('pg-admin-unlock-err');
        const email = (document.getElementById('pg-admin-email-input').value || '').trim();
        const code = document.getElementById('pg-admin-code-input').value || '';
        errEl.style.display = 'none';
        try {
          await authenticate(code, email);
          document.getElementById('pg-admin-code-input').value = '';
          closeModals();
          notify('👑 Mode Administrateur Plateforme activé (4h)', 'success');
          if (pendingSuccessCallback) { const cb = pendingSuccessCallback; pendingSuccessCallback = null; cb(); }
          else openConsoleModal();
        } catch (err) {
          errEl.textContent = '❌ ' + (err.message || 'Accès refusé');
          errEl.style.display = 'block';
        }
      };
      document.getElementById('pg-admin-unlock-submit').addEventListener('click', submit);
      document.getElementById('pg-admin-code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    }
    overlay.classList.add('active');
    setTimeout(() => { const inp = document.getElementById('pg-admin-code-input'); if (inp) inp.focus(); }, 80);
  }

  // ════════════════════════════════════════════════════════════════
  // CONSOLE SUPER-ADMIN GLOBALE (6 ONGLETS)
  // ════════════════════════════════════════════════════════════════
  let currentConsoleTab = 'overview';

  function openConsoleModal() {
    if (!isAdmin()) { openUnlockModal(openConsoleModal); return; }
    let overlay = document.getElementById('pg-admin-console-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'pg-admin-console-overlay';
      overlay.className = 'pg-admin-modal-overlay';
      overlay.innerHTML = `
        <div class="pg-admin-modal">
          <div class="pg-admin-modal__head">
            <div>
              <h3 class="pg-admin-modal__title">👑 Console Super-Administrateur Pharma-Garde</h3>
              <div style="font-size:11.5px; color:#94a3b8; margin-top:2px;">Pilotage global · Validation ONCP/DPML · Gestion Super-Admins · Sécurité</div>
            </div>
            <button type="button" class="btn btn--icon" id="pg-admin-console-close" style="color:#94a3b8;">✕</button>
          </div>
          <div class="pg-admin-modal__tabs">
            <button type="button" class="pg-admin-tab active" data-atab="overview">📊 Vue Globale</button>
            <button type="button" class="pg-admin-tab" data-atab="revenue">💰 Revenus &amp; KPIs</button>
            <button type="button" class="pg-admin-tab" data-atab="verification">✅ Validation ONCP/DPML</button>
            <button type="button" class="pg-admin-tab" data-atab="pharmacies">🏥 Modération Officines</button>
            <button type="button" class="pg-admin-tab" data-atab="admins">👑 Super-Admins</button>
            <button type="button" class="pg-admin-tab" data-atab="subs">💳 Abonnements</button>
            <button type="button" class="pg-admin-tab" data-atab="tickets">🎫 Tickets Support</button>
            <button type="button" class="pg-admin-tab" data-atab="security">🛡️ Sécurité &amp; Audit</button>
          </div>
          <div class="pg-admin-modal__body" id="pg-admin-console-body"></div>
        </div>
      `;
      document.body.appendChild(overlay);
      overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModals(); });
      document.getElementById('pg-admin-console-close').addEventListener('click', closeModals);
      overlay.querySelectorAll('[data-atab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          currentConsoleTab = btn.getAttribute('data-atab');
          overlay.querySelectorAll('[data-atab]').forEach((b) => b.classList.toggle('active', b === btn));
          renderConsoleTab();
        });
      });
    }
    overlay.classList.add('active');
    renderConsoleTab();
  }

  async function invokeAdminAction(action, extra) {
    const sess = getSession();
    if (!window.supabase || !window.supabase.functions || !sess || !sess.token) {
      throw new Error('Session serveur Administrateur requise (verrouillez puis reconnectez-vous).');
    }
    const { data, error } = await window.supabase.functions.invoke('admin-auth', {
      body: Object.assign({ action, token: sess.token, space: currentPageSpace() }, extra || {})
    });
    if (error || !data || !data.success) {
      throw new Error((data && data.error) || (error && error.message) || ('Erreur action serveur ' + action));
    }
    return data;
  }

  async function safeCount(table, filterFn) {
    if (!window.supabase) return '—';
    try {
      let q = window.supabase.from(table).select('id', { count: 'exact', head: true });
      if (filterFn) q = filterFn(q);
      const { count, error } = await q;
      return error ? '—' : (count != null ? count : 0);
    } catch (e) { return '—'; }
  }

  async function setActorVerification(role, id, name, newStatus) {
    try {
      await invokeAdminAction('verify_actor', { role, id, name, status: newStatus });
      const map = getVerificationMap();
      map[`${role}:${id}`] = newStatus;
      saveVerificationMap(map);
      if (role === 'doctor' && window.MedecinStore && typeof MedecinStore.saveDoctorInDirectory === 'function') {
        try { MedecinStore.saveDoctorInDirectory({ id, verification_status: newStatus }); } catch (e) { }
      }
      if (role === 'facility' && window.FacilityStore && typeof FacilityStore.saveFacilityInDir === 'function') {
        try { FacilityStore.saveFacilityInDir({ id, verification_status: newStatus }); } catch (e) { }
      }
      logAudit('ONCP_ONMC_VERIFICATION', `${role} ${name} (${id}) -> ${newStatus}`);
      const labels = { verified: '✓ Certifié ONCP/ONMC/DPML', pending: '⏳ Mis en attente', rejected: '🚫 Rejeté / Suspendu' };
      notify(`${labels[newStatus] || newStatus} : ${name}`, newStatus === 'verified' ? 'success' : 'info');
      renderConsoleTab();
    } catch (err) {
      notify('❌ ' + (err && err.message ? err.message : 'Échec vérification serveur'), 'error');
    }
  }

  async function renderConsoleTab() {
    const body = document.getElementById('pg-admin-console-body');
    if (!body) return;

    // 1. VUE GLOBALE (Lecture Serveur via admin-auth -> service_role)
    if (currentConsoleTab === 'overview') {
      body.innerHTML = '<div style="text-align:center; padding:28px; color:#94a3b8;">⏳ Chargement des indicateurs plateforme...</div>';
      const t0 = performance.now();
      let k = null;
      try {
        const res = await invokeAdminAction('overview_kpis');
        k = res.kpis || {};
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }
      const pingMs = Math.round(performance.now() - t0);

      body.innerHTML = `
        <div class="pg-admin-kpi-grid">
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🏥 Officines inscrites</div><div class="pg-admin-kpi__val">${esc(k.pharmacies ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🌙 Officines de garde</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold">${esc(k.pharmacies_guard ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🩺 Médecins ONMC</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue">${esc(k.doctors ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🔬 Labos &amp; Hôpitaux</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold">${esc(k.facilities ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🔍 Demandes Patients</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue">${esc(k.requests ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">✅ Réponses / Résa</div><div class="pg-admin-kpi__val">${esc(k.responses ?? 0)} / ${esc(k.reservations ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">💼 Délégués Médicaux</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue">${esc(k.delegates ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🏭 Grossistes / Cmd B2B</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold">${esc(k.wholesalers ?? 0)} / ${esc(k.wholesaler_orders ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🚨 Alertes Rupture Actives</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold">${esc(k.active_stock_alerts ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🧪 Réservations Examens</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue">${esc(k.facility_bookings ?? 0)}</div></div>
          <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">👑 Super-Admins Actifs</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold">${esc(k.admins_active ?? 1)}</div></div>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; justify-content:space-between; padding:14px; border-radius:14px; background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.3);">
          <div>
            <div style="font-weight:800; color:#34d399; font-size:13.5px;">⚡ Navigation Rapide Inter-Espaces (Session Serveur Vérifiée)</div>
            <div style="font-size:12px; color:#94a3b8; margin-top:2px;">Latence serveur : <strong style="color:#fff;">${pingMs} ms</strong> · Compteurs temps réel PostgreSQL</div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <a href="index.html" class="btn btn--sm btn--secondary">👤 Patient</a>
            <a href="pharmacien.html?admin=1" class="btn btn--sm btn--secondary">🏥 Pharmacie</a>
            <a href="medecin.html?admin=1" class="btn btn--sm btn--secondary">🩺 Médecin</a>
            <a href="etablissement.html?admin=1" class="btn btn--sm btn--secondary">🔬 Labo/Hôp.</a>
            <a href="delegue.html?admin=1" class="btn btn--sm btn--secondary">💼 Délégué</a>
            <a href="grossiste.html?admin=1" class="btn btn--sm btn--secondary">🏭 Grossiste</a>
          </div>
        </div>
      `;
      return;
    }

    // 1B. REVENUS NOTCHPAY & KPIs (v17.0 — Lecture Serveur Sécurisée via admin-auth)
    if (currentConsoleTab === 'revenue') {
      body.innerHTML = '<div style="text-align:center; padding:28px; color:#94a3b8;">⏳ Chargement des revenus NotchPay et KPIs opérationnels...</div>';
      const sess = getSession();
      const fmtFcfa = (n) => Number(n || 0).toLocaleString('fr-FR') + ' FCFA';

      if (!window.supabase || !window.supabase.functions || !sess || !sess.token) {
        body.innerHTML = `
          <div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45);">
            <div style="font-weight:800; color:#fbbf24; margin-bottom:6px;">🔐 Session Serveur Requise</div>
            <p style="font-size:12.5px; color:#cbd5e1; margin:0;">
              Les revenus NotchPay sont lus exclusivement côté serveur (<code>service_role</code>). Verrouillez puis reconnectez-vous en mode Super-Admin connecté pour afficher les statistiques financières en direct.
            </p>
          </div>`;
        return;
      }

      try {
        const { data, error } = await window.supabase.functions.invoke('admin-auth', {
          body: { action: 'revenue_analytics', token: sess.token, space: currentPageSpace() }
        });
        if (error || !data || !data.success) {
          throw new Error((data && data.error) || (error && error.message) || 'Impossible de charger les analytics');
        }

        const t = data.totals || {};
        const bd = data.breakdown || {};
        const ops = data.operations_30d || {};
        const subsRole = data.active_subscriptions_by_role || {};
        const daily = Array.isArray(data.daily_14d) ? data.daily_14d : [];
        const txs = Array.isArray(data.recent_transactions) ? data.recent_transactions : [];
        const rems = Array.isArray(data.recent_reminders) ? data.recent_reminders : [];

        // Construction du graphique SVG 14 jours (zéro dépendance externe)
        const maxDay = Math.max(100, ...daily.map((d) => Number(d.total) || 0));
        const chartW = 680, chartH = 150, padB = 26, padT = 16;
        const barSlot = daily.length ? (chartW - 20) / daily.length : 44;
        const barW = Math.max(14, Math.floor(barSlot * 0.62));
        const svgBars = daily.map((d, i) => {
          const val = Number(d.total) || 0;
          const h = val > 0 ? Math.max(6, Math.round((val / maxDay) * (chartH - padB - padT))) : 2;
          const x = Math.round(10 + i * barSlot + (barSlot - barW) / 2);
          const y = chartH - padB - h;
          const fill = val > 0 ? 'url(#pgRevGrad)' : 'rgba(148,163,184,0.22)';
          return `
            <g>
              <title>${esc(d.date)} : ${esc(fmtFcfa(val))} (${d.count || 0} tx)</title>
              <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="4" fill="${fill}"></rect>
              ${val > 0 ? `<text x="${x + barW / 2}" y="${Math.max(11, y - 4)}" text-anchor="middle" fill="#fde68a" font-size="9" font-weight="700">${val >= 1000 ? Math.round(val / 1000) + 'k' : val}</text>` : ''}
              <text x="${x + barW / 2}" y="${chartH - 8}" text-anchor="middle" fill="#94a3b8" font-size="9.5">${esc(d.label)}</text>
            </g>`;
        }).join('');

        const totalConfirmed = Math.max(1, Number(t.all_time) || 0);
        const pct = (v) => Math.min(100, Math.round(((Number(v) || 0) / totalConfirmed) * 100));
        const typeLabel = (k) => k === 'subscription' ? '💎 Abonnement Pro' : (k === 'doctor_consultation' ? '🩺 Téléconsultation' : '⚡ Pass 24h Client');

        body.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
            <div>
              <div style="font-weight:900; color:#fbbf24; font-size:15px;">💰 Tableau de Bord Financier NotchPay &amp; KPIs</div>
              <div style="font-size:11.5px; color:#94a3b8;">Mis à jour : ${esc(new Date(data.generated_at || Date.now()).toLocaleString('fr-FR'))} · ${t.confirmed_count || 0} confirmés · ${t.pending_count || 0} en attente</div>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn--sm btn--primary" id="pg-adm-run-cron">⚡ Exécuter Cron Rappels</button>
              <button type="button" class="btn btn--sm btn--secondary" id="pg-adm-export-tx">📥 Exporter CSV</button>
              <button type="button" class="btn btn--sm btn--secondary" id="pg-adm-refresh-rev">🔄</button>
            </div>
          </div>

          <div class="pg-admin-kpi-grid">
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">💎 Volume Total Confirmé</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold" style="font-size:20px;">${esc(fmtFcfa(t.all_time))}</div></div>
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">📅 30 Derniers Jours</div><div class="pg-admin-kpi__val" style="font-size:20px;">${esc(fmtFcfa(t.last_30d))}</div></div>
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">📈 7 Derniers Jours</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue" style="font-size:20px;">${esc(fmtFcfa(t.last_7d))}</div></div>
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">☀️ Aujourd'hui</div><div class="pg-admin-kpi__val" style="font-size:20px;">${esc(fmtFcfa(t.today))}</div></div>
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">⚡ Taux Réponse Officines (30j)</div><div class="pg-admin-kpi__val pg-admin-kpi__val--gold" style="font-size:20px;">${ops.response_rate_pct || 0}%</div><div style="font-size:10.5px;color:#94a3b8;">${ops.answered_requests_count || 0}/${ops.requests_count || 0} demandes · ${ops.reservations_count || 0} résa</div></div>
            <div class="pg-admin-kpi"><div class="pg-admin-kpi__label">🛡️ Abonnements Pro Actifs</div><div class="pg-admin-kpi__val pg-admin-kpi__val--blue" style="font-size:20px;">${subsRole.total_active || 0}</div><div style="font-size:10.5px;color:#fbbf24;">${subsRole.expiring_7d || 0} expire(nt) sous 7j</div></div>
          </div>

          <div class="pg-admin-kpi" style="margin-bottom:14px;">
            <div style="font-weight:800; color:#34d399; font-size:13px; margin-bottom:8px;">📊 Encaissements Confirmés — 14 Derniers Jours (FCFA)</div>
            <div style="overflow-x:auto;">
              <svg viewBox="0 0 ${chartW} ${chartH}" style="width:100%; min-width:460px; height:auto; display:block;">
                <defs>
                  <linearGradient id="pgRevGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="#fbbf24"></stop>
                    <stop offset="100%" stop-color="#10b981"></stop>
                  </linearGradient>
                </defs>
                <line x1="8" y1="${chartH - padB}" x2="${chartW - 8}" y2="${chartH - padB}" stroke="rgba(148,163,184,0.25)" stroke-width="1"></line>
                ${svgBars}
              </svg>
            </div>
          </div>

          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(260px, 1fr)); gap:12px; margin-bottom:14px;">
            <div class="pg-admin-kpi">
              <div style="font-weight:800; color:#fbbf24; font-size:13px; margin-bottom:10px;">🧭 Répartition par Source de Revenus</div>
              ${[
            { k: 'Pass 24h Patients (100F)', v: bd.client_pass_24h?.amount || 0, c: bd.client_pass_24h?.count || 0, col: '#34d399' },
            { k: 'Téléconsultations Médecins (2 600F)', v: bd.doctor_consultation?.amount || 0, c: bd.doctor_consultation?.count || 0, col: '#60a5fa', extra: bd.doctor_consultation?.platform_fee_est ? ` · Comm. PG ~${fmtFcfa(bd.doctor_consultation.platform_fee_est)}` : '' },
            { k: 'Abonnements Pro (5 espaces)', v: bd.subscription?.amount || 0, c: bd.subscription?.count || 0, col: '#fbbf24' }
          ].map((row) => `
                <div style="margin-bottom:9px;">
                  <div style="display:flex; justify-content:space-between; font-size:11.5px; margin-bottom:3px;">
                    <span style="color:#e2e8f0; font-weight:700;">${row.k}</span>
                    <strong style="color:${row.col};">${esc(fmtFcfa(row.v))} (${row.c})</strong>
                  </div>
                  <div style="height:6px; border-radius:999px; background:rgba(148,163,184,0.16); overflow:hidden;">
                    <div style="height:100%; width:${pct(row.v)}%; background:${row.col}; border-radius:999px;"></div>
                  </div>
                  ${row.extra ? `<div style="font-size:10px; color:#94a3b8; margin-top:2px;">${esc(row.extra)}</div>` : ''}
                </div>`).join('')}
            </div>

            <div class="pg-admin-kpi">
              <div style="font-weight:800; color:#60a5fa; font-size:13px; margin-bottom:10px;">👥 Abonnements Pro Actifs par Rôle</div>
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; font-size:12px;">
                <div>🏥 Officines : <strong style="color:#fff;">${subsRole.pharmacy || 0}</strong></div>
                <div>🩺 Médecins : <strong style="color:#fff;">${subsRole.doctor || 0}</strong></div>
                <div>🔬 Labos / Hôp. : <strong style="color:#fff;">${subsRole.facility || 0}</strong></div>
                <div>💼 Délégués : <strong style="color:#fff;">${subsRole.delegate || 0}</strong></div>
                <div>🏭 Grossistes : <strong style="color:#fff;">${subsRole.wholesaler || 0}</strong></div>
                <div>⏳ Expirent ≤ 7j : <strong style="color:#fbbf24;">${subsRole.expiring_7d || 0}</strong></div>
              </div>
              <div style="margin-top:10px; padding-top:8px; border-top:1px solid rgba(148,163,184,0.14); font-size:11px; color:#94a3b8;">
                🤖 Cron automatique actif chaque matin à <strong>08h00 (Douala)</strong> · Derniers rappels : <strong>${rems.length}</strong>
              </div>
            </div>
          </div>

          <div class="pg-admin-kpi" style="margin-bottom:14px;">
            <div style="font-weight:800; color:#34d399; font-size:13px; margin-bottom:8px;">🧾 Dernières Transactions NotchPay (${txs.length})</div>
            <div style="max-height:240px; overflow-y:auto;">
              <table class="pg-admin-table">
                <thead><tr><th>Date</th><th>Référence</th><th>Type</th><th>Montant</th><th>Tél.</th><th>Statut</th></tr></thead>
                <tbody>
                  ${txs.length === 0 ? '<tr><td colspan="6" style="text-align:center;color:#94a3b8;">Aucune transaction enregistrée.</td></tr>' : txs.map((tx) => {
            const ok = /^(successful|complete|completed|paid)$/i.test(String(tx.status || ''));
            const fail = /^(failed|canceled|cancelled|expired)$/i.test(String(tx.status || ''));
            const col = ok ? '#34d399' : (fail ? '#f87171' : '#fbbf24');
            return `<tr>
                      <td style="font-size:11px; color:#94a3b8;">${esc(new Date(tx.created_at || Date.now()).toLocaleString('fr-FR'))}</td>
                      <td style="font-family:monospace; font-size:11px;">${esc(String(tx.reference || '').slice(0, 22))}</td>
                      <td>${typeLabel(tx.type)}</td>
                      <td><strong>${esc(fmtFcfa(tx.amount))}</strong></td>
                      <td style="font-size:11px;">${esc(tx.phone || '—')}</td>
                      <td><span style="color:${col}; font-weight:800;">${esc(tx.status)}</span></td>
                    </tr>`;
          }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;

        const btnRefresh = document.getElementById('pg-adm-refresh-rev');
        if (btnRefresh) btnRefresh.addEventListener('click', () => renderConsoleTab());

        const btnExport = document.getElementById('pg-adm-export-tx');
        if (btnExport) {
          btnExport.addEventListener('click', () => {
            if (window.PG && PG.exportCSV) {
              PG.exportCSV('pharmagarde_revenus_notchpay.csv',
                ['Date', 'Reference', 'Type', 'Montant_FCFA', 'Operateur', 'Telephone', 'Statut'],
                txs.map((x) => [x.created_at, x.reference, x.type, x.amount, x.operator, x.phone, x.status]));
            }
          });
        }

        const btnCron = document.getElementById('pg-adm-run-cron');
        if (btnCron) {
          btnCron.addEventListener('click', async () => {
            btnCron.disabled = true;
            btnCron.textContent = '⏳ Exécution...';
            try {
              const res = await window.supabase.functions.invoke('admin-auth', {
                body: { action: 'run_subscription_reminders', token: sess.token, space: currentPageSpace() }
              });
              const st = res?.data?.result?.stats || {};
              logAudit('ADMIN_RUN_REMINDERS_CRON', JSON.stringify(st));
              notify(`✅ Cron exécuté : ${st.checked || 0} vérifiés · J-7:${st.j7_sent || 0} · J-3:${st.j3_sent || 0} · J-1:${st.j1_sent || 0} · Expirés:${st.expired_marked || 0}`, 'success');
              renderConsoleTab();
            } catch (err) {
              notify('❌ Erreur cron rappels : ' + (err.message || err), 'error');
              btnCron.disabled = false;
              btnCron.textContent = '⚡ Exécuter Cron Rappels';
            }
          });
        }
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(239,68,68,0.45); color:#fca5a5;">❌ Erreur chargement Revenus &amp; KPIs : ${esc(err.message || err)}</div>`;
      }
      return;
    }

    // 2. WORKFLOW DE VALIDATION ONCP / ONMC / DPML / MINSANTE (Lecture & Écriture Serveur via admin-auth)
    if (currentConsoleTab === 'verification') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement de la file de validation ONCP / ONMC / DPML...</div>';
      const queue = [];
      try {
        const res = await invokeAdminAction('list_actors');
        const a = res.actors || {};
        (a.pharmacies || []).forEach((x) => queue.push({ role: 'pharmacy', roleLabel: '🏥 Officine', id: x.id, name: x.name, license: x.license_number || 'ONPC à vérifier', meta: x.city || x.phone || '', status: x.verification_status || 'pending' }));
        (a.doctors || []).forEach((x) => queue.push({ role: 'doctor', roleLabel: '🩺 Médecin', id: x.id, name: `${x.title || 'Dr.'} ${x.full_name || ''}`.trim(), license: x.onmc_number || 'ONMC à vérifier', meta: `${x.specialty || ''} · ${x.city || ''}`, status: x.verification_status || 'pending' }));
        (a.facilities || []).forEach((x) => queue.push({ role: 'facility', roleLabel: x.facility_type === 'laboratory' ? '🔬 Labo' : '🏥 Hôpital', id: x.id, name: x.name, license: x.license_number || 'MINSANTE', meta: x.city || '', status: x.verification_status || 'pending' }));
        (a.delegates || []).forEach((x) => queue.push({ role: 'delegate', roleLabel: '💼 Délégué', id: x.id, name: `${x.first_name || ''} ${x.last_name || ''}`.trim() || 'Délégué', license: x.pro_card_number || 'Carte Pro', meta: x.phone || '', status: x.verification_status || (x.is_verified ? 'verified' : 'pending') }));
        (a.wholesalers || []).forEach((x) => queue.push({ role: 'wholesaler', roleLabel: '🏭 Grossiste', id: x.id, name: x.company_name, license: x.license_number || 'DPML', meta: x.city || '', status: x.verification_status || (x.is_verified ? 'verified' : 'pending') }));
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }

      const verifiedCount = queue.filter((q) => q.status === 'verified').length;
      const pendingCount = queue.filter((q) => q.status === 'pending').length;

      body.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <div>
            <div style="font-weight:800; color:#fbbf24; font-size:14px;">✅ Workflow de Certification ONCP / DPML</div>
            <div style="font-size:12px; color:#94a3b8;">Vérifiez les agréments avant d'attribuer le badge public <strong>✓ Vérifié ONCP/DPML</strong>.</div>
          </div>
          <div style="display:flex; gap:8px; font-size:12px; font-weight:800;">
            <span style="color:#fbbf24;">⏳ ${pendingCount} en attente</span>
            <span style="color:#34d399;">✓ ${verifiedCount} certifié(s)</span>
          </div>
        </div>
        <div style="overflow-x:auto;">
          <table class="pg-admin-table">
            <thead><tr><th>Acteur</th><th>Nom &amp; Zone</th><th>Agrément ONCP / DPML</th><th>Statut</th><th>Décision Admin</th></tr></thead>
            <tbody>
              ${queue.length === 0 ? '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">Aucun dossier trouvé.</td></tr>' : queue.map((q) => {
        const stHtml = q.status === 'verified'
          ? '<span style="color:#34d399; font-weight:800;">✓ Certifié</span>'
          : (q.status === 'rejected' ? '<span style="color:#f87171; font-weight:800;">🚫 Rejeté</span>' : '<span style="color:#fbbf24; font-weight:800;">⏳ En attente</span>');
        return `<tr>
                  <td><strong>${q.roleLabel}</strong></td>
                  <td><strong>${esc(q.name)}</strong><div style="font-size:11px;color:#94a3b8;">${esc(q.meta)}</div></td>
                  <td style="font-family:monospace; color:#93c5fd;">${esc(q.license)}</td>
                  <td>${stHtml}</td>
                  <td>
                    <div style="display:flex; gap:5px; flex-wrap:wrap;">
                      <button type="button" class="btn btn--sm btn--primary" data-ver-act="verified" data-ver-role="${esc(q.role)}" data-ver-id="${esc(q.id)}" data-ver-name="${esc(q.name)}" style="padding:4px 8px; font-size:11px;">✓ Certifier</button>
                      <button type="button" class="btn btn--sm btn--secondary" data-ver-act="pending" data-ver-role="${esc(q.role)}" data-ver-id="${esc(q.id)}" data-ver-name="${esc(q.name)}" style="padding:4px 8px; font-size:11px;">⏳</button>
                      <button type="button" class="btn btn--sm" data-ver-act="rejected" data-ver-role="${esc(q.role)}" data-ver-id="${esc(q.id)}" data-ver-name="${esc(q.name)}" style="padding:4px 8px; font-size:11px; background:rgba(239,68,68,0.14); color:#f87171; border:1px solid rgba(239,68,68,0.35);">🚫</button>
                    </div>
                  </td>
                </tr>`;
      }).join('')}
            </tbody>
          </table>
        </div>
      `;

      body.querySelectorAll('[data-ver-act]').forEach((btn) => {
        btn.addEventListener('click', () => {
          setActorVerification(btn.dataset.verRole, btn.dataset.verId, btn.dataset.verName, btn.dataset.verAct);
        });
      });
      return;
    }

    // 3. MODÉRATION OFFICINES (Lecture & Mutation Serveur via admin-auth)
    if (currentConsoleTab === 'pharmacies') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement des officines Supabase...</div>';
      let rows = [];
      try {
        const res = await invokeAdminAction('list_actors');
        rows = (res.actors && res.actors.pharmacies) || [];
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }
      if (!rows.length) { body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">Aucune officine trouvée dans Supabase.</div>'; return; }
      body.innerHTML = `
        <div style="margin-bottom:12px;"><input type="text" id="pg-adm-ph-filter" class="form-input" placeholder="🔍 Filtrer une officine par nom ou ville..."></div>
        <div style="overflow-x:auto;">
          <table class="pg-admin-table">
            <thead><tr><th>Officine</th><th>Ville / Quartier</th><th>Statut</th><th>Actions Admin</th></tr></thead>
            <tbody id="pg-adm-ph-tbody">
              ${rows.map((p) => {
        const st = p.is_on_duty ? '🌙 Garde' : (p.is_open !== false ? '🟢 Ouverte' : '🔴 Fermée');
        return `<tr data-search="${esc((p.name + ' ' + (p.city || '') + ' ' + (p.quarter || '')).toLowerCase())}">
                  <td><strong>${esc(p.name)}</strong> ${p.verification_status === 'verified' ? '<span style="color:#34d399; font-size:10.5px;">✓</span>' : ''}<div style="font-size:11px; color:#94a3b8;">${esc(p.phone || '')}</div></td>
                  <td>${esc(p.city || '—')} ${p.quarter ? '· ' + esc(p.quarter) : ''}</td>
                  <td>${st}</td>
                  <td>
                    <div style="display:flex; gap:6px; flex-wrap:wrap;">
                      <button type="button" class="btn btn--sm" data-adm-status="open" data-pid="${esc(p.id)}" style="padding:4px 8px; font-size:11px;">🟢</button>
                      <button type="button" class="btn btn--sm" data-adm-status="guard" data-pid="${esc(p.id)}" style="padding:4px 8px; font-size:11px;">🌙</button>
                      <button type="button" class="btn btn--sm" data-adm-status="closed" data-pid="${esc(p.id)}" style="padding:4px 8px; font-size:11px;">🔴</button>
                    </div>
                  </td>
                </tr>`;
      }).join('')}
            </tbody>
          </table>
        </div>
      `;
      const filterInp = document.getElementById('pg-adm-ph-filter');
      if (filterInp) filterInp.addEventListener('input', () => {
        const q = filterInp.value.trim().toLowerCase();
        body.querySelectorAll('#pg-adm-ph-tbody tr').forEach((tr) => { tr.style.display = (!q || (tr.dataset.search || '').includes(q)) ? '' : 'none'; });
      });
      body.querySelectorAll('[data-adm-status]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const pid = btn.dataset.pid, st = btn.dataset.admStatus;
          try {
            await invokeAdminAction('moderate_pharmacy', { pharmacy_id: pid, status: st });
            logAudit('ADMIN_PHARMACY_STATUS', `${pid} -> ${st}`);
            if (window.PGPharmacyService) PGPharmacyService.invalidate();
            notify(`✅ Statut officine mis à jour côté serveur : ${st}`, 'success');
            renderConsoleTab();
          } catch (e) { notify('❌ Erreur mise à jour statut : ' + e.message, 'error'); }
        });
      });
      return;
    }

    // 4. GESTION DES SUPER-ADMINISTRATEURS (100 % Serveur PBKDF2 via admin-auth)
    if (currentConsoleTab === 'admins') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement des administrateurs serveur...</div>';
      let admins = [];
      try {
        const res = await invokeAdminAction('list_admins');
        admins = Array.isArray(res.admins) ? res.admins : [];
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }
      body.innerHTML = `
        <div class="pg-admin-kpi" style="margin-bottom:16px;">
          <div style="font-weight:800; color:#fbbf24; margin-bottom:10px;">➕ Inscrire un Nouveau Super-Administrateur (PBKDF2 Serveur)</div>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:8px; margin-bottom:10px;">
            <input type="text" id="new-adm-name" class="form-input" placeholder="Nom complet *">
            <input type="email" id="new-adm-email" class="form-input" placeholder="Email administrateur *">
            <select id="new-adm-role" class="form-input form-select">
              <option value="super_admin">👑 Super-Administrateur (Accès total)</option>
              <option value="moderator">🛡️ Modérateur ONCP / DPML</option>
            </select>
            <input type="password" id="new-adm-code" class="form-input" placeholder="Code d'accès (10 car. min.) *">
          </div>
          <button type="button" class="btn btn--primary btn--sm" id="btn-create-super-admin">👑 Inscrire cet Administrateur</button>
        </div>

        <div class="pg-admin-kpi">
          <div style="font-weight:800; color:#34d399; margin-bottom:10px;">👥 Liste des Administrateurs Enregistrés (${admins.length})</div>
          <div style="overflow-x:auto;">
            <table class="pg-admin-table">
              <thead><tr><th>Nom</th><th>Email</th><th>Rôle</th><th>Créé le</th><th>Action</th></tr></thead>
              <tbody>
                ${admins.length === 0 ? '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">Seul le compte Fondateur est configuré.</td></tr>' : admins.map((a) => `
                  <tr>
                    <td><strong>${esc(a.full_name)}</strong></td>
                    <td>${esc(a.email)}</td>
                    <td><span style="color:${a.role === 'super_admin' ? '#fbbf24' : '#60a5fa'}; font-weight:800;">${a.role === 'super_admin' ? '👑 Super-Admin' : '🛡️ Modérateur'}</span></td>
                    <td style="font-size:11px; color:#94a3b8;">${esc(new Date(a.created_at || Date.now()).toLocaleDateString('fr-FR'))}</td>
                    <td>
                      <button type="button" class="btn btn--sm" data-del-adm-email="${esc(a.email)}" data-del-adm-name="${esc(a.full_name)}" style="padding:4px 9px; font-size:11px; background:rgba(239,68,68,0.14); color:#f87171; border:1px solid rgba(239,68,68,0.35);">🗑️ Supprimer</button>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById('btn-create-super-admin').addEventListener('click', async () => {
        const name = (document.getElementById('new-adm-name').value || '').trim();
        const email = (document.getElementById('new-adm-email').value || '').trim().toLowerCase();
        const role = document.getElementById('new-adm-role').value || 'super_admin';
        const code = (document.getElementById('new-adm-code').value || '').trim();
        if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || code.length < 10) {
          notify('⚠️ Nom, email valide et code d\'accès (10 caractères min.) requis.', 'error');
          return;
        }
        try {
          await invokeAdminAction('add_admin', { full_name: name, email, role, access_code: code });
          logAudit('ADMIN_ADDED', `${name} <${email}> (${role})`);
          notify(`👑 Administrateur ${name} enregistré sur le serveur (PBKDF2) !`, 'success');
          renderConsoleTab();
        } catch (err) {
          notify('❌ ' + (err && err.message ? err.message : 'Erreur création administrateur'), 'error');
        }
      });

      body.querySelectorAll('[data-del-adm-email]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const targetEmail = btn.dataset.delAdmEmail;
          const targetName = btn.dataset.delAdmName || targetEmail;
          const ok = (window.PG && PG.confirmModal)
            ? await PG.confirmModal('Supprimer cet administrateur', `Révoquer définitivement l'accès de ${targetName} (${targetEmail}) ?`)
            : true;
          if (!ok) return;
          try {
            await invokeAdminAction('remove_admin', { email: targetEmail });
            logAudit('ADMIN_DELETED', `${targetName} <${targetEmail}>`);
            notify(`🗑️ Accès administrateur de ${targetName} révoqué.`, 'info');
            renderConsoleTab();
          } catch (err) {
            notify('❌ ' + (err && err.message ? err.message : 'Erreur suppression administrateur'), 'error');
          }
        });
      });
      return;
    }

    // 5. ABONNEMENTS PRO (Attribution Serveur en Base PostgreSQL)
    if (currentConsoleTab === 'subs') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement des comptes professionnels...</div>';
      let actors = {};
      try {
        const res = await invokeAdminAction('list_actors');
        actors = res.actors || {};
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }
      const allAccounts = [];
      (actors.pharmacies || []).forEach((x) => allAccounts.push({ role: 'pharmacy', roleLabel: '🏥 Officine', id: x.id, name: x.name, status: x.subscription_status || 'trial', exp: x.subscription_expires_at }));
      (actors.doctors || []).forEach((x) => allAccounts.push({ role: 'doctor', roleLabel: '🩺 Médecin', id: x.id, name: `${x.title || 'Dr.'} ${x.full_name || ''}`.trim(), status: x.subscription_status || 'trial', exp: x.subscription_expires_at }));
      (actors.facilities || []).forEach((x) => allAccounts.push({ role: 'facility', roleLabel: '🔬 Labo/Hôp.', id: x.id, name: x.name, status: x.subscription_status || 'trial', exp: x.subscription_expires_at }));
      (actors.delegates || []).forEach((x) => allAccounts.push({ role: 'delegate', roleLabel: '💼 Délégué', id: x.id, name: `${x.first_name || ''} ${x.last_name || ''}`.trim() || 'Délégué', status: x.subscription_status || 'trial', exp: x.subscription_expires_at }));
      (actors.wholesalers || []).forEach((x) => allAccounts.push({ role: 'wholesaler', roleLabel: '🏭 Grossiste', id: x.id, name: x.company_name, status: x.subscription_status || 'trial', exp: x.subscription_expires_at }));

      body.innerHTML = `
        <div class="pg-admin-kpi">
          <div style="font-weight:800; color:#fbbf24; margin-bottom:6px;">💎 Attribution Serveur d'Abonnements Pro (${allAccounts.length} comptes)</div>
          <p style="font-size:12px; color:#cbd5e1; margin:0 0 12px;">
            Active directement <code>subscription_status = 'active'</code> dans PostgreSQL avec audit serveur.
          </p>
          <div style="overflow-x:auto; max-height:360px; overflow-y:auto;">
            <table class="pg-admin-table">
              <thead><tr><th>Espace</th><th>Compte</th><th>Statut &amp; Expiration</th><th>Octroyer</th></tr></thead>
              <tbody>
                ${allAccounts.length === 0 ? '<tr><td colspan="4" style="text-align:center;color:#94a3b8;">Aucun compte professionnel inscrit.</td></tr>' : allAccounts.map((ac) => `
                  <tr>
                    <td><strong>${ac.roleLabel}</strong></td>
                    <td>${esc(ac.name)}</td>
                    <td style="font-size:11.5px;">
                      <strong style="color:${ac.status === 'active' ? '#34d399' : '#fbbf24'};">${esc(ac.status)}</strong>
                      ${ac.exp ? `<div style="color:#94a3b8; font-size:10.5px;">Exp : ${esc(new Date(ac.exp).toLocaleDateString('fr-FR'))}</div>` : ''}
                    </td>
                    <td>
                      <div style="display:flex; gap:5px; flex-wrap:wrap;">
                        <button type="button" class="btn btn--sm btn--secondary" data-grant-role="${esc(ac.role)}" data-grant-id="${esc(ac.id)}" data-grant-days="30" style="padding:4px 8px; font-size:11px;">+30j</button>
                        <button type="button" class="btn btn--sm btn--primary" data-grant-role="${esc(ac.role)}" data-grant-id="${esc(ac.id)}" data-grant-days="365" style="padding:4px 8px; font-size:11px;">+365j</button>
                      </div>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
      body.querySelectorAll('[data-grant-id]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const role = btn.dataset.grantRole;
          const actorId = btn.dataset.grantId;
          const days = Number(btn.dataset.grantDays) || 365;
          try {
            await invokeAdminAction('grant_subscription', { role, actor_id: actorId, days });
            notify(`✅ Licence Pro ${role} activée côté serveur pour ${days} jours.`, 'success');
            renderConsoleTab();
          } catch (err) {
            notify('❌ ' + (err && err.message ? err.message : 'Échec activation licence'), 'error');
          }
        });
      });
      return;
    }

    // 5B. TICKETS SUPPORT IN-APP (v29.0 — Suivi & Réponse Serveur via admin-auth)
    if (currentConsoleTab === 'tickets') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement des tickets support...</div>';
      let tickets = [];
      try {
        const res = await invokeAdminAction('list_support_tickets', { limit: 80 });
        tickets = Array.isArray(res.tickets) ? res.tickets : [];
      } catch (err) {
        body.innerHTML = `<div class="pg-admin-kpi" style="border-color:rgba(251,191,36,0.45); color:#fde68a;">🔐 ${esc(err.message)}</div>`;
        return;
      }
      const openCnt = tickets.filter((t) => t.status === 'open' || t.status === 'in_progress').length;
      body.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <div>
            <div style="font-weight:800; color:#fbbf24; font-size:14px;">🎫 Support Utilisateurs &amp; Litiges (${tickets.length})</div>
            <div style="font-size:12px; color:#94a3b8;">${openCnt} ticket(s) ouvert(s) ou en cours de traitement</div>
          </div>
        </div>
        ${tickets.length === 0 ? '<div style="text-align:center; padding:24px; color:#94a3b8;">Aucun ticket support enregistré.</div>' : tickets.map((t) => `
          <div class="pg-admin-kpi" style="margin-bottom:10px; border-color:${t.status === 'open' ? 'rgba(251,191,36,0.5)' : 'rgba(148,163,184,0.2)'};">
            <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:6px; margin-bottom:5px;">
              <strong style="color:#fbbf24; font-family:monospace;">${esc(t.ticket_code)} · ${esc(t.actor_role)}</strong>
              <span style="font-size:11px; color:#94a3b8;">${esc(new Date(t.created_at).toLocaleString('fr-FR'))} · <strong>${esc(t.status)}</strong></span>
            </div>
            <div style="font-weight:800; color:#fff; font-size:13.5px;">${esc(t.subject)} <span style="font-size:11.5px; color:#7dd3fc;">(${esc(t.actor_name)}${t.contact_info ? ' · ' + esc(t.contact_info) : ''})</span></div>
            <div style="font-size:12px; color:#cbd5e1; margin:5px 0 8px;">${esc(t.description)}</div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <input type="text" class="form-input" data-ticket-reply-input="${esc(t.id)}" value="${esc(t.admin_reply || '')}" placeholder="Réponse officielle du Support..." style="flex:1; min-width:200px; font-size:12px;">
              <button type="button" class="btn btn--primary btn--sm" data-ticket-act="resolved" data-ticket-id="${esc(t.id)}">✅ Répondre &amp; Résoudre</button>
              <button type="button" class="btn btn--secondary btn--sm" data-ticket-act="in_progress" data-ticket-id="${esc(t.id)}">🔵 En cours</button>
            </div>
          </div>
        `).join('')}
      `;
      body.querySelectorAll('[data-ticket-act]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-ticket-id');
          const st = btn.getAttribute('data-ticket-act');
          const inp = body.querySelector(`[data-ticket-reply-input="${CSS.escape(tid)}"]`);
          const reply = inp ? inp.value.trim() : '';
          try {
            await invokeAdminAction('reply_support_ticket', { ticket_id: tid, admin_reply: reply, status: st });
            notify('✅ Ticket support mis à jour.', 'success');
            renderConsoleTab();
          } catch (err) {
            notify('❌ ' + (err && err.message ? err.message : 'Erreur mise à jour ticket'), 'error');
          }
        });
      });
      return;
    }

    // 6. SÉCURITÉ & AUDIT (Journal d'Audit Serveur PostgreSQL)
    if (currentConsoleTab === 'security') {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement du journal d\'audit serveur...</div>';
      let logs = [];
      try {
        const res = await invokeAdminAction('list_audit_logs', { limit: 100 });
        logs = Array.isArray(res.logs) ? res.logs : [];
      } catch (err) {
        logs = getAuditLogs();
      }
      body.innerHTML = `
        <div style="display:grid; gap:16px;">
          <div class="pg-admin-kpi">
            <div style="font-weight:800; color:#fbbf24; margin-bottom:8px;">🔑 Modifier votre Code Maître Administrateur (PBKDF2 Serveur)</div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <input type="password" id="pg-adm-new-code" class="form-input" placeholder="Nouveau code maître (min. 10 caractères)" style="flex:1; min-width:220px;">
              <button type="button" class="btn btn--primary btn--sm" id="pg-adm-save-code">💾 Mettre à jour le Code</button>
            </div>
          </div>
          <div class="pg-admin-kpi">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-wrap:wrap; gap:8px;">
              <div style="font-weight:800; color:#34d399;">📜 Journal d'Audit Serveur (${logs.length})</div>
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn--secondary btn--sm" id="pg-adm-clear-cache">🧹 Vider Caches Locaux</button>
                <button type="button" class="btn btn--secondary btn--sm" id="pg-adm-export-audit">📥 Exporter Audit CSV</button>
              </div>
            </div>
            <div style="max-height:260px; overflow-y:auto;">
              <table class="pg-admin-table">
                <thead><tr><th>Date</th><th>Admin</th><th>Espace</th><th>Action</th><th>Détails</th></tr></thead>
                <tbody>
                  ${logs.slice(0, 60).map((l) => `<tr><td>${esc(new Date(l.created_at || l.ts || Date.now()).toLocaleString('fr-FR'))}</td><td>${esc(l.admin_email || l.actor || 'admin')}</td><td>${esc(l.space || '—')}</td><td><strong>${esc(l.action)}</strong></td><td>${esc(l.details)}</td></tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">Aucune entrée</td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;
      document.getElementById('pg-adm-save-code').addEventListener('click', async () => {
        const val = (document.getElementById('pg-adm-new-code').value || '').trim();
        if (val.length < 10) { notify('⚠️ Le nouveau code maître doit contenir au moins 10 caractères.', 'error'); return; }
        const sess = getSession();
        try {
          const rotData = await invokeAdminAction('change_master_code', { new_code: val });
          if (rotData && rotData.token && sess) {
            sess.token = rotData.token;
            if (rotData.admin && rotData.admin.expiresAt) sess.expiresAt = rotData.admin.expiresAt;
            sessionStorage.setItem(SESSION_KEY, JSON.stringify(sess));
          }
          document.getElementById('pg-adm-new-code').value = '';
          logAudit('ADMIN_CODE_CHANGED', 'Rotation PBKDF2 + révocation ancien code & sessions');
          notify('✅ Code Maître mis à jour (PBKDF2) : ancien code et anciennes sessions révoqués.', 'success');
          renderConsoleTab();
        } catch (err) {
          notify('❌ ' + (err && err.message ? err.message : 'Erreur rotation code maître'), 'error');
        }
      });
      document.getElementById('pg-adm-clear-cache').addEventListener('click', async () => {
        Object.keys(localStorage).forEach((k) => { if (k.startsWith('pg_osm_') || k.startsWith('pg_loc_') || k.startsWith('pg_reg_')) localStorage.removeItem(k); });
        if ('caches' in window) { const names = await caches.keys(); await Promise.all(names.map((n) => caches.delete(n))); }
        logAudit('ADMIN_CLEAR_CACHE', 'Caches GPS/OSM/SW purgés');
        notify('🧹 Caches locaux et Service Worker purgés.', 'success');
      });
      document.getElementById('pg-adm-export-audit').addEventListener('click', () => {
        if (window.PG && PG.exportCSV) {
          PG.exportCSV('pharmagarde_admin_audit.csv', ['Date', 'Admin', 'Espace', 'Action', 'Details'],
            logs.map((l) => [l.created_at || l.ts, l.admin_email || l.actor || 'admin', l.space, l.action, l.details]));
        }
      });
    }
  }

  function injectTriggers() {
    const space = currentPageSpace();
    const quick = document.querySelector('.welcome-screen__quick-actions');
    if (quick && !document.getElementById('btn-welcome-admin')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'btn-welcome-admin';
      btn.className = 'welcome-quick-btn';
      btn.style.cssText = 'border-color:rgba(251,191,36,0.55)!important; color:#fbbf24!important; background:rgba(251,191,36,0.10)!important;';
      btn.innerHTML = '<span>👑</span> <span>Accès Administrateur</span>';
      btn.addEventListener('click', () => openUnlockModal(openConsoleModal));
      quick.appendChild(btn);
    }
    ['login-form', 'g-login-form', 'doc-login-form', 'fac-login-form'].forEach((id) => {
      const form = document.getElementById(id);
      if (form && !form.querySelector('.pg-admin-trigger')) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'pg-admin-trigger';
        b.textContent = '👑 Accès Privilégié Administrateur';
        b.addEventListener('click', () => enterCurrentSpaceAsAdmin());
        form.appendChild(b);
      }
    });
    if (isAdmin()) {
      renderFloatingBar();
      applySpacePrivileges();
      if (location.search.includes('admin=1') && space !== 'client') setTimeout(() => enterCurrentSpaceAsAdmin(), 250);
    }
  }

  function init() {
    injectTriggers();
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
        e.preventDefault();
        if (isAdmin()) openConsoleModal(); else openUnlockModal(openConsoleModal);
      }
    });
  }

  window.PGAdmin = {
    isAdmin,
    getSession,
    authenticate,
    logout,
    openModal: openUnlockModal,
    openUnlockModal,
    openConsoleModal,
    enterCurrentSpaceAsAdmin,
    logAudit,
    isVerified,
    verifiedBadge,
    getVerificationStatus
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})(window);
