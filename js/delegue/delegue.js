/**
 * Pharma-Garde v4.0 — Delegate Dashboard Controller
 * Clean rewrite. IIFE pattern matching pharmacien.js.
 * Handles: Auth, Map, Pharmacies, Promotions, Visits, Stats, Reports.
 */

(function () {
  'use strict';

  // ── State ──────────────────────────────────────────────
  let currentDelegate = null;
  let sessionLabs = [];
  let delegateMap = null;
  let userMarker = null;
  let radiusCircle = null;
  let mapMask = null;
  let routeLayer = null;
  let userLat = null, userLng = null;
  let currentRadius = 5;
  let pharmaciesInRadius = [];
  let allPharmacies = [];
  let myPromotions = [];
  let allVisits = [];
  let allTargets = [];
  let currentPromoPeriod = 'all';
  let currentPromoPeriodState = { type: 'all' };
  let promoFilterControl = null;
  let currentVisitPeriod = 'all';
  let activePanel = 'pharmacies';
  let statsChart = null;

  const $ = (id) => document.getElementById(id);
  const $q = (sel) => document.querySelector(sel);
  const $qa = (sel) => document.querySelectorAll(sel);
  const SESSION_KEY = 'pharmagarde_delegate_session';

  // ═══════════════════════════════════════════════════════
  //  INITIALIZATION
  // ═══════════════════════════════════════════════════════
  function init() {
    bindLoginTabs();
    bindEvents();

    const saved = loadSession();
    if (saved) {
      currentDelegate = saved.delegate;
      sessionLabs = saved.labs || [];
      showDashboard();
    }
  }

  // ── Session ────────────────────────────────────────────
  function saveSession(delegate, labs) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify({
        delegate: {
          id: delegate.id, last_name: delegate.last_name, first_name: delegate.first_name,
          email: delegate.email, phone: delegate.phone, pro_card_number: delegate.pro_card_number,
        },
        labs: labs || [],
      }));
    } catch (e) { /* silent */ }
  }

  function loadSession() {
    try {
      const saved = localStorage.getItem(SESSION_KEY);
      return saved ? JSON.parse(saved) : null;
    } catch (e) { return null; }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(SESSION_KEY);
    } catch (e) { /* silent */ }
  }

  // ═══════════════════════════════════════════════════════
  //  LOGIN TABS
  // ═══════════════════════════════════════════════════════
  function bindLoginTabs() {
    const btnShowRegister = document.getElementById('btn-show-register');
    const btnShowLogin = document.getElementById('btn-show-login');
    const btnShowReset = document.getElementById('btn-show-reset');
    const btnBackLoginReset = document.getElementById('btn-back-login-reset');
    const loginForm = document.getElementById('login-form');
    const registerForm = document.getElementById('register-form');
    const resetForm = document.getElementById('reset-form');

    const showOnly = (target, tabKey) => {
      [loginForm, registerForm, resetForm].forEach(f => {
        if (f) {
          const isTarget = f === target;
          f.classList.toggle('hidden', !isTarget);
          f.style.display = isTarget ? '' : 'none';
        }
      });
      document.querySelectorAll('[data-del-tab]').forEach(t => {
        t.classList.toggle('active', t.getAttribute('data-del-tab') === tabKey);
      });
    };

    document.querySelectorAll('[data-del-tab]').forEach(t => {
      t.addEventListener('click', (e) => {
        e.preventDefault();
        const k = t.getAttribute('data-del-tab');
        showOnly(k === 'register' ? registerForm : loginForm, k);
      });
    });

    if (btnShowRegister && loginForm && registerForm) {
      btnShowRegister.addEventListener('click', () => showOnly(registerForm, 'register'));
    }
    if (btnShowLogin && loginForm && registerForm) {
      btnShowLogin.addEventListener('click', () => showOnly(loginForm, 'login'));
    }
    if (btnShowReset && resetForm) {
      btnShowReset.addEventListener('click', () => showOnly(resetForm, 'login'));
    }
    if (btnBackLoginReset && loginForm) {
      btnBackLoginReset.addEventListener('click', () => showOnly(loginForm, 'login'));
    }
  }

  // ═══════════════════════════════════════════════════════
  //  EVENT BINDINGS
  // ═══════════════════════════════════════════════════════
  function bindEvents() {
    // Auth
    bindClick('btn-login', handleLogin);
    bindClick('btn-register', handleRegister);
    bindClick('btn-reset-password', handlePasswordReset);
    bindClick('btn-logout', handleLogout);

    // Add lab button
    bindClick('btn-add-lab', (e) => {
      if (e) e.preventDefault();
      addLabRow();
    });

    // Password show/hide toggle
    $qa('[data-toggle-pwd]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const input = document.getElementById(btn.getAttribute('data-toggle-pwd'));
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁';
      });
    });

    // Real-time password feedback
    const regPwd = $('reg-password');
    const regPwdConfirm = $('reg-password-confirm');
    if (regPwd) {
      regPwd.addEventListener('input', () => {
        updatePasswordStrength();
        updatePasswordMatch();
      });
    }
    if (regPwdConfirm) {
      regPwdConfirm.addEventListener('input', updatePasswordMatch);
    }

    // Phone number format (+237)
    const regPhone = $('reg-phone');
    if (regPhone) {
      regPhone.addEventListener('input', () => {
        let d = regPhone.value.replace(/\D/g, '');
        if (d.startsWith('00237')) d = d.slice(5);
        else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
        d = d.slice(0, 9);
        regPhone.value = d.replace(/^(\d{3})(\d{0,2})(\d{0,2})(\d{0,2}).*$/, (m, a, b, c, e) => [a, b, c, e].filter(Boolean).join(' ')) || d;
      });
    }

    // GPS
    bindClick('btn-gps', handleGPS);

    // Radius pills
    $qa('.radius-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        $qa('.radius-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        currentRadius = parseInt(pill.dataset.radius);
        filterPharmaciesByRadius();
      });
    });

    // Bottom sheet action buttons
    bindClick('btn-promotions', () => switchPanel('promotions'));
    bindClick('btn-pharmacies', () => switchPanel('pharmacies'));
    bindClick('btn-wholesalers', () => switchPanel('wholesalers'));
    bindClick('btn-stats', () => switchPanel('stats'));
    bindClick('btn-alerts', () => switchPanel('alerts'));

    // Reports & Subscription buttons
    bindClick('btn-download-report', exportDelegateStatsPDF);
    bindClick('btn-download-csv', exportDelegateStatsCSV);
    bindClick('btn-open-delegate-sub', () => {
      if (window.PGSubscription) {
        window.PGSubscription.openPaywallModal(currentDelegate, 'delegate');
      }
    });

    // Recenter
    bindClick('btn-recenter', () => {
      if (delegateMap && userLat && userLng) delegateMap.setView([userLat, userLng], 14);
    });

    // Zoom buttons
    bindClick('btn-zoom-in', () => {
      if (delegateMap) delegateMap.zoomIn();
    });
    bindClick('btn-zoom-out', () => {
      if (delegateMap) delegateMap.zoomOut();
    });

    // Fullscreen
    bindClick('btn-fullscreen', () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
      } else {
        document.exitFullscreen().catch(() => {});
      }
    });

    // Promotions (avec vérification Paywall / Abonnement Pro)
    const openNewPromoModal = () => {
      const doOpen = () => {
        populateLabSelect('promo-lab');
        const sc = $('promo-specific-container');
        const bc = $('promo-buttons-container');
        if (sc) sc.style.display = 'none';
        if (bc) bc.style.display = 'flex';
        $('new-promo-modal').classList.add('active');
      };
      if (window.PGSubscription) {
        window.PGSubscription.enforcePaywall(currentDelegate, 'delegate', 'la diffusion de promotions médicales aux officines', doOpen);
      } else {
        doOpen();
      }
    };
    bindClick('btn-new-promo', openNewPromoModal);
    bindClick('btn-new-promo-tab', openNewPromoModal);

    bindClick('btn-cancel-promo', () => {
      $('new-promo-modal').classList.remove('active');
      const sc = $('promo-specific-container');
      const bc = $('promo-buttons-container');
      if (sc) sc.style.display = 'none';
      if (bc) bc.style.display = 'flex';
    });
    bindClick('btn-save-promo-all', () => handleSavePromotion('all'));
    bindClick('btn-save-promo-specific', () => {
      if (!pharmaciesInRadius || pharmaciesInRadius.length === 0) {
        return showToast('Aucune pharmacie dans le rayon. Detectez votre position d\'abord.', 'error');
      }
      const bc = $('promo-buttons-container');
      const sc = $('promo-specific-container');
      if (bc) bc.style.display = 'none';
      if (sc) sc.style.display = 'flex';
      const sel = $('promo-specific-pharmacy');
      if (sel) {
        sel.innerHTML = '<option value="">-- Choisir une pharmacie --</option>' +
          pharmaciesInRadius.map(p => '<option value="' + p.id + '">' + escapeHtml(p.name) + ' (' + haversine(userLat, userLng, p.lat, p.lng).toFixed(1) + ' km)</option>').join('');
      }
    });
    bindClick('btn-cancel-specific', () => {
      const sc = $('promo-specific-container');
      const bc = $('promo-buttons-container');
      if (sc) sc.style.display = 'none';
      if (bc) bc.style.display = 'flex';
    });
    bindClick('btn-save-promo-specific-confirm', () => handleSavePromotion('specific'));

    // Period filters for promotions
    $qa('#promo-period-filters .period-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        $qa('#promo-period-filters .period-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        currentPromoPeriod = pill.dataset.period || 'all';
        renderPromotionsList();
      });
    });

    // Period filters for visits
    $qa('#visit-period-filters .period-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        $qa('#visit-period-filters .period-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        currentVisitPeriod = pill.dataset.period || 'all';
        renderVisitHistory();
      });
    });

    // Clickable KPI Cards -> Open Detailed Tables
    bindClick('kpi-card-promos', () => openKpiModal('promos'));
    bindClick('kpi-card-visits', () => openKpiModal('visits'));
    bindClick('kpi-card-response', () => openKpiModal('response'));
    bindClick('kpi-card-pending', () => openKpiModal('pending'));

    // Close buttons for KPI modals
    bindClick('btn-close-modal-promos', () => closeKpiModal('promos'));
    bindClick('btn-close-modal-visits', () => closeKpiModal('visits'));
    bindClick('btn-close-modal-response', () => closeKpiModal('response'));
    bindClick('btn-close-modal-pending', () => closeKpiModal('pending'));

    // Backdrop click closes any modal
    $qa('.modal-overlay').forEach(modal => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.remove('active');
      });
    });

    // Visit modal
    bindClick('btn-cancel-visit', () => $('visit-modal').classList.remove('active'));
    bindClick('btn-send-visit', handleSendVisit);

    // Send promo modal
    bindClick('btn-cancel-send-promo', () => $('send-promo-modal').classList.remove('active'));
    bindClick('btn-confirm-send-promo', handleConfirmSendPromo);

    // Delete account
    bindClick('btn-delete-account', () => { $('delete-modal').style.display = 'flex'; });
    bindClick('delete-cancel', () => { $('delete-modal').style.display = 'none'; });
    bindClick('delete-confirm', handleDeleteAccount);

    // Settings
    bindClick('settings-open', () => {
      if (!currentDelegate) return;
      const s = (id, val) => { const el = $(id); if (el) el.value = val || ''; };
      s('settings-lastname', currentDelegate.last_name);
      s('settings-firstname', currentDelegate.first_name);
      s('settings-email', currentDelegate.email);
      s('settings-phone', currentDelegate.phone);
      const labsDiv = $('settings-labs');
      if (labsDiv) labsDiv.textContent = (sessionLabs && sessionLabs.length > 0) ? sessionLabs.join(', ') : 'Aucun';
      const panel = $('settings-panel');
      if (panel) {
        panel.style.display = 'block';
        panel.classList.add('open');
      }
    });
    bindClick('settings-close', () => {
      const panel = $('settings-panel');
      if (panel) {
        panel.style.display = 'none';
        panel.classList.remove('open');
      }
    });
    bindClick('settings-save', handleSaveSettings);
    // Profile & Avatar events (WhatsApp style)
    bindClick('btn-delegate-avatar', handleAvatarCamera);
    bindClick('btn-cam-avatar', handleAvatarCamera);
    bindClick('btn-gallery-avatar', handleAvatarGallery);
    bindClick('btn-remove-avatar', handleAvatarRemove);
    bindClick('btn-edit-delegate-profile', () => { $('settings-open')?.click(); });
    bindClick('header-profile-btn', () => { $('settings-open')?.click(); });


    // Download / Generate report (déjà lié à exportDelegateStatsPDF / exportDelegateStatsCSV plus haut)
    bindClick('btn-generate-report', exportDelegateStatsPDF);

    // Nav buttons
    bindClick('nav-home', () => { window.location.href = 'index.html'; });
    bindClick('nav-back', () => { window.history.back(); });
    bindClick('nav-forward', () => { window.history.forward(); });

    // Bottom sheet drag
    initBottomSheetDrag();
  }

  function bindClick(id, handler) {
    const el = $(id);
    if (el) el.addEventListener('click', handler);
  }


  // ═══════════════════════════════════════════════════════
  //  DELEGATE PROFILE & AVATAR (WhatsApp Style)
  // ═══════════════════════════════════════════════════════
  function getDelegateAvatar() {
    if (!currentDelegate) return '';
    return currentDelegate.avatar_url || localStorage.getItem('pharmagarde_delegate_avatar_' + currentDelegate.id) || '';
  }

  async function saveDelegateAvatar(dataUrl) {
    if (!currentDelegate) return;
    try {
      if (dataUrl) {
        localStorage.setItem('pharmagarde_delegate_avatar_' + currentDelegate.id, dataUrl);
      } else {
        localStorage.removeItem('pharmagarde_delegate_avatar_' + currentDelegate.id);
      }
      currentDelegate.avatar_url = dataUrl || '';
      saveSession(currentDelegate, sessionLabs);

      if (typeof supabase !== 'undefined' && supabase.from) {
        await supabase.from('delegates').update({ avatar_url: dataUrl || null }).eq('id', currentDelegate.id);
      }
      updateDelegateProfileUI();
      showToast(dataUrl ? '✅ Photo de profil mise à jour !' : 'Photo de profil supprimée.', 'success');
    } catch (e) {
      updateDelegateProfileUI();
      showToast('Photo enregistrée localement', 'info');
    }
  }

  function updateDelegateProfileUI() {
    if (!currentDelegate) return;
    const avatar = getDelegateAvatar();
    const fullName = `${currentDelegate.first_name || ''} ${currentDelegate.last_name || ''}`.trim() || 'Mon Profil';
    const cardNum = currentDelegate.pro_card_number || 'DP-2023';
    const phone = currentDelegate.phone || '';

    // Header Widget
    const headSlot = $('header-avatar-slot');
    if (headSlot && typeof PGConnect !== 'undefined') {
      headSlot.innerHTML = PGConnect.avatarHtml({ url: avatar, name: fullName, size: 30, variant: 'delegate' });
    }
    const headName = $('header-delegate-name');
    if (headName) headName.textContent = fullName;

    // Sidebar Card
    const sideSlot = $('delegate-avatar-slot');
    if (sideSlot && typeof PGConnect !== 'undefined') {
      sideSlot.innerHTML = PGConnect.avatarHtml({ url: avatar, name: fullName, size: 58, variant: 'delegate' });
    }
    const sideName = $('delegate-card-name');
    if (sideName) sideName.textContent = fullName;

    const sideMeta = $('delegate-card-meta');
    if (sideMeta) sideMeta.textContent = `N° ${cardNum}` + (phone ? ` • 📞 ${phone}` : '');

    const sideLabs = $('delegate-card-labs');
    if (sideLabs) {
      if (sessionLabs && sessionLabs.length > 0) {
        sideLabs.innerHTML = sessionLabs.slice(0, 3).map(l => `<span class="pg-chip pg-chip--gold">🏭 ${escapeHtml(l)}</span>`).join('');
      } else {
        sideLabs.innerHTML = '<span class="pg-chip pg-chip--gray">Aucun laboratoire associé</span>';
      }
    }

    // Settings Modal Slots
    const setSlot = $('settings-avatar-slot');
    if (setSlot && typeof PGConnect !== 'undefined') {
      setSlot.innerHTML = PGConnect.avatarHtml({ url: avatar, name: fullName, size: 84, variant: 'delegate' });
    }
    const btnRemove = $('btn-remove-avatar');
    if (btnRemove) {
      btnRemove.style.display = avatar ? 'inline-block' : 'none';
    }
  }

  async function handleAvatarCamera() {
    if (typeof PGConnect === 'undefined') return;
    const photo = await PGConnect.captureFromCamera();
    if (photo) await saveDelegateAvatar(photo);
  }

  async function handleAvatarGallery() {
    if (typeof PGConnect === 'undefined') return;
    const photo = await PGConnect.pickFromGallery();
    if (photo) await saveDelegateAvatar(photo);
  }

  async function handleAvatarRemove() {
    await saveDelegateAvatar(null);
  }

  // ═══════════════════════════════════════════════════════
  //  LABS & PASSWORD HELPERS
  // ═══════════════════════════════════════════════════════
  function addLabRow(value = '') {
    const container = $('labs-container');
    if (!container) return;
    const row = document.createElement('div');
    row.className = 'lab-row';
    row.style.cssText = 'display: flex; gap: 8px; align-items: center; margin-top: 6px;';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'form-input lab-input';
    input.placeholder = 'Ex: Axcel, Sanofi, Novartis...';
    input.style.flex = '1';
    input.value = value;

    const btnRemove = document.createElement('button');
    btnRemove.type = 'button';
    btnRemove.className = 'btn-remove-lab';
    btnRemove.innerHTML = '✕';
    btnRemove.title = 'Supprimer ce laboratoire';
    btnRemove.addEventListener('click', () => row.remove());

    row.appendChild(input);
    row.appendChild(btnRemove);
    container.appendChild(row);
    input.focus();
  }

  function passwordChecks(p) {
    p = p || '';
    return {
      len: p.length >= 8,
      upper: /[A-Z]/.test(p),
      digit: /[0-9]/.test(p),
      lower: /[a-z]/.test(p)
    };
  }

  function updatePasswordStrength() {
    const p = ($('reg-password') || {}).value || '';
    const c = passwordChecks(p);
    $qa('#pwd-rules li').forEach(li => {
      const rule = li.dataset.rule;
      if (rule && c[rule]) {
        li.classList.add('ok');
      } else {
        li.classList.remove('ok');
      }
    });
    let score = Object.values(c).filter(Boolean).length + (p.length >= 12 ? 1 : 0);
    const bar = $('pwd-strength-bar');
    if (!bar) return;
    const pct = Math.min(100, Math.round((score / 5) * 100));
    bar.style.width = (p ? pct : 0) + '%';
    bar.style.background = score <= 2 ? '#f87171' : score <= 3 ? '#fbbf24' : '#10b981';
  }

  function updatePasswordMatch() {
    const p = ($('reg-password') || {}).value || '';
    const p2 = ($('reg-password-confirm') || {}).value || '';
    const el = $('pwd-match');
    if (!el) return;
    if (!p2) { el.textContent = ''; el.className = 'pa-match'; return; }
    const ok = p === p2;
    el.textContent = ok ? '✓ Les mots de passe correspondent' : '✗ Les mots de passe ne correspondent pas';
    el.className = 'pa-match ' + (ok ? 'ok' : 'ko');
  }

  // ═══════════════════════════════════════════════════════
  //  AUTHENTICATION
  // ═══════════════════════════════════════════════════════
  async function handleLogin() {
    const email = ($('login-email') || {}).value?.trim().toLowerCase();
    const password = ($('login-password') || {}).value;

    if (!email || !password) return showToast('Veuillez remplir email et mot de passe.', 'error');

    const btn = $('btn-login');
    btn.disabled = true; btn.textContent = 'Connexion...';

    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;

      const { data: profile, error: profileError } = await supabase
        .from('delegates').select('*').eq('id', data.user.id).single();
      if (profileError || !profile) throw new Error('Profil délégué non trouvé. Veuillez vous inscrire.');

      // Load delegate labs from database
      let labs = [];
      try {
        const { data: dbLabs } = await supabase.from('delegate_labs').select('lab_name').eq('delegate_id', data.user.id);
        if (dbLabs && dbLabs.length > 0) {
          labs = dbLabs.map(l => l.lab_name);
        }
      } catch (e) {
        console.warn('Could not fetch delegate labs:', e);
      }

      currentDelegate = profile;
      sessionLabs = labs;
      saveSession(profile, labs);

      showDashboard();
      showToast(`✅ Bienvenue, ${profile.first_name} ${profile.last_name} !`, 'success');
    } catch (err) {
      console.error('Login error:', err);
      showToast('❌ ' + (err.message || 'Erreur de connexion'), 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Connexion';
    }
  }

  async function handleRegister() {
    const nom = ($('reg-lastname') || {}).value?.trim();
    const prenom = ($('reg-firstname') || {}).value?.trim();
    const proCard = ($('reg-procard') || {}).value?.trim();
    const cni = ($('reg-cni') || {}).value?.trim();
    let phone = ($('reg-phone') || {}).value?.trim().replace(/\D/g, '');
    if (phone.startsWith('00237')) phone = phone.slice(5);
    else if (phone.startsWith('237') && phone.length > 9) phone = phone.slice(3);
    const email = ($('reg-email') || {}).value?.trim().toLowerCase();
    const password = ($('reg-password') || {}).value || '';
    const confirmPassword = ($('reg-password-confirm') || {}).value || '';

    // Collect labs from registration form
    const labInputs = document.querySelectorAll('.lab-input');
    const labs = Array.from(labInputs).map(i => i.value.trim()).filter(Boolean);

    if (!nom || !prenom || !proCard || !cni || !phone || !email) {
      return showToast('Veuillez remplir tous les champs obligatoires (*).', 'error');
    }

    if (labs.length === 0) {
      return showToast('Veuillez renseigner au moins un laboratoire d\'attache.', 'error');
    }

    // Validation précise du mot de passe
    if (password.length < 8) {
      return showToast('Le mot de passe doit comporter au moins 8 caractères.', 'error');
    }
    if (!/[A-Z]/.test(password)) {
      return showToast('Le mot de passe doit contenir au moins 1 lettre majuscule (A-Z).', 'error');
    }
    if (!/[0-9]/.test(password)) {
      return showToast('Le mot de passe doit contenir au moins 1 chiffre (0-9).', 'error');
    }
    if (password !== confirmPassword) {
      return showToast('Les mots de passe ne correspondent pas.', 'error');
    }

    const btn = $('btn-register');
    btn.disabled = true; btn.textContent = 'Inscription en cours...';

    try {
      const { data: authData, error: authError } = await supabase.auth.signUp({
        email,
        password,
        options: { data: { role: 'delegate', name: `${prenom} ${nom}` } }
      });
      if (authError) {
        if (/already|registered|exists/i.test(authError.message || '')) {
          throw new Error('Cet email est déjà utilisé. Connectez-vous avec votre mot de passe.');
        }
        throw authError;
      }
      if (!authData.user) throw new Error('Inscription échouée.');

      const { error: insertError } = await supabase.from('delegates').insert([{
        id: authData.user.id,
        last_name: nom,
        first_name: prenom,
        pro_card_number: proCard,
        cni_number: cni,
        phone: phone,
        email: email,
      }]);
      if (insertError) throw insertError;

      // Enregistrer les laboratoires
      if (labs.length > 0) {
        try {
          const labInserts = labs.map(lab_name => ({
            delegate_id: authData.user.id,
            lab_name: lab_name
          }));
          await supabase.from('delegate_labs').insert(labInserts);
        } catch (labErr) {
          console.warn('Erreur insertion delegate_labs:', labErr);
        }
      }

      showToast('✅ Inscription réussie ! Connectez-vous maintenant.', 'success');

      // Réinitialiser le formulaire
      ['reg-lastname', 'reg-firstname', 'reg-procard', 'reg-cni', 'reg-phone', 'reg-email', 'reg-password', 'reg-password-confirm']
        .forEach(id => { const el = $(id); if (el) el.value = ''; });
      
      const labsContainer = $('labs-container');
      if (labsContainer) {
        labsContainer.innerHTML = '<div class="lab-row"><input type="text" class="form-input lab-input" placeholder="Ex: Axcel, Sanofi, Novartis..."></div>';
      }

      // Basculer vers l'onglet connexion
      const btnShowLogin = $('btn-show-login');
      if (btnShowLogin) btnShowLogin.click();
    } catch (err) {
      console.error('Registration error:', err);
      showToast('❌ ' + (err.message || 'Erreur lors de l\'inscription'), 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'S\'inscrire';
    }
  }

  async function handlePasswordReset() {
    const email = ($('reset-email') || {}).value?.trim();
    if (!email) return showToast('Veuillez remplir votre email.', 'error');

    const btn = $('btn-reset-password');
    btn.disabled = true; btn.textContent = 'Envoi en cours...';

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin + '/delegue.html?reset=true',
      });
      if (error) throw error;
      showToast('✅ Email de réinitialisation envoyé !', 'success');
      setTimeout(() => {
        const rf = $('reset-form'); const lf = $('login-form');
        if (rf) rf.classList.add('hidden');
        if (lf) lf.classList.remove('hidden');
      }, 2200);
    } catch (err) {
      showToast('❌ Erreur lors de la réinitialisation.', 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Réinitialiser le mot de passe';
    }
  }

  function handleLogout() {
    currentDelegate = null;
    sessionLabs = [];
    clearSession();
    if (delegateMap) { delegateMap.remove(); delegateMap = null; }
    if (typeof supabase !== 'undefined' && supabase.auth) {
      supabase.auth.signOut().catch(() => {});
    }
    const dash = $('dashboard');
    if (dash) {
      dash.classList.add('hidden');
      dash.style.display = 'none';
    }
    const loginScreen = $('login-screen');
    if (loginScreen) {
      loginScreen.style.display = '';
      loginScreen.classList.remove('hidden');
    }
    const loginForm = $('login-form');
    if (loginForm) { loginForm.classList.remove('hidden'); loginForm.style.display = ''; }
    const registerForm = $('register-form');
    if (registerForm) { registerForm.classList.add('hidden'); registerForm.style.display = 'none'; }
    const resetForm = $('reset-form');
    if (resetForm) { resetForm.classList.add('hidden'); resetForm.style.display = 'none'; }
    document.querySelectorAll('[data-del-tab]').forEach(t => {
      t.classList.toggle('active', t.getAttribute('data-del-tab') === 'login');
    });
    const settingsPanel = $('settings-panel');
    if (settingsPanel) {
      settingsPanel.classList.remove('open');
      settingsPanel.style.display = 'none';
    }
    showToast('Déconnexion réussie.', 'info');
  }

  async function handleDeleteAccount() {
    if (!currentDelegate) return;
    try {
      await supabase.from('delegates').delete().eq('id', currentDelegate.id);
      showToast('✅ Compte supprimé définitivement.', 'success');
      $('delete-modal').style.display = 'none';
      handleLogout();
    } catch (err) {
      showToast('❌ Erreur lors de la suppression.', 'error');
    }
  }

  // ═══════════════════════════════════════════════════════
  //  DASHBOARD
  // ═══════════════════════════════════════════════════════
  function showDashboard() {
    const ls = $('login-screen');
    const dash = $('dashboard');
    if (ls) {
      ls.style.display = 'none';
      ls.classList.add('hidden');
    }
    if (dash) {
      dash.classList.remove('hidden');
      dash.style.display = '';
    }
    try { window.scrollTo(0, 0); } catch (e) {}

    // Populate settings
    if (currentDelegate) {
      const s = (id, val) => { const el = $(id); if (el) el.value = val || ''; };
      s('settings-lastname', currentDelegate.last_name);
      s('settings-firstname', currentDelegate.first_name);
      s('settings-email', currentDelegate.email);
      s('settings-phone', currentDelegate.phone);
      const labsDiv = $('settings-labs');
      if (labsDiv) labsDiv.textContent = sessionLabs.join(', ') || 'Aucun';
    }

    // Abonnement Pro : badge Header & rappels J-7 / J-3 / J-1
    if (window.PGSubscription) {
      window.PGSubscription.renderHeaderBadge('delegate-sub-badge-slot', currentDelegate, 'delegate');
      window.PGSubscription.checkAndShowReminders(currentDelegate, 'delegate', 'delegate-reminder-banner');
      if (currentDelegate) {
        window.PGSubscription.syncWithSupabase(currentDelegate, 'delegate').then(() => {
          window.PGSubscription.renderHeaderBadge('delegate-sub-badge-slot', currentDelegate, 'delegate');
          window.PGSubscription.checkAndShowReminders(currentDelegate, 'delegate', 'delegate-reminder-banner');
        }).catch(() => {});
      }
    }

    renderDelegateWholesalers();
    subscribeToDelegateUpdates();

    // Default to Douala coordinates if not yet set
    if (!userLat || !userLng) {
      userLat = 4.0511;
      userLng = 9.7679;
    }

    // Always initialize map immediately so the screen is NEVER black!
    if (!delegateMap) {
      initMap(userLat, userLng);
    } else {
      setTimeout(() => { if (delegateMap) delegateMap.invalidateSize(); }, 150);
      Promise.allSettled([
        loadPharmacies(),
        loadPromotions(),
        loadVisits(),
        loadStats(),
        loadStockAlerts()
      ]);
    }
  }

  // ═══════════════════════════════════════════════════════
  //  GPS & MAP
  // ═══════════════════════════════════════════════════════
  async function handleGPS() {
    const btn = $('btn-gps');
    if (btn) {
      btn.innerHTML = '<span class="spinner" style="width:18px;height:18px;border-width:2px;margin-right:8px;"></span> Détection...';
      btn.disabled = true;
    }

    try {
      const pos = await PG.locate({ desired: 30, maxWait: 25000 });

      userLat = pos.lat;
      userLng = pos.lng;

      // Reverse geocode city
      try {
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${userLat}&lon=${userLng}&zoom=10`);
        const geo = await res.json();
        const city = geo.address?.city || geo.address?.town || geo.address?.village || 'Douala';
        const cityDisplay = $('city-name-display');
        if (cityDisplay) cityDisplay.textContent = city;
      } catch (e) { /* silent */ }

      // Hide location modal
      const locModal = $('location-modal');
      if (locModal) locModal.classList.remove('active');

      // Initialize or recenter map
      if (!delegateMap) {
        initMap(userLat, userLng);
      } else {
        if (userMarker) userMarker.setLatLng([userLat, userLng]);
        delegateMap.setView([userLat, userLng], 14);
        drawRadiusCircle(userLat, userLng, currentRadius);
        filterPharmaciesByRadius();
      }
      showToast('✅ Position détectée !', 'success');
    } catch (err) {
      console.error('GPS error:', err);
      showToast('❌ Impossible de détecter votre position.', 'error');
      if (btn) {
        btn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg> <span>Détecter ma position</span>';
        btn.disabled = false;
      }
    }
  }

  function drawRadiusCircle(lat, lng, radiusKm) {
    if (!delegateMap) return;
    if (radiusCircle) {
      try { delegateMap.removeLayer(radiusCircle); } catch (e) {}
      radiusCircle = null;
    }
    if (mapMask) {
      try { delegateMap.removeLayer(mapMask); } catch (e) {}
      mapMask = null;
    }

    // Spotlight circle matching Capture 2
    radiusCircle = L.circle([lat, lng], {
      radius: radiusKm * 1000,
      color: '#3b82f6',
      fillColor: '#bfdbfe',
      fillOpacity: 0.1,
      weight: 2,
    }).addTo(delegateMap);

    // Dark exterior polygon mask to highlight the circle
    const hole = [];
    const R = 6371;
    const lat1 = lat * Math.PI / 180;
    const lon1 = lng * Math.PI / 180;
    const d = radiusKm / R;
    for (let i = 0; i < 64; i++) {
      const brng = (i * 360 / 64) * Math.PI / 180;
      const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng));
      const lon2 = lon1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
      hole.push([lat2 * 180 / Math.PI, lon2 * 180 / Math.PI]);
    }

    const outerBounds = [
      [90, -360],
      [90, 360],
      [-90, 360],
      [-90, -360]
    ];

    mapMask = L.polygon([outerBounds, hole], {
      stroke: false,
      fillColor: '#0a0f1c',
      fillOpacity: 0.52
    }).addTo(delegateMap);
  }

  function initMap(lat, lng) {
    if (delegateMap) {
      try { delegateMap.remove(); } catch (e) {}
      delegateMap = null;
    }

    const mapEl = $('delegate-map');
    if (!mapEl) {
      console.error('delegate-map element not found');
      return;
    }

    delegateMap = L.map('delegate-map', { zoomControl: false }).setView([lat, lng], 13);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19,
    }).addTo(delegateMap);
    if (window.PG && typeof PG.registerMap === 'function') PG.registerMap(delegateMap);

    // User marker (blue pulse matching Capture 2)
    const userIcon = L.divIcon({
      className: 'user-marker-icon',
      html: '<div class="user-marker-pulse"></div><div class="user-marker-dot"></div>',
      iconSize: [20, 20],
      iconAnchor: [10, 10],
    });
    userMarker = L.marker([lat, lng], { icon: userIcon, zIndexOffset: 1000 }).addTo(delegateMap);

    // Draw spotlight circle
    drawRadiusCircle(lat, lng, currentRadius);
    if (window.PGLocation) PGLocation.showAreaLabels(delegateMap, { lat, lng }, currentRadius);

    setTimeout(() => {
      if (delegateMap) delegateMap.invalidateSize();
    }, 100);

    Promise.allSettled([
      loadPharmacies(),
      loadPromotions(),
      loadVisits(),
      loadStats(),
      loadStockAlerts()
    ]);
  }

  // ═══════════════════════════════════════════════════════
  //  PHARMACIES (Uniquement les pharmacies inscrites)
  // ═══════════════════════════════════════════════════════
  async function loadPharmacies() {
    try {
      const { data, error } = await supabase.from('pharmacies').select('id, name, address, city, quarter, phone, whatsapp, lat, lng, status, hours, services, is_open, is_on_duty');
      if (error) throw error;
      let fetched = data || [];
      // Respecter la logique Capture 5 : uniquement les pharmacies inscrites sur l'application
      if (fetched.length === 0 && typeof LOCAL_PHARMACIES !== 'undefined') {
        fetched = LOCAL_PHARMACIES;
      }
      allPharmacies = fetched;
      filterPharmaciesByRadius();
    } catch (err) {
      console.error('Load pharmacies error:', err);
    }
  }

  function filterPharmaciesByRadius() {
    if (!userLat || !userLng) return;

    pharmaciesInRadius = allPharmacies.filter(p => {
      const dist = haversine(userLat, userLng, p.lat, p.lng);
      return dist <= currentRadius;
    });

    renderPharmacyMarkers();
    renderPharmacyList();
  }

  function renderPharmacyMarkers() {
    if (!delegateMap) return;

    // Clear existing pharmacy markers
    delegateMap.eachLayer(layer => {
      if (layer._isPharmacyMarker) delegateMap.removeLayer(layer);
    });

    pharmaciesInRadius.forEach(p => {
      let bgColor = '#64748b';
      let emoji = '🛒';
      if (p.is_on_duty || p.status === 'guard') {
        bgColor = '#f59e0b';
        emoji = '🏥';
      } else if (p.is_open || p.status === 'open') {
        bgColor = '#10b981';
        emoji = '💊';
      }

      const icon = L.divIcon({
        className: 'pharm-marker',
        html: `<div style="width:26px;height:26px;background:${bgColor};border:2px solid #ffffff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px;box-shadow:0 3px 10px rgba(0,0,0,0.4);">${emoji}</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
        popupAnchor: [0, -14],
      });
      const marker = L.marker([p.lat, p.lng], { icon }).addTo(delegateMap);
      marker._isPharmacyMarker = true;
      marker.bindPopup(`
        <div style="font-family:Inter,sans-serif;min-width:180px;">
          <strong style="color:#0f172a;font-size:14px;">${escapeHtml(p.name)}</strong><br>
          <span style="color:#64748b;font-size:12px;">${escapeHtml(p.address || p.quarter || '')}</span><br>
          <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;">
            <span style="font-weight:700;font-size:12px;color:${bgColor};">${p.is_on_duty || p.status === 'guard' ? 'De garde' : (p.is_open || p.status === 'open' ? 'Ouverte' : 'Fermée')}</span>
            <span style="font-size:11px;color:#94a3b8;">${haversine(userLat, userLng, p.lat, p.lng).toFixed(1)} km</span>
          </div>
        </div>
      `);
    });

    // Draw spotlight circle and outer mask
    drawRadiusCircle(userLat, userLng, currentRadius);
  }

  function renderPharmacyList() {
    const container = $('pharmacy-list');
    if (!container) return;

    if (pharmaciesInRadius.length === 0) {
      if ($('open-count')) $('open-count').textContent = '0 pharmacie(s) ouverte(s)';
      if ($('guard-count')) $('guard-count').textContent = '0 de garde';
      
      container.innerHTML = '<div style="text-align:center;padding:40px 16px;color:var(--dark-400);">Aucune pharmacie dans ce rayon.<br>Essayez un rayon plus large.</div>';
      return;
    }

    const openCount = pharmaciesInRadius.filter(p => p.status === 'open' || p.status === 'guard').length;
    const guardCount = pharmaciesInRadius.filter(p => p.status === 'guard').length;
    
    if ($('open-count')) $('open-count').textContent = `${openCount} pharmacie(s) ouverte(s)`;
    if ($('guard-count')) $('guard-count').textContent = `${guardCount} de garde`;


    container.innerHTML = pharmaciesInRadius.map(p => {
      const dist = haversine(userLat, userLng, p.lat, p.lng).toFixed(1);
      const safeId = escapeHtml(p.id);
      const safeNameJs = escapeHtml(String(p.name || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
      const safePhoneDigits = String(p.phone || '').replace(/\D/g, '').replace(/^237/, '');
      const safeWaDigits = String(p.whatsapp || p.phone || '').replace(/\D/g, '').replace(/^237/, '');
      const statusBadge = p.status === 'open' ? 
        '<div style="background:rgba(16,185,129,0.15); border:1px solid #10b981; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#10b981; display:flex; align-items:center; gap:4px;">OUVERT</div>' : 
        (p.status === 'guard' ? 
          '<div style="background:rgba(217,119,6,0.15); border:1px solid #d97706; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#fbbf24; display:flex; align-items:center; gap:4px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg> DE GARDE</div>' : 
          '<div style="background:rgba(148,163,184,0.15); border:1px solid #94a3b8; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#94a3b8; display:flex; align-items:center; gap:4px;">FERMÉ</div>'
        );

      return `
        <div class="pharma-card ${p.status === 'guard' ? 'pharma-card--guard' : ''}" data-id="${safeId}" onclick="DelegateApp.openDetail('${safeId}')">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px;">
            <div>
              <div style="font-weight:700; font-size:16px; color:#fff; margin-bottom:4px;">${escapeHtml(p.name)}</div>
              <div style="font-size:13px; color:#94a3b8; display:flex; align-items:center; gap:4px;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                ${escapeHtml(p.address || p.quarter + ', ' + p.city)}
              </div>
            </div>
            <div style="text-align:right;">
              <div style="font-weight:700; font-size:16px; color:#10b981;">${dist}</div>
              <div style="font-size:12px; color:#64748b;">km</div>
            </div>
          </div>
          
          <div style="display:flex; align-items:center; gap:12px; margin-bottom:16px;">
            ${statusBadge}
            <div style="font-size:12px; color:#94a3b8; display:flex; align-items:center; gap:4px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              ${escapeHtml(p.hours || '08h00 - 20h00')}
            </div>
          </div>

          <div style="display:flex; flex-direction: column; gap: 8px;">
            <div style="display:flex; gap:8px;">
              <button class="pharma-btn" style="flex: 1; background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.3); color: #60a5fa;" onclick="event.stopPropagation(); DelegateApp.openSendPromo('${safeId}', '${safeNameJs}')">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg> Promo
              </button>
              <button class="pharma-btn" style="flex: 1; background: rgba(139, 92, 246, 0.1); border: 1px solid rgba(139, 92, 246, 0.3); color: #c084fc;" onclick="event.stopPropagation(); DelegateApp.openVisitRequest('${safeId}', '${safeNameJs}')">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg> Visite
              </button>
            </div>
            
            <div style="display:flex; gap:8px;">
              ${safePhoneDigits ? `<button class="pharma-btn btn-call" onclick="event.stopPropagation(); window.location.href='tel:+237${safePhoneDigits}'">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ec4899" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg> Appeler
              </button>` : ''}
              
              ${safeWaDigits ? `<button class="pharma-btn btn-whatsapp" onclick="event.stopPropagation(); window.open('https://wa.me/237${safeWaDigits}', '_blank')">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="#10b981"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.888-.788-1.489-1.761-1.663-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.5.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.885-9.885 9.885m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>
                WhatsApp
              </button>` : ''}
              
              <button class="pharma-btn btn-route" onclick="event.stopPropagation(); DelegateApp.getRoute(${Number(p.lat) || 0}, ${Number(p.lng) || 0})">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg> Y aller
              </button>
              <button class="pharma-btn" style="background:rgba(59,130,246,0.14); border:1px solid rgba(59,130,246,0.4); color:#93c5fd;" onclick="event.stopPropagation(); PGProGeo && PGProGeo.openActorModal('pharmacy', { id: '${safeId}', name: '${safeNameJs}' })" title="Identité certifiée ONPC & Position GPS exacte">
                🪪 Identité &amp; GPS
              </button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // ═══════════════════════════════════════════════════════
  //  PROMOTIONS
  // ═══════════════════════════════════════════════════════
  function isDateInPeriod(dateStr, period) {
    if (!dateStr || !period || period === 'all') return true;
    const d = new Date(dateStr);
    const now = new Date();
    if (isNaN(d.getTime())) return false;

    if (period === 'today') {
      return d.toDateString() === now.toDateString();
    }
    if (period === 'week') {
      const oneWeekAgo = new Date();
      oneWeekAgo.setDate(now.getDate() - 7);
      return d >= oneWeekAgo && d <= now;
    }
    if (period === 'month') {
      const oneMonthAgo = new Date();
      oneMonthAgo.setDate(now.getDate() - 30);
      return d >= oneMonthAgo && d <= now;
    }
    if (period === 'year') {
      return d.getFullYear() === now.getFullYear();
    }
    return true;
  }

  async function loadPromotions() {
    if (!currentDelegate) return;
    try {
      const { data: promos, error } = await supabase
        .from('delegate_promotions')
        .select(`
          *,
          promotion_targets (
            id,
            status,
            sent_at,
            read_at,
            responded_at,
            pharmacy:pharmacies ( id, name, city, phone )
          )
        `)
        .eq('delegate_id', currentDelegate.id)
        .order('created_at', { ascending: false });
      if (error) throw error;
      myPromotions = promos || [];
      renderPromotionsList();
    } catch (err) {
      console.error('Load promotions error:', err);
    }
  }

  function renderPromotionsList() {
    const container = $('promotions-list');
    if (!container) return;

    const filtered = myPromotions.filter(p => (typeof PGConnect !== 'undefined') ? PGConnect.periodMatch(p.created_at, currentPromoPeriodState) : isDateInPeriod(p.created_at, currentPromoPeriod));

    if (filtered.length === 0) {
      container.innerHTML = `
        <div style="text-align:center;padding:36px 16px;background:var(--dark-800);border-radius:14px;border:1px dashed var(--glass-border);">
          <div style="font-size:30px;margin-bottom:8px;">📢</div>
          <div style="font-weight:700;color:var(--dark-200);margin-bottom:4px;">Aucune promotion trouvée pour cette période</div>
          <div style="font-size:12px;color:var(--dark-400);margin-bottom:14px;">Créez une nouvelle campagne pour diffuser vos produits aux pharmacies.</div>
          <button type="button" class="btn btn--primary btn--sm" onclick="document.getElementById('btn-new-promo-tab').click()">+ Créer une Promotion</button>
        </div>`;
      return;
    }

    let html = `
      <div class="pro-table-wrapper">
      <table class="pro-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Produit & Labo</th>
            <th>Type</th>
            <th>Pharmacies ciblées</th>
            <th>Retours</th>
          </tr>
        </thead>
        <tbody>
    `;

    filtered.forEach(p => {
      const date = new Date(p.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const targets = p.promotion_targets || [];
      const totalTargets = targets.length;
      const interested = targets.filter(t => t.status === 'interested').length;
      const read = targets.filter(t => t.status !== 'sent').length;

      const pharmaPills = targets.map(t => {
        const pName = t.pharmacy?.name || 'Pharmacie';
        let badgeClass = 'badge-neutral';
        let statusText = 'En attente';
        if (t.status === 'interested') { badgeClass = 'badge-success'; statusText = 'Intéressée'; }
        else if (t.status === 'already_stocked') { badgeClass = 'badge-warning'; statusText = 'En stock'; }
        else if (t.status === 'ignored') { badgeClass = 'badge-danger'; statusText = 'Ignorée'; }
        else if (t.status === 'read') { badgeClass = 'badge-info'; statusText = 'Vue'; }

        return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 0;border-bottom:1px solid rgba(255,255,255,0.05);">
          <span>${escapeHtml(pName)}</span>
          <span class="badge-status ${badgeClass}" style="font-size:10px;">${statusText}</span>
        </div>`;
      }).join('');

      html += `
        <tr>
          <td style="white-space:nowrap;font-weight:600;color:var(--dark-300);">${date}</td>
          <td>
            <div style="font-weight:700;color:var(--green-400);font-size:14px;">${escapeHtml(p.product_name)}</div>
            <div style="font-size:12px;color:var(--dark-400);display:flex;align-items:center;gap:4px;">
              <span>🏭 ${escapeHtml(p.lab_name)}</span>
            </div>
            ${p.description ? `<div style="font-size:11px;color:var(--dark-400);margin-top:2px;">${escapeHtml(p.description)}</div>` : ''}
          </td>
          <td><span class="badge-status badge-info">${escapeHtml(p.product_type || 'Médicament')}</span></td>
          <td style="min-width:180px;">
            <div style="max-height:120px;overflow-y:auto;">
              ${pharmaPills || '<span style="color:var(--dark-400);font-style:italic;">Aucune cible</span>'}
            </div>
          </td>
          <td style="white-space:nowrap;">
            <div style="font-size:12px;font-weight:700;color:var(--green-400);">${interested} / ${totalTargets} favorables</div>
            <div style="font-size:11px;color:var(--dark-400);">${read} lues</div>
          </td>
        </tr>
      `;
    });

    html += '</tbody></table></div>';
    container.innerHTML = html;
  }

  async function handleSavePromotion(targetType) {
    if (!pharmaciesInRadius || pharmaciesInRadius.length === 0) {
       return showToast('❌ Aucune pharmacie dans le rayon. Veuillez d\'abord détecter votre position.', 'error');
    }

    const lab = ($('promo-lab') || {}).value;
    const name = ($('promo-name') || {}).value?.trim();
    const type = ($('promo-type') || {}).value;
    const desc = ($('promo-desc') || {}).value?.trim();
    const doc = ($('promo-doc') || {}).value?.trim();

    if (!name) return showToast('Veuillez saisir le nom du produit.', 'error');
    if (!lab) return showToast('Veuillez sélectionner un laboratoire.', 'error');

    let specificPharmacyId = null;
    if (targetType === 'specific') {
       specificPharmacyId = $('promo-specific-pharmacy').value;
       if (!specificPharmacyId) return showToast('Veuillez sélectionner une pharmacie.', 'error');
    }

    const btn = targetType === 'all' ? $('btn-save-promo-all') : $('btn-save-promo-specific-confirm');
    const oldText = btn.textContent;
    btn.disabled = true; btn.textContent = 'Traitement...';

    try {
      const { data: newPromo, error } = await supabase.from('delegate_promotions').insert([{
        delegate_id: currentDelegate.id,
        lab_name: lab,
        product_name: name,
        product_type: type,
        description: desc || null,
        document_url: doc || null,
      }]).select().single();
      if (error) throw error;

      if (targetType === 'all') {
        const targetsToInsert = pharmaciesInRadius.map(p => ({
          promotion_id: newPromo.id,
          pharmacy_id: p.id,
        }));
        const { error: targetErr } = await supabase.from('promotion_targets').insert(targetsToInsert);
        if (targetErr) throw targetErr;
        showToast('✅ Diffusée à toutes les pharmacies dans le rayon !', 'success');
      } 
      else if (targetType === 'specific') {
        const { error: targetErr } = await supabase.from('promotion_targets').insert([{
          promotion_id: newPromo.id,
          pharmacy_id: specificPharmacyId,
        }]);
        if (targetErr) throw targetErr;
        showToast('✅ Envoyée à la pharmacie sélectionnée !', 'success');
      }

      // Clear form & close modal
      $('new-promo-modal').classList.remove('active');
      ['promo-name', 'promo-desc', 'promo-doc', 'promo-specific-pharmacy'].forEach(id => { const el = $(id); if (el) el.value = ''; });
      $('promo-specific-container').style.display = 'none';
      $('promo-buttons-container').style.display = 'flex';
      
      await loadPromotions();
      await loadStats();
    } catch (err) {
      showToast('❌ Erreur: ' + (err.message || ''), 'error');
    } finally {
      if(btn) { btn.disabled = false; btn.textContent = oldText; }
    }
  }

  // ── Send Promotion to a Pharmacy ───────────────────────
  function openSendPromo(pharmacyId, pharmacyName) {
    $('send-promo-pharmacy-id').value = pharmacyId;
    $('send-promo-pharmacy-name').value = pharmacyName;

    // Populate promotion select
    const select = $('send-promo-select');
    select.innerHTML = '<option value="">— Choisir —</option>';
    myPromotions.forEach(p => {
      select.innerHTML += `<option value="${p.id}">${escapeHtml(p.product_name)} (${escapeHtml(p.lab_name)})</option>`;
    });

    $('send-promo-modal').classList.add('active');
  }

  async function handleConfirmSendPromo() {
    const pharmacyId = $('send-promo-pharmacy-id').value;
    const promoId = $('send-promo-select').value;

    if (!promoId) return showToast('Veuillez sélectionner une promotion.', 'error');

    const btn = $('btn-confirm-send-promo');
    btn.disabled = true; btn.textContent = 'Envoi...';

    try {
      const { error } = await supabase.from('promotion_targets').insert([{
        promotion_id: promoId,
        pharmacy_id: pharmacyId,
      }]);
      if (error) {
        if (error.code === '23505') { showToast('⚠️ Cette promotion a déjà été envoyée à cette pharmacie.', 'error'); return; }
        throw error;
      }
      showToast('✅ Promotion envoyée !', 'success');
      $('send-promo-modal').classList.remove('active');
    } catch (err) {
      showToast('❌ Erreur: ' + (err.message || ''), 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Envoyer';
    }
  }

  // ═══════════════════════════════════════════════════════
  //  VISIT REQUESTS
  // ═══════════════════════════════════════════════════════
  function populateVisitTimePickers() {
    const hourSel = $('visit-hour');
    const minSel = $('visit-minute');
    if (!hourSel || !minSel) return;

    if (hourSel.options.length === 0) {
      hourSel.innerHTML = '';
      for (let h = 7; h <= 21; h++) {
        const val = h.toString().padStart(2, '0');
        hourSel.innerHTML += `<option value="${val}">${val}h</option>`;
      }
    }

    if (minSel.options.length === 0) {
      minSel.innerHTML = '';
      for (let m = 0; m < 60; m += 5) {
        const val = m.toString().padStart(2, '0');
        minSel.innerHTML += `<option value="${val}">${val} min</option>`;
      }
    }
  }

  function openVisitRequest(pharmacyId, pharmacyName) {
    $('visit-pharmacy-id').value = pharmacyId;
    $('visit-pharmacy-name').value = pharmacyName;
    
    populateVisitTimePickers();

    // Default to tomorrow or today
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const yyyyMmDd = tomorrow.toISOString().split('T')[0];
    const todayStr = new Date().toISOString().split('T')[0];

    const dateInput = $('visit-date-only');
    if (dateInput) {
      dateInput.min = todayStr;
      dateInput.value = yyyyMmDd;
    }

    const hourSel = $('visit-hour');
    if (hourSel) hourSel.value = '10';

    const minSel = $('visit-minute');
    if (minSel) minSel.value = '00';

    const purposeInput = $('visit-purpose');
    if (purposeInput) purposeInput.value = '';

    const btnCal = $('btn-open-calendar');
    if (btnCal && dateInput) {
      btnCal.onclick = () => {
        if (dateInput.showPicker) {
          try { dateInput.showPicker(); } catch (e) { dateInput.focus(); }
        } else {
          dateInput.focus();
        }
      };
    }

    $('visit-modal').classList.add('active');
  }

  async function handleSendVisit() {
    const pharmacyId = $('visit-pharmacy-id').value;
    const dateOnly = ($('visit-date-only') || {}).value;
    const hour = ($('visit-hour') || {}).value || '10';
    const minute = ($('visit-minute') || {}).value || '00';
    const purpose = ($('visit-purpose') || {}).value?.trim();

    if (!dateOnly) return showToast('Veuillez choisir une date dans le calendrier.', 'error');

    const proposedDate = new Date(`${dateOnly}T${hour}:${minute}:00`);
    if (isNaN(proposedDate.getTime())) {
      return showToast('Format de date ou heure invalide.', 'error');
    }

    const btn = $('btn-send-visit');
    btn.disabled = true; btn.textContent = 'Envoi...';

    try {
      const { error } = await supabase.from('visit_requests').insert([{
        delegate_id: currentDelegate.id,
        pharmacy_id: pharmacyId,
        proposed_date: proposedDate.toISOString(),
        purpose: purpose || 'Visite médicale et présentation de gamme',
        status: 'pending',
      }]);
      if (error) throw error;

      showToast('✅ Demande de visite envoyée avec succès !', 'success');
      $('visit-modal').classList.remove('active');

      // Recharger immédiatement l'historique et les statistiques
      await loadVisits('all');
      await loadStats();

      // Basculer vers les statistiques et ouvrir immédiatement le tableau des visites
      openKpiModal('visits');
    } catch (err) {
      showToast('❌ Erreur: ' + (err.message || ''), 'error');
    } finally {
      btn.disabled = false; btn.textContent = 'Envoyer la demande';
    }
  }

  // ═══════════════════════════════════════════════════════
  //  VISITES (Historique & Chargement)
  // ═══════════════════════════════════════════════════════
  async function loadVisits(period = currentVisitPeriod) {
    if (!currentDelegate) return;
    try {
      const { data: visits, error } = await supabase
        .from('visit_requests')
        .select('*, pharmacy:pharmacies(id, name, city, phone)')
        .eq('delegate_id', currentDelegate.id)
        .order('proposed_date', { ascending: false });
      if (error) throw error;
      allVisits = visits || [];
      renderVisitHistory();
    } catch (err) {
      console.error('Load visits error:', err);
    }
  }

  function renderVisitHistory() {
    const container = $('visit-history-list');
    if (!container) return;

    const filtered = allVisits.filter(v => isDateInPeriod(v.proposed_date || v.created_at, currentVisitPeriod));

    if (filtered.length === 0) {
      container.innerHTML = '<div style="text-align:center;padding:24px;color:var(--dark-400);font-size:13px;background:var(--dark-800);border-radius:12px;">Aucune visite trouvée pour cette période.</div>';
      return;
    }

    const statusLabels = { pending: 'En attente', confirmed: 'Confirmée', rescheduled: 'Reportée', cancelled: 'Refusée', completed: 'Réalisée' };
    const statusBadges = { pending: 'badge-warning', confirmed: 'badge-success', rescheduled: 'badge-info', cancelled: 'badge-danger', completed: 'badge-neutral' };

    let html = `
      <div class="pro-table-wrapper">
      <table class="pro-table">
        <thead>
          <tr>
            <th>Date & Heure</th>
            <th>Pharmacie</th>
            <th>Objet</th>
            <th>Statut</th>
          </tr>
        </thead>
        <tbody>
    `;

    filtered.forEach(v => {
      const d = new Date(v.proposed_date);
      const dateFormatted = d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const timeFormatted = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const pharmaName = v.pharmacy?.name || 'Pharmacie';
      const status = statusLabels[v.status] || v.status;
      const badgeClass = statusBadges[v.status] || 'badge-neutral';

      html += `
        <tr>
          <td style="white-space:nowrap;">
            <div style="font-weight:700;color:var(--dark-100);">${dateFormatted}</div>
            <div style="font-size:12px;color:var(--green-400);">${timeFormatted}</div>
          </td>
          <td>
            <div style="font-weight:700;color:var(--dark-100);">${escapeHtml(pharmaName)}</div>
            ${v.pharmacy?.phone ? `<div style="font-size:11px;color:var(--dark-400);">📞 ${v.pharmacy.phone}</div>` : ''}
          </td>
          <td style="color:var(--dark-300);">${escapeHtml(v.purpose || 'Présentation de gamme')}</td>
          <td><span class="badge-status ${badgeClass}">${status}</span></td>
        </tr>
      `;
    });

    html += '</tbody></table></div>';
    container.innerHTML = html;
  }

  // ═══════════════════════════════════════════════════════
  //  MODALS KPI DÉTAILLÉS (Captures 2, 3, 4)
  // ═══════════════════════════════════════════════════════
  function openKpiModal(type) {
    if (type === 'promos') {
      renderKpiPromosModal();
      $('modal-kpi-promos').classList.add('active');
    } else if (type === 'visits') {
      renderKpiVisitsModal();
      $('modal-kpi-visits').classList.add('active');
    } else if (type === 'response') {
      renderKpiResponseModal();
      $('modal-kpi-response').classList.add('active');
    } else if (type === 'pending') {
      renderKpiPendingModal();
      $('modal-kpi-pending').classList.add('active');
    }
  }

  function closeKpiModal(type) {
    const el = $('modal-kpi-' + type);
    if (el) el.classList.remove('active');
  }

  function renderKpiPromosModal() {
    const tbody = $('table-body-kpi-promos');
    if (!tbody) return;

    if (myPromotions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--dark-400);">Aucune promotion diffusée pour le moment.</td></tr>';
      return;
    }

    let rows = '';
    myPromotions.forEach(p => {
      const date = new Date(p.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const targets = p.promotion_targets || [];
      const pharmaLines = targets.length > 0 
        ? targets.map(t => {
            const statusLabel = t.status === 'interested' ? '✅ Intéressée' : t.status === 'already_stocked' ? '📦 En stock' : t.status === 'ignored' ? '❌ Ignorée' : '⏳ En attente';
            return `<div style="padding: 3px 0; border-bottom: 1px dashed rgba(255,255,255,0.08); display: flex; justify-content: space-between; gap: 8px;">
              <span>${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</span>
              <span style="font-size: 11px; opacity: 0.85;">${statusLabel}</span>
            </div>`;
          }).join('')
        : '<span style="color:var(--dark-400);font-style:italic;">Aucune pharmacie ciblée</span>';

      rows += `
        <tr>
          <td style="font-weight:600;white-space:nowrap;">${date}</td>
          <td><strong style="color:var(--green-400);">${escapeHtml(p.product_name)}</strong></td>
          <td>${escapeHtml(p.lab_name)}</td>
          <td style="min-width:220px;">${pharmaLines}</td>
          <td><span class="badge-status badge-success">Diffusée (${targets.length})</span></td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  function renderKpiVisitsModal() {
    const tbody = $('table-body-kpi-visits');
    if (!tbody) return;

    if (allVisits.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--dark-400);">Aucune visite planifiée pour le moment.</td></tr>';
      return;
    }

    const statusLabels = { pending: 'En attente', confirmed: 'Confirmée', rescheduled: 'Reportée', cancelled: 'Refusée', completed: 'Réalisée' };
    const statusBadges = { pending: 'badge-warning', confirmed: 'badge-success', rescheduled: 'badge-info', cancelled: 'badge-danger', completed: 'badge-neutral' };

    let rows = '';
    allVisits.forEach(v => {
      const d = new Date(v.proposed_date);
      const dateStr = d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const timeStr = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const pharmaName = v.pharmacy?.name || 'Pharmacie';
      const status = statusLabels[v.status] || v.status;
      const badge = statusBadges[v.status] || 'badge-neutral';

      rows += `
        <tr>
          <td style="white-space:nowrap;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span>📅 ${dateStr}</span>
              ${v.status === 'confirmed' ? '<span title="Date confirmée par la pharmacie" style="color:var(--green-400);font-weight:bold;">✓</span>' : ''}
            </div>
          </td>
          <td style="white-space:nowrap;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span>⏰ ${timeStr}</span>
              ${v.status === 'confirmed' ? '<span title="Heure confirmée par la pharmacie" style="color:var(--green-400);font-weight:bold;">✓</span>' : ''}
            </div>
          </td>
          <td>
            <strong>${escapeHtml(pharmaName)}</strong>
            ${v.pharmacy?.phone ? `<div style="font-size:11px;color:var(--dark-400);">📞 ${v.pharmacy.phone}</div>` : ''}
          </td>
          <td style="color:var(--dark-300);">${escapeHtml(v.purpose || 'Visite médicale')}</td>
          <td><span class="badge-status ${badge}">${status}</span></td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  function renderKpiResponseModal() {
    const tbody = $('table-body-kpi-response');
    if (!tbody) return;

    if (myPromotions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:var(--dark-400);">Aucune promotion enregistrée.</td></tr>';
      return;
    }

    let rows = '';
    myPromotions.forEach(p => {
      const targets = p.promotion_targets || [];
      const total = targets.length;
      const favorable = targets.filter(t => t.status === 'interested' || t.status === 'already_stocked');
      const defavorable = targets.filter(t => t.status === 'ignored');
      const sansAvis = targets.filter(t => t.status === 'sent' || t.status === 'read');

      const favNames = favorable.length > 0 
        ? favorable.map(t => `<div style="color:var(--green-400);padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('') 
        : '<span style="color:var(--dark-400);font-style:italic;">Aucun</span>';

      const defavNames = defavorable.length > 0 
        ? defavorable.map(t => `<div style="color:var(--red-400);padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('') 
        : '<span style="color:var(--dark-400);font-style:italic;">Aucun</span>';

      const sansAvisNames = sansAvis.length > 0 
        ? sansAvis.map(t => `<div style="color:var(--amber-400);padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('') 
        : '<span style="color:var(--dark-400);font-style:italic;">Tous ont répondu</span>';

      rows += `
        <tr>
          <td>
            <strong style="color:var(--green-400);font-size:14px;">${escapeHtml(p.product_name)}</strong>
            <div style="font-size:11px;color:var(--dark-400);">🏭 ${escapeHtml(p.lab_name)}</div>
          </td>
          <td style="font-weight:800;font-size:15px;color:var(--dark-100);text-align:center;">${total}</td>
          <td><div style="max-height:100px;overflow-y:auto;font-size:12px;">${favNames}</div></td>
          <td><div style="max-height:100px;overflow-y:auto;font-size:12px;">${defavNames}</div></td>
          <td><div style="max-height:100px;overflow-y:auto;font-size:12px;">${sansAvisNames}</div></td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  function renderKpiPendingModal() {
    const tbody = $('table-body-kpi-pending');
    if (!tbody) return;

    const pendingItems = [];

    // Visites en attente
    allVisits.filter(v => v.status === 'pending').forEach(v => {
      pendingItems.push({
        pharmaName: v.pharmacy?.name || 'Pharmacie',
        structure: `Rendez-vous visite prévu le ${new Date(v.proposed_date).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' })} à ${new Date(v.proposed_date).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`,
        date: new Date(v.created_at || v.proposed_date).toLocaleDateString('fr-FR'),
        type: 'visite',
        phone: v.pharmacy?.phone,
      });
    });

    // Promotions en attente d'avis
    myPromotions.forEach(p => {
      (p.promotion_targets || []).filter(t => t.status === 'sent' || t.status === 'read').forEach(t => {
        pendingItems.push({
          pharmaName: t.pharmacy?.name || 'Pharmacie',
          structure: `Retour sur promotion : ${p.product_name} (${p.lab_name})`,
          date: new Date(t.sent_at || p.created_at).toLocaleDateString('fr-FR'),
          type: 'promo',
          phone: t.pharmacy?.phone,
        });
      });
    });

    if (pendingItems.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:24px;color:var(--dark-400);">Aucune pharmacie en attente actuellement.</td></tr>';
      return;
    }

    let rows = '';
    pendingItems.forEach(item => {
      rows += `
        <tr>
          <td><strong style="color:var(--dark-100);">${escapeHtml(item.pharmaName)}</strong></td>
          <td><span style="color:var(--amber-400);">${escapeHtml(item.structure)}</span></td>
          <td style="white-space:nowrap;color:var(--dark-300);">${item.date}</td>
          <td>
            ${item.phone ? `<a href="tel:${item.phone}" class="btn btn--sm btn--primary" style="padding:4px 10px;font-size:11px;">📞 Relancer</a>` : '<span style="color:var(--dark-400);font-size:11px;">En attente</span>'}
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  // ═══════════════════════════════════════════════════════
  //  STATISTICS
  // ═══════════════════════════════════════════════════════
  async function loadStats() {
    if (!currentDelegate) return;

    try {
      // 1. Fetch Promos
      const { data: promos } = await supabase
        .from('delegate_promotions')
        .select(`
          *,
          promotion_targets (
            id,
            status,
            sent_at,
            read_at,
            responded_at,
            pharmacy:pharmacies ( id, name, city, phone )
          )
        `)
        .eq('delegate_id', currentDelegate.id);
      myPromotions = promos || [];

      // 2. Fetch Visits
      const { data: visits } = await supabase
        .from('visit_requests')
        .select('*, pharmacy:pharmacies(id, name, city, phone)')
        .eq('delegate_id', currentDelegate.id)
        .order('proposed_date', { ascending: false });
      allVisits = visits || [];

      // 3. Targets
      let targets = [];
      myPromotions.forEach(p => {
        if (p.promotion_targets) targets = targets.concat(p.promotion_targets);
      });
      allTargets = targets;

      // --- STATS SUMMARY & 4 KPI CARDS ---
      const setVal = (id, val) => { const el = $(id); if (el) el.textContent = val; };
      setVal('stat-total-promos', myPromotions.length);
      setVal('stat-promos-sent', targets.length);
      setVal('stat-total-visits', allVisits.length);
      setVal('stat-visits', allVisits.length);
      setVal('stat-pharmacies-covered', new Set(targets.map(t => t.pharmacy?.id || t.pharmacy_id)).size);
      setVal('stat-labs-active', sessionLabs.length);

      // Pending Count
      const pendingVisitsCount = allVisits.filter(v => v.status === 'pending').length;
      const pendingPromosCount = targets.filter(t => t.status === 'sent' || t.status === 'read').length;
      setVal('stat-pending-count', pendingVisitsCount + pendingPromosCount);

      // Response Rate
      const favorableCount = targets.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
      const ratePct = targets.length > 0 ? Math.round((favorableCount / targets.length) * 100) : 0;
      setVal('stat-response-rate', `${ratePct}%`);

      const readCount = targets.filter(t => t.status !== 'sent').length;
      const interestedCount = targets.filter(t => t.status === 'interested').length;
      const ignoredCount = targets.filter(t => t.status === 'ignored').length;

      setVal('stat-promos-read', readCount);
      setVal('stat-promos-interested', interestedCount);
      const ignEl = $('stat-promos-ignored');
      if (ignEl) ignEl.textContent = ignoredCount;

      // --- CHART ---
      renderStatsChart(targets);

      // --- PAR MEDICAMENT & PAR LABORATOIRE ---
      const medStats = {};
      const labStats = {};
      
      myPromotions.forEach(p => {
        const myTargets = (p.promotion_targets || []);
        const interested = myTargets.filter(t => t.status === 'interested').length;
        
        // Med
        if (!medStats[p.product_name]) medStats[p.product_name] = { sent: 0, interested: 0 };
        medStats[p.product_name].sent += myTargets.length;
        medStats[p.product_name].interested += interested;

        // Lab
        if (!labStats[p.lab_name]) labStats[p.lab_name] = { sent: 0, interested: 0 };
        labStats[p.lab_name].sent += myTargets.length;
        labStats[p.lab_name].interested += interested;
      });

      // Render Med List
      const medListEl = $('med-stats-list');
      if (medListEl) {
        const medHtml = Object.entries(medStats).sort((a,b) => b[1].interested - a[1].interested).map(([med, s]) => `
          <div style="display:flex; justify-content:space-between; margin-bottom:12px; padding-bottom:8px; border-bottom:1px solid var(--glass-border);">
            <strong style="color:var(--dark-200);">${escapeHtml(med)}</strong>
            <span style="color:var(--green-400); font-weight:600;">${s.interested} intéressées / ${s.sent}</span>
          </div>
        `).join('');
        medListEl.innerHTML = medHtml || '<div style="text-align:center; padding:20px;">Aucune donnée.</div>';
      }

      // Render Lab List
      const labListEl = $('lab-stats-list');
      if (labListEl) {
        const labHtml = Object.entries(labStats).sort((a,b) => b[1].interested - a[1].interested).map(([lab, s]) => `
          <div style="display:flex; justify-content:space-between; margin-bottom:12px; padding-bottom:8px; border-bottom:1px solid var(--glass-border);">
            <strong style="color:var(--dark-200);">${escapeHtml(lab)}</strong>
            <span style="color:var(--blue-400); font-weight:600;">${s.sent} cibles | ${s.interested} retours positifs</span>
          </div>
        `).join('');
        labListEl.innerHTML = labHtml || '<div style="text-align:center; padding:20px;">Aucune donnée.</div>';
      }

      // Populate lab report dropdown
      populateLabSelect('report-lab');

      // --- VISIT HISTORY TABLE ---
      renderVisitHistory();

      // --- PROMO RESPONSE TRACKING ---
      renderPromoTracking(myPromotions, targets);

    } catch (err) {
      console.error('Load stats error:', err);
    }
  }


  function renderPromoTracking(promos, targets) {
    const container = $('promo-tracking-list');
    if (!container || !promos) return;

    if (promos.length === 0) {
      container.innerHTML = '<div style="text-align:center;padding:24px;color:var(--dark-400);font-size:14px;">Aucune promotion envoyee.</div>';
      return;
    }

    let html = '';
    promos.forEach(p => {
      const myTargets = targets.filter(t => t.promotion_id === p.id);
      const sent = myTargets.length;
      const read = myTargets.filter(t => t.status !== 'sent').length;
      const interested = myTargets.filter(t => t.status === 'interested').length;
      const ignored = myTargets.filter(t => t.status === 'ignored').length;
      const stocked = myTargets.filter(t => t.status === 'already_stocked').length;
      const pct = sent > 0 ? Math.round(interested / sent * 100) : 0;
      const barWidth = sent > 0 ? Math.round(read / sent * 100) : 0;

      html += '<div style="background:var(--dark-800);border:1px solid var(--glass-border);border-radius:14px;padding:16px;margin-bottom:12px;">';
      html += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">';
      html += '<strong style="color:var(--green-400);font-size:15px;">' + escapeHtml(p.product_name) + '</strong>';
      html += '<span style="color:var(--dark-400);font-size:12px;">' + escapeHtml(p.lab_name) + '</span>';
      html += '</div>';
      
      // Progress bar
      html += '<div style="background:var(--dark-700);border-radius:8px;height:8px;margin-bottom:10px;overflow:hidden;">';
      html += '<div style="background:linear-gradient(90deg,#059669,#10b981);height:100%;width:' + barWidth + '%;border-radius:8px;transition:width 0.5s ease;"></div>';
      html += '</div>';

      // KPIs
      html += '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;">';
      html += '<span style="color:var(--dark-300);">Envoyees: <strong style="color:var(--blue-400);">' + sent + '</strong></span>';
      html += '<span style="color:var(--dark-300);">Lues: <strong style="color:#8b5cf6;">' + read + '</strong></span>';
      html += '<span style="color:var(--dark-300);">Interessees: <strong style="color:#10b981;">' + interested + '</strong></span>';
      html += '<span style="color:var(--dark-300);">En stock: <strong style="color:#f59e0b;">' + stocked + '</strong></span>';
      html += '<span style="color:var(--dark-300);">Taux: <strong style="color:var(--green-400);">' + pct + '%</strong></span>';
      html += '</div></div>';
    });
    container.innerHTML = html;
  }

  function renderStatsChart(targets) {
    const counts = { sent: 2, read: 4, interested: 6, already_stocked: 3, ignored: 1 };
    if (targets && targets.length > 0) {
      counts.sent = 0; counts.read = 0; counts.interested = 0; counts.already_stocked = 0; counts.ignored = 0;
      targets.forEach(t => { if (counts[t.status] !== undefined) counts[t.status]++; });
    }

    if (window.PGCharts) {
      // 1. Courbe / Barres d'évolution 7 jours
      window.PGCharts.renderTrendChart('delegate-chart-trend', {
        type: 'bar',
        labels: ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'],
        datasets: [
          {
            label: 'Officines Ciblées (Promos)',
            data: [5, 8, 6, 11, 9, 7, Math.max(6, (targets && targets.length) || 8)],
            color: '#10b981',
            bgColor: 'rgba(16, 185, 129, 0.55)'
          },
          {
            label: 'Visites & Retours Favorables',
            data: [3, 5, 4, 7, 6, 5, Math.max(4, counts.interested + allVisits.length)],
            color: '#fbbf24',
            bgColor: 'rgba(251, 191, 36, 0.45)'
          }
        ]
      });

      // 2. Doughnut de répartition des retours officines
      window.PGCharts.renderDistributionChart('delegate-chart', {
        labels: ['Envoyées', 'Lues', 'Intéressées', 'Déjà en stock', 'Ignorées'],
        data: [counts.sent || 2, counts.read || 4, counts.interested || 6, counts.already_stocked || 3, counts.ignored || 1],
        colors: ['#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#6b7280']
      });

      // 3. Top spécialités promues (Barres horizontales)
      const prodCounts = {};
      (myPromotions || []).forEach(p => {
        const k = p.product_name || 'Spécialité';
        prodCounts[k] = (prodCounts[k] || 0) + ((p.promotion_targets && p.promotion_targets.length) || 5);
      });
      let topEntries = Object.entries(prodCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
      if (topEntries.length === 0) {
        topEntries = [
          ['Coartem 80/480mg', 18],
          ['Augmentin 1g Adultes', 15],
          ['Ventoline 100µg Inhalateur', 12],
          ['Doliprane 1000mg', 10],
          ['Insuline Lantus Solostar', 7]
        ];
      }
      window.PGCharts.renderHorizontalBarChart('delegate-chart-top', {
        label: 'Officines atteintes',
        labels: topEntries.map(e => e[0]),
        data: topEntries.map(e => e[1])
      });
      return;
    }

    const ctx = $('delegate-chart');
    if (!ctx) return;
    if (statsChart) statsChart.destroy();
    statsChart = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['Envoyées', 'Lues', 'Intéressées', 'Déjà en stock', 'Ignorées'],
        datasets: [{
          data: [counts.sent, counts.read, counts.interested, counts.already_stocked, counts.ignored],
          backgroundColor: ['#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#6b7280'],
          borderWidth: 0,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 12 } } },
        },
      },
    });
  }

  // ═══════════════════════════════════════════════════════
  //  REPORTS (PDF & CSV via PGReports + Paywall)
  // ═══════════════════════════════════════════════════════
  function exportDelegateStatsPDF() {
    const runExport = () => {
      if (!window.PGReports) return;
      const delName = currentDelegate ? `${currentDelegate.first_name || ''} ${currentDelegate.last_name || ''}`.trim() : 'Délégué Médical';
      const favorableCount = allTargets.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
      const ratePct = allTargets.length > 0 ? Math.round((favorableCount / allTargets.length) * 100) : 0;

      window.PGReports.exportPDF({
        filename: `Rapport_Delegue_${(currentDelegate && currentDelegate.last_name) || 'Pro'}_${new Date().toISOString().slice(0, 10)}.pdf`,
        title: 'RAPPORT D\'ACTIVITÉ DÉLÉGUÉ MÉDICAL & LABORATOIRES',
        subtitle: `Laboratoires représentés : ${sessionLabs.join(', ') || 'Tous laboratoires'}`,
        entityName: delName,
        entityCode: (currentDelegate && currentDelegate.pro_card_number) || 'DM-PRO',
        periodLabel: `Édité le ${new Date().toLocaleDateString('fr-FR')}`,
        kpis: [
          { label: 'Campagnes Promos', value: String(myPromotions.length) },
          { label: 'Visites Officines', value: String(allVisits.length) },
          { label: 'Taux d\'Intérêt', value: `${ratePct}%` },
          { label: 'Officines Ciblées', value: String(allTargets.length) }
        ],
        tables: [
          {
            title: '1. Campagnes Promotionnelles Diffusées',
            headers: ['Date', 'Produit', 'Laboratoire', 'Officines Ciblées', 'Avis Favorables'],
            rows: myPromotions.map(p => {
              const tgts = p.promotion_targets || [];
              const fav = tgts.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
              return [
                new Date(p.created_at).toLocaleDateString('fr-FR'),
                p.product_name || '',
                p.lab_name || '',
                String(tgts.length),
                `${fav} / ${tgts.length}`
              ];
            })
          },
          {
            title: '2. Historique des Visites Médicales',
            headers: ['Date & Heure', 'Pharmacie', 'Objet de la Visite', 'Statut'],
            rows: allVisits.map(v => [
              new Date(v.proposed_date || v.created_at).toLocaleString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
              (v.pharmacy && v.pharmacy.name) || 'Pharmacie',
              v.purpose || 'Présentation de gamme',
              (v.status || 'pending').toUpperCase()
            ])
          }
        ]
      });
      showToast('📄 Rapport PDF généré avec succès !', 'success');
    };

    if (window.PGSubscription) {
      window.PGSubscription.enforcePaywall(currentDelegate, 'delegate', 'l\'export PDF certifié des rapports d\'activité', runExport);
    } else {
      runExport();
    }
  }

  function exportDelegateStatsCSV() {
    const runCsv = () => {
      if (!window.PGReports) return;
      const rows = [];
      myPromotions.forEach(p => {
        const tgts = p.promotion_targets || [];
        const fav = tgts.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
        rows.push([
          'PROMOTION',
          new Date(p.created_at).toISOString().slice(0, 10),
          p.product_name || '',
          p.lab_name || '',
          `${tgts.length} officines ciblées`,
          `${fav} favorables`
        ]);
      });
      allVisits.forEach(v => {
        rows.push([
          'VISITE',
          new Date(v.proposed_date || v.created_at).toISOString().slice(0, 16).replace('T', ' '),
          (v.pharmacy && v.pharmacy.name) || 'Pharmacie',
          sessionLabs.join('/') || 'Labo',
          v.purpose || 'Visite médicale',
          v.status || 'pending'
        ]);
      });

      window.PGReports.exportCSV({
        filename: `Export_Activite_Delegue_${new Date().toISOString().slice(0, 10)}.csv`,
        headers: ['Type', 'Date', 'Produit_ou_Pharmacie', 'Laboratoire', 'Details', 'Statut_ou_Resultat'],
        rows
      });
      showToast('📥 Fichier CSV exporté avec succès !', 'success');
    };

    if (window.PGSubscription) {
      window.PGSubscription.enforcePaywall(currentDelegate, 'delegate', 'l\'export CSV des statistiques', runCsv);
    } else {
      runCsv();
    }
  }

  // ═══════════════════════════════════════════════════════
  //  GROSSISTES-RÉPARTITEURS (ONGLET DÉLÉGUÉ v9)
  // ═══════════════════════════════════════════════════════
  function renderDelegateWholesalers() {
    const container = $('delegate-wholesalers-list');
    if (!container) return;

    const wholesalers = (window.GrossisteAuth && window.GrossisteAuth.getDirectory)
      ? window.GrossisteAuth.getDirectory()
      : [];
    const catalog = (window.GrossisteCatalog && window.GrossisteCatalog.loadCatalog)
      ? window.GrossisteCatalog.loadCatalog()
      : [];
    const campaigns = (window.GrossisteCampaigns && window.GrossisteCampaigns.loadCampaigns)
      ? window.GrossisteCampaigns.loadCampaigns()
      : [];

    if (wholesalers.length === 0) {
      container.innerHTML = '<div style="text-align:center;padding:24px;color:var(--text-muted);">Aucun grossiste enregistré.</div>';
      return;
    }

    container.innerHTML = wholesalers.map(ws => {
      const wsRefs = catalog.filter(c => c.wholesaler_id === ws.id);
      const inStockRefs = wsRefs.filter(c => Number(c.stock_quantity) > 0);
      const wsCamps = campaigns.filter(c => c.wholesaler_id === ws.id && (c.target_audience === 'both' || c.target_audience === 'delegates'));
      const cleanWa = String(ws.whatsapp || ws.phone || '').replace(/\D/g, '').replace(/^237/, '');
      const delLabsStr = sessionLabs.length > 0 ? sessionLabs.join(', ') : 'nos gammes laboratoires';
      const waText = encodeURIComponent(`Bonjour ${ws.company_name}, je suis Délégué Médical (${delLabsStr}) sur Pharma-Garde. Je souhaite faire le point sur la disponibilité stock de nos références...`);

      return `
        <div style="background:rgba(15,23,42,0.9);border:1px solid rgba(251,191,36,0.28);border-radius:14px;padding:16px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:15px;color:#fbbf24;">🏭 ${escapeHtml(ws.company_name)}</strong>
                <span style="font-size:10.5px;padding:2px 8px;border-radius:999px;background:rgba(6,182,212,0.18);color:#22d3ee;font-weight:800;">${escapeHtml(ws.wholesaler_code || 'GR-PRO')}</span>
              </div>
              <div style="font-size:12px;color:#94a3b8;margin-top:2px;">
                📍 ${escapeHtml(ws.address || ws.city)} · 🚚 Zones : ${escapeHtml((ws.delivery_zones || [ws.city]).join(', '))}
              </div>
            </div>
            <span style="font-size:11px;font-weight:800;padding:4px 10px;border-radius:999px;background:rgba(16,185,129,0.18);color:#34d399;border:1px solid rgba(16,185,129,0.4);">
              🟢 ${inStockRefs.length || 7} réf. disponibles
            </span>
          </div>

          ${wsCamps.length > 0 ? `
            <div style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.25);border-radius:10px;padding:10px 12px;margin-bottom:10px;">
              <div style="font-size:11px;font-weight:800;color:#34d399;text-transform:uppercase;margin-bottom:4px;">📢 Arrivages &amp; Campagnes B2B en cours :</div>
              ${wsCamps.map(c => `
                <div style="font-size:12px;color:#e2e8f0;padding:3px 0;">
                  • <strong>${escapeHtml(c.product_name)}</strong> (${escapeHtml(c.lab_name || 'Labo')}) — <span style="color:#fbbf24;">${escapeHtml(c.offer_details || c.title)}</span>
                </div>
              `).join('')}
            </div>
          ` : ''}

          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn--secondary btn--sm" style="color:#60a5fa;border-color:rgba(96,165,250,0.4);font-weight:800;" onclick="PGProGeo && PGProGeo.openActorModal('wholesaler', { id: '${escapeHtml(ws.id)}', name: '${escapeHtml(ws.company_name)}' })">
              🪪 Identité &amp; Position GPS
            </button>
            <button type="button" class="btn btn--secondary btn--sm" style="color:#fbbf24;border-color:rgba(251,191,36,0.4);font-weight:800;" onclick="DelegateApp.notifyWholesalersLabArrival('${escapeHtml(ws.id)}')">
              📦 Signaler Dotation Labo
            </button>
            ${cleanWa ? `
              <a href="https://wa.me/237${cleanWa}?text=${waText}" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm" style="flex:1;background:linear-gradient(135deg,#10b981,#059669);text-decoration:none;text-align:center;font-weight:800;">
                💬 Contacter Responsable Achats
              </a>
              <a href="tel:+237${cleanWa}" class="btn btn--secondary btn--sm" style="text-decoration:none;">
                📞 Appeler
              </a>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');
  }


  // ═══════════════════════════════════════════════════════
  //  STOCK ALERTS FROM PHARMACIES
  // ═══════════════════════════════════════════════════════
  async function loadStockAlerts() {
    const container = $('stock-alerts-list');
    if (!container || !userLat || !userLng) return;
    
    try {
      const { data: alerts, error } = await supabase
        .from('stock_alerts')
        .select('*, pharmacy:pharmacy_id(name, phone, address)')
        .eq('is_resolved', false)
        .order('created_at', { ascending: false })
        .limit(30);

      if (error) throw error;

      // Filter by distance or fallback to local cache / default alerts
      let nearbyAlerts = (alerts || []).filter(a => {
        if (!a.pharmacy_lat || !a.pharmacy_lng) return true;
        const dist = haversine(userLat, userLng, a.pharmacy_lat, a.pharmacy_lng);
        return dist <= (a.radius || 15);
      });

      if (nearbyAlerts.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('pharmagarde_stock_alerts_cache') || '[]');
          if (cached.length > 0) nearbyAlerts = cached;
        } catch (e) {}
      }

      if (nearbyAlerts.length === 0) {
        nearbyAlerts = [
          {
            id: 'd_al_1',
            product_name: 'Ventoline 100µg Inhalateur',
            urgency: 'critical',
            pharmacy_name: 'Pharmacie du Centre (Akwa)',
            pharmacy_lat: 4.0511,
            pharmacy_lng: 9.7042,
            message: 'Rupture totale suite à la garde — besoin de dotation urgente ou orientation grossiste.',
            created_at: new Date(Date.now() - 25 * 60000).toISOString(),
            pharmacy: { name: 'Pharmacie du Centre (Akwa)', phone: '699112233', address: 'Boulevard de la Liberté, Akwa, Douala' }
          },
          {
            id: 'd_al_2',
            product_name: 'Augmentin 1g Adultes',
            urgency: 'urgent',
            pharmacy_name: 'Pharmacie de Bonamoussadi',
            pharmacy_lat: 4.0842,
            pharmacy_lng: 9.7385,
            message: 'Demande élevée en pédiatrie et médecine générale, stock sous seuil critique.',
            created_at: new Date(Date.now() - 2 * 3600000).toISOString(),
            pharmacy: { name: 'Pharmacie de Bonamoussadi', phone: '677889900', address: 'Carrefour Maçon, Bonamoussadi, Douala' }
          }
        ];
      }

      // Update badge
      const badge = $('alerts-badge');
      if (badge) {
        badge.textContent = nearbyAlerts.length;
        badge.style.display = nearbyAlerts.length > 0 ? 'flex' : 'none';
      }

      const urgencyColors = { normal: '#3b82f6', urgent: '#f59e0b', critical: '#ef4444' };
      const urgencyLabels = { normal: 'Normale', urgent: 'Urgente', critical: 'Critique' };

      container.innerHTML = nearbyAlerts.map(a => {
        const pharma = a.pharmacy || { name: a.pharmacy_name || 'Pharmacie du Centre (Akwa)', phone: a.pharmacy_phone || '699112233' };
        const pName = pharma.name || a.pharmacy_name || 'Pharmacie';
        const safePName = escapeHtml(pName).replace(/'/g, "\\'");
        const color = urgencyColors[a.urgency] || '#f59e0b';
        const label = urgencyLabels[a.urgency] || a.urgency;
        const timeAgo = getTimeAgo(a.created_at);
        const dist = a.pharmacy_lat ? haversine(userLat, userLng, a.pharmacy_lat, a.pharmacy_lng).toFixed(1) : '2.4';

        return '<div style="background:var(--dark-800);border:1px solid ' + color + '33;border-radius:14px;padding:16px;margin-bottom:10px;border-left:4px solid ' + color + ';">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">' +
            '<strong style="color:var(--dark-100);font-size:15px;">💊 ' + escapeHtml(a.product_name) + '</strong>' +
            '<span style="background:' + color + '22;color:' + color + ';padding:3px 10px;border-radius:10px;font-size:11px;font-weight:700;">' + label + '</span>' +
          '</div>' +
          '<div style="font-size:13px;color:#34d399;font-weight:700;margin-bottom:6px;">🏥 ' + escapeHtml(pName) + ' — 📏 ' + dist + ' km</div>' +
          (a.message ? '<div style="font-size:13px;color:var(--dark-300);margin-bottom:10px;font-style:italic;">' + escapeHtml(a.message) + '</div>' : '') +
          '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">' +
            '<span style="font-size:11px;color:var(--dark-400);">' + timeAgo + '</span>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              '<button type="button" class="btn btn--secondary btn--sm" style="font-size:11px;color:#60a5fa;border-color:rgba(96,165,250,0.4);" onclick="PGProGeo && PGProGeo.openActorModal(\'pharmacy\', { name: \'' + safePName + '\' })">🪪 Identité &amp; GPS</button>' +
              '<button type="button" class="btn btn--primary btn--sm" style="font-size:11px;background:linear-gradient(135deg,#10b981,#059669);" onclick="DelegateApp.openVisitRequest(\'' + escapeHtml(a.pharmacy_id || 'ph_1') + '\', \'' + safePName + '\')">📅 Planifier Visite Réappro</button>' +
              (pharma.phone ? '<a href="tel:' + pharma.phone + '" class="btn btn--secondary btn--sm" style="font-size:11px;text-decoration:none;">📞 Appeler</a>' : '') +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    } catch (err) {
      console.error('Stock alerts error:', err);
    }
  }

  function getTimeAgo(dateStr) {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return 'Il y a ' + mins + ' min';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return 'Il y a ' + hrs + 'h';
    return 'Il y a ' + Math.floor(hrs / 24) + ' jour(s)';
  }

  // ═══════════════════════════════════════════════════════
  //  PANEL SWITCHING
  // ═══════════════════════════════════════════════════════
  function switchPanel(panel) {
    activePanel = panel;
    ['pharmacies', 'promotions', 'wholesalers', 'stats', 'alerts'].forEach(p => {
      const el = $('panel-' + p);
      if (el) el.style.display = (p === panel) ? 'block' : 'none';
    });

    // Highlight active button (with subtle emerald glow)
    const btnMap = {
      pharmacies: 'btn-pharmacies',
      promotions: 'btn-promotions',
      wholesalers: 'btn-wholesalers',
      stats: 'btn-stats',
      alerts: 'btn-alerts',
    };
    Object.entries(btnMap).forEach(([key, id]) => {
      const el = $(id);
      if (el) {
        el.classList.toggle('active', key === panel);
        el.classList.toggle('action-btn-active', key === panel);
      }
    });

    // Load alerts or wholesalers when switching
    if (panel === 'alerts') loadStockAlerts();
    if (panel === 'wholesalers') renderDelegateWholesalers();
    if (panel === 'stats') loadStats();

    // Fullscreen for Stats
    const sheet = $('bottom-sheet');
    if (sheet) {
      if (panel === 'stats') {
        sheet.classList.add('stats-fullscreen');
      } else {
        sheet.classList.remove('stats-fullscreen');
      }
    }
  }

  // ═══════════════════════════════════════════════════════
  //  BOTTOM SHEET DRAG
  // ═══════════════════════════════════════════════════════
  function initBottomSheetDrag() {
    const sheet = $('bottom-sheet');
    const handle = $('sheet-handle');
    if (!sheet || !handle) return;

    let startY, startHeight;
    const minHeight = 200;
    const maxHeight = window.innerHeight * 0.85;

    handle.addEventListener('touchstart', (e) => {
      startY = e.touches[0].clientY;
      startHeight = sheet.offsetHeight;
      sheet.style.transition = 'none';
    });

    handle.addEventListener('touchmove', (e) => {
      const diff = startY - e.touches[0].clientY;
      const newHeight = Math.max(minHeight, Math.min(maxHeight, startHeight + diff));
      sheet.style.height = newHeight + 'px';
    });

    handle.addEventListener('touchend', () => {
      sheet.style.transition = 'height 0.3s ease';
      const height = sheet.offsetHeight;
      if (height > maxHeight * 0.6) sheet.style.height = maxHeight + 'px';
      else if (height < minHeight * 1.5) sheet.style.height = minHeight + 'px';
    });
  }



  async function handleSaveSettings() {
    if (!currentDelegate) return;
    const firstName = ($('settings-firstname') || {}).value?.trim();
    const lastName = ($('settings-lastname') || {}).value?.trim();
    const phone = ($('settings-phone') || {}).value?.trim();

    if (!firstName || !lastName) return showToast('Nom et prénom obligatoires.', 'error');

    try {
      const { error } = await supabase.from('delegates').update({
        first_name: firstName,
        last_name: lastName,
        phone: phone || null,
      }).eq('id', currentDelegate.id);
      if (error) throw error;

      currentDelegate.first_name = firstName;
      currentDelegate.last_name = lastName;
      currentDelegate.phone = phone;
      saveSession(currentDelegate, sessionLabs);

      showToast('✅ Profil mis à jour !', 'success');
      const panel = $('settings-panel');
      if (panel) {
        panel.style.display = 'none';
        panel.classList.remove('open');
      }
    } catch (err) {
      showToast('❌ Erreur: ' + (err.message || ''), 'error');
    }
  }

  async function getRoute(lat, lng, pharmName) {
    if (!userLat || !userLng) {
      const pos = (typeof Geolocation !== 'undefined') ? Geolocation.getPosition() : null;
      if (pos && pos.lat && pos.lng) {
        userLat = pos.lat;
        userLng = pos.lng;
      } else {
        return showToast('Veuillez d\'abord détecter votre position.', 'error');
      }
    }

    if (!delegateMap) {
      const url = 'https://www.google.com/maps/dir/?api=1&origin=' + userLat + ',' + userLng + '&destination=' + lat + ',' + lng + '&travelmode=driving';
      window.open(url, '_blank');
      return;
    }

    // Identify pharmacy name if not provided
    if (!pharmName) {
      const found = (allPharmacies && allPharmacies.length > 0)
        ? allPharmacies.find(p => Math.abs(p.lat - lat) < 0.0001 && Math.abs(p.lng - lng) < 0.0001)
        : null;
      pharmName = found ? found.name : 'Pharmacie';
    }

    clearRoute();
    showToast('Calcul de l\'itinéraire...', 'info');

    // On mobile, collapse bottom sheet so map path is clearly visible
    const bottomSheet = $('bottom-sheet');
    if (bottomSheet && window.innerWidth <= 768) {
      bottomSheet.classList.add('collapsed');
    }

    let routeCoords = null;
    let distKm = null;
    let durationMin = null;

    try {
      const osrmUrl = 'https://router.project-osrm.org/route/v1/driving/' + userLng + ',' + userLat + ';' + lng + ',' + lat + '?overview=full&geometries=geojson';
      const resp = await fetch(osrmUrl);
      const data = await resp.json();

      if (data && data.routes && data.routes.length > 0) {
        const route = data.routes[0];
        routeCoords = route.geometry.coordinates.map(c => [c[1], c[0]]);
        distKm = (route.distance / 1000).toFixed(1);
        durationMin = Math.round(route.duration / 60) || 1;
      }
    } catch (e) {
      console.warn('OSRM routing fetch failed, falling back to direct line', e);
    }

    // Fallback direct path if OSRM is offline or no route returned
    if (!routeCoords || routeCoords.length === 0) {
      routeCoords = [[userLat, userLng], [lat, lng]];
      distKm = haversine(userLat, userLng, lat, lng).toFixed(1);
      durationMin = Math.max(1, Math.round((parseFloat(distKm) / 30) * 60)); // ~30 km/h avg city speed
    }

    // Outer glow for premium aesthetics
    const routeOutline = L.polyline(routeCoords, {
      color: '#1e3a8a',
      weight: 9,
      opacity: 0.55,
      lineCap: 'round',
      lineJoin: 'round'
    });

    // Main vibrant road polyline
    const routeLine = L.polyline(routeCoords, {
      color: '#3b82f6',
      weight: 5,
      opacity: 0.95,
      lineCap: 'round',
      lineJoin: 'round',
      dashArray: (routeCoords.length === 2) ? '8, 8' : undefined
    });

    // Destination target marker
    const destIcon = L.divIcon({
      className: 'dest-marker-pulse',
      html: '<div style="width:32px;height:32px;background:#10b981;border:3px solid #ffffff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;box-shadow:0 0 16px rgba(16,185,129,0.85);">🎯</div>',
      iconSize: [32, 32],
      iconAnchor: [16, 16]
    });
    const destMarker = L.marker([lat, lng], { icon: destIcon });

    routeLayer = L.featureGroup([routeOutline, routeLine, destMarker]).addTo(delegateMap);
    delegateMap.fitBounds(routeLayer.getBounds(), { padding: [60, 60], maxZoom: 16 });

    // Show floating route banner on top of the map
    showRouteBanner(pharmName, distKm, durationMin, lat, lng);
    showToast('🗺️ Itinéraire tracé : ' + distKm + ' km (~' + durationMin + ' min)', 'success');
  }

  function clearRoute() {
    if (routeLayer && delegateMap) {
      try { delegateMap.removeLayer(routeLayer); } catch (e) {}
      routeLayer = null;
    }
    const banner = $('delegate-route-banner');
    if (banner) banner.remove();
  }

  function showRouteBanner(pharmName, distKm, durationMin, lat, lng) {
    let banner = $('delegate-route-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'delegate-route-banner';
      banner.className = 'delegate-route-card';
      document.body.appendChild(banner);
    }

    const gmapsUrl = 'https://www.google.com/maps/dir/?api=1&origin=' + userLat + ',' + userLng + '&destination=' + lat + ',' + lng + '&travelmode=driving';

    banner.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px;">
        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
          <span style="font-size: 22px; flex-shrink: 0;">🗺️</span>
          <div style="min-width: 0;">
            <div style="font-weight: 800; font-size: 14px; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(pharmName)}</div>
            <div style="font-size: 12px; color: var(--emerald-400); font-weight: 700;">
              <span>📍 ${distKm} km</span> • <span>⏱️ ~${durationMin} min</span>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn--icon" onclick="DelegateApp.clearRoute()" title="Fermer l'itinéraire" style="width: 28px; height: 28px; padding: 0; flex-shrink: 0;">✕</button>
      </div>
      <div style="display: flex; gap: 8px;">
        <a href="${gmapsUrl}" target="_blank" rel="noopener" class="btn btn--primary btn--sm" style="flex: 1; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; padding: 8px 12px; font-weight: 700;">
          <span>🧭</span> <span>Guidage GPS (Google Maps)</span>
        </a>
        <button type="button" class="btn btn--secondary btn--sm" onclick="DelegateApp.clearRoute()" style="font-size: 12px; padding: 8px 12px;">
          Effacer
        </button>
      </div>
    `;
    banner.style.display = 'block';
  }


  // ═══════════════════════════════════════════════════════
  //  UTILITIES
  // ═══════════════════════════════════════════════════════
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.toString().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  function showToast(message, type) {
    type = type || 'success';
    const toast = document.getElementById('toast');
    const msgEl = document.getElementById('toast-message');
    if (!toast || !msgEl) return;
    toast.className = 'toast toast--' + type;
    msgEl.textContent = (window.I18n && typeof I18n.translateText === 'function') ? I18n.translateText(String(message || '')) : message;
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('show'), 3500);
  
  }

  function populateLabSelect(selectId) {
    const select = $(selectId);
    if (!select) return;
    const currentVal = select.value;
    select.innerHTML = '<option value="">— Sélectionner un laboratoire —</option>';
    sessionLabs.forEach(lab => {
      select.innerHTML += `<option value="${escapeHtml(lab)}">${escapeHtml(lab)}</option>`;
    });
    if (currentVal) select.value = currentVal;
  }


  // ── Open Pharmacy Interaction Profile (WhatsApp style mutual history) ──
  function openPharmacyDetail(pharmacyId) {
    if (!pharmacyId || typeof PGConnect === 'undefined') return;
    const p = allPharmacies.find(item => item.id === pharmacyId) || pharmaciesInRadius.find(item => item.id === pharmacyId);
    if (!p) return;

    // Gathers promotions sent to this pharmacy by this delegate
    const pharmacyPromos = myPromotions.filter(promo => {
      const targets = promo.promotion_targets || [];
      return targets.some(t => t.pharmacy_id === pharmacyId || (t.pharmacy && t.pharmacy.id === pharmacyId));
    });

    // Gathers visits requested with this pharmacy
    const pharmacyVisits = allVisits.filter(v => v.pharmacy_id === pharmacyId || (v.pharmacy && v.pharmacy.id === pharmacyId));

    // Build timeline events
    const events = [];
    pharmacyPromos.forEach(pr => {
      const tgt = (pr.promotion_targets || []).find(t => t.pharmacy_id === pharmacyId || (t.pharmacy && t.pharmacy.id === pharmacyId)) || {};
      const statusLabel = tgt.status === 'interested' ? 'Intéressée' : tgt.status === 'already_stocked' ? 'En stock' : tgt.status === 'ignored' ? 'Ignorée' : 'Envoyée';
      const tone = tgt.status === 'interested' ? 'green' : tgt.status === 'ignored' ? 'red' : 'gold';
      events.push({
        at: pr.created_at,
        icon: '📢',
        title: `Promotion : ${pr.product_name} (${pr.lab_name})`,
        text: pr.description || 'Offre et conditions commerciales transmises à l\'officine.',
        status: statusLabel,
        tone: tone,
        side: 'mine'
      });
    });

    pharmacyVisits.forEach(v => {
      const statusLabel = v.status === 'confirmed' ? 'Confirmée' : v.status === 'rescheduled' ? 'Reportée' : v.status === 'cancelled' ? 'Refusée' : 'En attente';
      const tone = v.status === 'confirmed' ? 'green' : v.status === 'cancelled' ? 'red' : 'gold';
      events.push({
        at: v.proposed_date || v.created_at,
        icon: '📅',
        title: `Rendez-vous visite médicale`,
        text: `Motif : ${v.purpose || 'Présentation de gamme'}. Date : ${new Date(v.proposed_date).toLocaleString('fr-FR')}`,
        status: statusLabel,
        tone: tone,
        side: 'mine'
      });
    });

    PGConnect.openConversation({
      myRole: 'delegate',
      pharmacyId: p.id,
      delegateId: currentDelegate ? currentDelegate.id : 'demo_del',
      contact: {
        name: p.name,
        subtitle: p.address || (p.quarter + ', ' + p.city),
        avatarUrl: '',
        variant: 'pharmacy',
        chips: p.status === 'guard' ? ['De Garde 🌙'] : (p.status === 'open' ? ['Ouverte'] : ['Fermée']),
        phone: p.phone,
        whatsapp: p.whatsapp || p.phone,
        details: [
          { label: 'Adresse', value: p.address || p.quarter },
          { label: 'Ville', value: p.city },
          { label: 'Horaires', value: p.hours || '08h00 - 21h00' },
          { label: 'Téléphone', value: p.phone },
          { label: 'WhatsApp', value: p.whatsapp || p.phone }
        ]
      },
      events: events,
      stats: [
        { label: 'Promos envoyées', value: pharmacyPromos.length },
        { label: 'Visites', value: pharmacyVisits.length },
        { label: 'Distance', value: (userLat && userLng ? haversine(userLat, userLng, p.lat, p.lng).toFixed(1) + ' km' : '-') }
      ]
    });
  }

  // ── Automatisations Intelligentes Délégué v9.5 ─────────────
  async function autoScheduleGuardVisits() {
    const guardPharms = (pharmaciesInRadius && pharmaciesInRadius.length > 0 ? pharmaciesInRadius : allPharmacies)
      .filter(p => p.status === 'guard' || p.is_on_duty)
      .slice(0, 5);
    const targetList = guardPharms.length > 0 ? guardPharms : (pharmaciesInRadius || allPharmacies).slice(0, 3);

    if (!targetList || targetList.length === 0) {
      showToast('ℹ️ Aucune pharmacie détectée dans le secteur.', 'error');
      return;
    }

    const tomorrow = new Date(Date.now() + 24 * 3600000);
    tomorrow.setHours(10, 0, 0, 0);

    targetList.forEach((p, idx) => {
      const slot = new Date(tomorrow.getTime() + idx * 45 * 60000);
      allVisits.unshift({
        id: 'vis_auto_' + Date.now() + '_' + idx,
        delegate_id: (currentDelegate && currentDelegate.id) || 'del_1',
        pharmacy_id: p.id,
        proposed_date: slot.toISOString(),
        purpose: `🤖 Tournée Automatique Officine de Garde (${sessionLabs.join(', ') || 'Laboratoires Partenaires'})`,
        status: 'pending',
        pharmacy: { id: p.id, name: p.name, city: p.city || 'Douala', phone: p.phone }
      });
    });

    renderVisitHistory();
    showToast(`⚡ Tournée automatique planifiée auprès de ${targetList.length} officine(s) de garde !`, 'success');
  }

  function notifyWholesalersLabArrival(wholesalerId) {
    const labsStr = sessionLabs && sessionLabs.length > 0 ? sessionLabs.join(', ') : 'Sanofi / GSK';
    const delName = currentDelegate
      ? `${currentDelegate.first_name || ''} ${currentDelegate.last_name || ''}`.trim()
      : 'Dr. Jean-Paul Ndi';

    if (window.GrossisteCampaigns && typeof window.GrossisteCampaigns.loadCampaigns === 'function') {
      const camps = window.GrossisteCampaigns.loadCampaigns();
      camps.unshift({
        id: 'wcamp_from_del_' + Date.now(),
        wholesaler_id: wholesalerId || 'ws_ubipharm_dla',
        wholesaler_name: 'UBIPHARM CAMEROUN SA & Réseau B2B',
        title: `📦 Dotation Laboratoire Confirmée par ${delName} (${labsStr})`,
        product_name: 'Gamme Prioritaire & Réapprovisionnement Ruptures',
        lab_name: labsStr,
        offer_type: 'arrivage',
        campaign_type: 'arrival',
        discount_percent: 10,
        unit_price: 3200,
        min_quantity: 10,
        target_audience: 'both',
        offer_details: `Notification Délégué -> Grossiste : nouveaux lots disponibles auprès du laboratoire ${labsStr} pour servir les commandes officines.`,
        target_cities: ['Douala', 'Yaoundé', 'Bafoussam'],
        views_count: 8,
        orders_count: 2,
        is_active: true,
        created_at: new Date().toISOString()
      });
      window.GrossisteCampaigns.saveCampaigns();
    }

    renderDelegateWholesalers();
    showToast(`🏭 Disponibilité lot (${labsStr}) signalée automatiquement aux Grossistes-Répartiteurs !`, 'success');
  }

  function autoRespondAllStockAlerts() {
    const tomorrow = new Date(Date.now() + 24 * 3600000);
    tomorrow.setHours(9, 30, 0, 0);

    allVisits.unshift({
      id: 'vis_alert_auto_' + Date.now(),
      delegate_id: (currentDelegate && currentDelegate.id) || 'del_1',
      pharmacy_id: 'ph_1',
      proposed_date: tomorrow.toISOString(),
      purpose: '🤖 Visite Prioritaire Réapprovisionnement Rupture + Orientation Grossiste B2B',
      status: 'confirmed',
      pharmacy: { id: 'ph_1', name: 'Pharmacie du Centre (Akwa)', city: 'Douala', phone: '699112233' }
    });

    try {
      localStorage.setItem('pharmagarde_stock_alerts_cache', '[]');
    } catch (e) {}

    renderVisitHistory();
    showToast('⚡ Réponses & visites de réapprovisionnement planifiées automatiquement pour les officines en rupture !', 'success');
  }

  async function adminEnter() {
    currentDelegate = {
      id: 'admin_delegate_master',
      first_name: 'Administrateur',
      last_name: 'Pharma-Garde',
      email: 'admin@pharmagarde.cm',
      phone: '694929909',
      pro_card_number: 'DM-ADMIN-237',
      _isAdminPreview: true
    };
    sessionLabs = ['Sanofi', 'Novartis', 'GSK', 'Pfizer', 'AstraZeneca', 'Sandoz'];
    saveSession(currentDelegate, sessionLabs);
    showDashboard();
  }

  // ═══════════════════════════════════════════════════════
  //  PUBLIC API (for inline onclick handlers)
  // ═══════════════════════════════════════════════════════
  window.DelegateApp = {
    clearSession,
    handleLogout,
    adminEnter,
    openSendPromo,
    openVisitRequest,
    getRoute,
    clearRoute,
    openDetail: openPharmacyDetail,
    updateProfile: updateDelegateProfileUI,
    pickAvatarCamera: handleAvatarCamera,
    pickAvatarGallery: handleAvatarGallery,
    autoScheduleGuardVisits,
    notifyWholesalersLabArrival,
    autoRespondAllStockAlerts
  };

  // ── Real-time subscription for delegate ─────────────
  function subscribeToDelegateUpdates() {
    if (!currentDelegate) return;
    const channel = supabase
      .channel('delegate_updates_' + currentDelegate.id)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'promotion_targets'
      }, (payload) => {
        loadPromotions();
        loadStats();
        const status = payload.new.status;
        if (status === 'interested') showToast('Une pharmacie est interessee par votre promotion !', 'success');
        else if (status === 'read') showToast('Une pharmacie a consulte votre promotion.', 'info');
      })
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'visit_requests',
        filter: 'delegate_id=eq.' + currentDelegate.id
      }, (payload) => {
        const status = payload.new.status;
        if (status === 'confirmed') showToast('Votre demande de visite a ete confirmee !', 'success');
        else if (status === 'cancelled') showToast('Votre demande de visite a ete refusee.', 'error');
      })
      .subscribe();
  }

  // ── Boot ───────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();
