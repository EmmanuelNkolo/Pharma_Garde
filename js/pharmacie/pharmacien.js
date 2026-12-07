/**
 * Pharma-Garde v2.0 — Pharmacist Dashboard Controller
 * Real-time Supabase. Timers, radius filtering, confirmation modals.
 */

(function () {
  // ── State ──────────────────────────────────────────────
  let currentPharmacy = null;
  let activeRequests = [];
  let realtimeChannel = null;
  let reservationChannel = null;
  let delegateChannel = null;
  let stockAlertChannel = null;
  let pendingTimers = {};
  let sharedAudioCtx = null;
  let titleFlashTimer = null;
  let controlsInitialized = false;
  let delegatedUiBound = false;
  let settingsBound = false;
  let pendingConfirmData = null;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);
  const SESSION_KEY = 'pharmagarde_pharmacy_session';

  // ── Lazy script loader (Chart.js, html2pdf, grossiste/*, patient-dmp, admin-portal) ──
  const loadedScripts = Object.create(null);
  function loadScriptOnce(src, integrity) {
    if (loadedScripts[src]) return loadedScripts[src];
    loadedScripts[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      if (integrity) {
        s.integrity = integrity;
        s.crossOrigin = 'anonymous';
      }
      s.onload = () => resolve(true);
      s.onerror = (e) => { delete loadedScripts[src]; reject(e); };
      document.head.appendChild(s);
    });
    return loadedScripts[src];
  }
  window.PGLoadHtml2Pdf = () => (window.html2pdf
    ? Promise.resolve(true)
    : loadScriptOnce('https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js', 'sha384-Yv5O+t3uE3hunW8uyrbpPW3iw6/5/Y7HitWJBLgqfMoA36NogMmy+8wWZMpn3HWc'));
  window.PGLoadChartJs = () => (window.Chart && window.PGCharts
    ? Promise.resolve(true)
    : loadScriptOnce(
        'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js',
        'sha384-NrKB+u6Ts6AtkIhwPixiKTzgSKNblyhlk0Sohlgar9UHUBzai/sgnNNWWd291xqt'
      ).then(() => loadScriptOnce('js/shared/charts.js?v=34.0')));
  window.PGLoadReports = () => (window.PGReports
    ? Promise.resolve(true)
    : window.PGLoadHtml2Pdf().then(() => loadScriptOnce('js/shared/reports.js?v=34.0')));
  window.PGLoadWholesalerModules = () => (window.GrossisteCatalog && window.GrossisteOrders
    ? Promise.resolve(true)
    : loadScriptOnce('js/grossiste/auth.js?v=34.0')
        .then(() => loadScriptOnce('js/grossiste/catalog.js?v=34.0'))
        .then(() => loadScriptOnce('js/grossiste/orders.js?v=34.0'))
        .then(() => loadScriptOnce('js/grossiste/campaigns.js?v=34.0')));
  window.PGLoadPatientDmp = () => (window.PGPatientDMP
    ? Promise.resolve(true)
    : loadScriptOnce('js/shared/patient-dmp.js?v=34.0'));

  function loadAdminPortalOnDemand() {
    if (window.PGAdmin) return Promise.resolve(true);
    if (!document.querySelector('link[href*="admin-portal.css"]')) {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'css/admin-portal.css?v=34.0';
      document.head.appendChild(l);
    }
    return loadScriptOnce('js/shared/admin-portal.js?v=34.0');
  }
  // v33.0 : Point d'entrée Admin isolé sur admin.html (chargé ici uniquement si session déjà ouverte)
  try {
    if (sessionStorage.getItem('pharmagarde_super_admin_session')) {
      loadAdminPortalOnDemand().catch(() => {});
    }
  } catch (e) {}

  const PUBLIC_PHARMACY_COLS = 'id, name, address, city, quarter, phone, whatsapp, lat, lng, status, hours, services, is_open, is_on_duty, rating, landmark, verification_status, created_at';

  // v33.0 (Point 1) : Lit le profil complet du titulaire UNIQUEMENT via la RPC propriétaire `pharmacy_get_my_profile()`
  async function fetchOwnPharmacyProfile(uid) {
    if (!window.supabase) return null;
    try {
      const { data, error } = await supabase.rpc('pharmacy_get_my_profile');
      if (!error && data && data.id) return data;
    } catch (e) {}
    if (!uid) return null;
    try {
      const { data: pub } = await supabase.from('pharmacies')
        .select(PUBLIC_PHARMACY_COLS)
        .eq('id', uid)
        .maybeSingle();
      return pub || null;
    } catch (e) {
      return null;
    }
  }

  // ── Init (vérification JWT Supabase obligatoire) ────────
  async function init() {
    try { bindAuthUI(); } catch (e) { console.error('Auth UI binding error:', e); }
    try { bindEvents(); } catch (e) { console.error('Event binding error:', e); }
    try { bindDelegatedPharmacyUI(); } catch (e) { console.error('Delegated UI error:', e); }

    // Password-recovery link coming back from email
    if (/[?&]reset=true/.test(window.location.search) || /type=recovery/.test(window.location.hash)) {
      handleRecoveryReturn();
      return;
    }

    // Always clear permanent localStorage to ensure nobody enters someone else's account
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}

    const saved = loadSession();
    if (saved && typeof supabase !== 'undefined' && supabase && supabase.auth) {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session || !session.user || session.user.id !== saved.id) {
          clearSession();
          showAuthView('login');
          return;
        }
        const freshProfile = await fetchOwnPharmacyProfile(session.user.id);
        if (!freshProfile) {
          clearSession();
          showAuthView('login');
          return;
        }
        currentPharmacy = freshProfile;
        saveSession(freshProfile);
        showDashboard();
        return;
      } catch (e) {
        console.error('Session verification error:', e);
        clearSession();
      }
    }
    showAuthView('login');
  }

  // ── Session (sessionStorage active tab only) ─────────────
  function saveSession(pharmacy) {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        id: pharmacy.id, name: pharmacy.name, phone: pharmacy.phone,
        address: pharmacy.address, lat: pharmacy.lat, lng: pharmacy.lng,
        whatsapp: pharmacy.whatsapp, city: pharmacy.city, quarter: pharmacy.quarter,
        hours: pharmacy.hours, status: pharmacy.status, email: pharmacy.email,
      }));
      // Never store persistent credentials in localStorage
      localStorage.removeItem(SESSION_KEY);
    } catch (e) { }
  }

  function loadSession() {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      return saved ? JSON.parse(saved) : null;
    } catch (e) { return null; }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(SESSION_KEY);
    } catch (e) { }
  }

  // ═══════════════════════════════════════════════════════
  //  AUTH UI (views, password helpers, GPS capture)
  // ═══════════════════════════════════════════════════════
  const PENDING_KEY = 'pharmagarde_pending_pharmacy';
  let gpsWatchId = null;
  let gpsTimer = null;
  let gpsBest = null;
  let gpsAutoTried = false;
  let gpsFallbackAccepted = false;

  function showAuthView(view) {
    const targetView = ['login', 'register', 'reset'].includes(view) ? view : 'login';
    ['login', 'register', 'reset'].forEach(v => {
      const el = document.getElementById(v + '-form');
      if (el) {
        el.classList.toggle('hidden', v !== targetView);
        el.style.display = (v === targetView) ? '' : 'none';
      }
    });
    $$('[data-pa-tab]').forEach(tabBtn => {
      tabBtn.classList.toggle('active', tabBtn.getAttribute('data-pa-tab') === targetView);
    });
    const screen = document.getElementById('login-screen');
    if (screen) screen.scrollTop = 0;
    window.scrollTo(0, 0);

    if (targetView === 'register' && !gpsAutoTried) {
      gpsAutoTried = true;
      // Automatic capture as soon as the registration form opens
      setTimeout(startGpsCapture, 350);
    }
  }

  function bindAuthUI() {
    // View switches (login ⇄ register ⇄ reset)
    $$('[data-pa-view]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        showAuthView(btn.getAttribute('data-pa-view'));
      });
    });

    // Show / hide password
    $$('[data-toggle-pwd]').forEach(btn => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.getAttribute('data-toggle-pwd'));
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁';
      });
    });

    // Enter key submits
    const onEnter = (ids, fn) => ids.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fn(); } });
    });
    onEnter(['login-email', 'login-password'], handleLogin);
    onEnter(['reset-email'], handlePasswordReset);

    // City "Autre"
    const regCity = $('#reg-city');
    if (regCity) {
      regCity.addEventListener('change', () => {
        const otherGroup = $('#reg-other-city-group');
        if (otherGroup) otherGroup.style.display = regCity.value === 'Autre' ? 'block' : 'none';
        clearFieldError(regCity);
      });
    }

    // Phone formatting
    ['reg-phone', 'reg-whatsapp'].forEach(id => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', () => {
        el.value = formatCmPhone(el.value);
        clearFieldError(el);
        if (id === 'reg-phone' && $('#reg-same-whatsapp') && $('#reg-same-whatsapp').checked) {
          $('#reg-whatsapp').value = el.value;
        }
      });
    });
    const same = $('#reg-same-whatsapp');
    if (same) same.addEventListener('change', () => {
      const wa = $('#reg-whatsapp');
      if (!wa) return;
      wa.value = same.checked ? ($('#reg-phone').value || '') : '';
      wa.readOnly = same.checked;
    });

    // Clear errors on input
    ['reg-name', 'reg-manager', 'reg-license', 'reg-quarter', 'reg-other-city', 'reg-email'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', () => clearFieldError(el));
    });

    // Password strength / match
    const pwd = $('#reg-password');
    const pwd2 = $('#reg-password-confirm');
    if (pwd) pwd.addEventListener('input', () => { updatePasswordStrength(); updatePasswordMatch(); });
    if (pwd2) pwd2.addEventListener('input', updatePasswordMatch);
  }

  // ── Validation helpers ──
  function normalizeCmPhone(v) {
    let d = String(v || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d;
  }
  function isValidCmPhone(v) { return /^[26]\d{8}$/.test(normalizeCmPhone(v)); }
  function formatCmPhone(v) {
    const d = normalizeCmPhone(v).slice(0, 9);
    return d.replace(/^(\d{3})(\d{0,2})(\d{0,2})(\d{0,2}).*$/, (m, a, b, c, e) => [a, b, c, e].filter(Boolean).join(' ')) || d;
  }
  function isValidEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v || '').trim()); }

  function passwordChecks(p) {
    return { len: p.length >= 8, upper: /[A-Z]/.test(p), digit: /[0-9]/.test(p), lower: /[a-z]/.test(p) };
  }

  function updatePasswordStrength() {
    const p = ($('#reg-password') || {}).value || '';
    const c = passwordChecks(p);
    $$('#pwd-rules li').forEach(li => li.classList.toggle('ok', !!c[li.dataset.rule]));
    let score = Object.values(c).filter(Boolean).length + (p.length >= 12 ? 1 : 0) + (/[^A-Za-z0-9]/.test(p) ? 1 : 0);
    const bar = $('#pwd-strength-bar');
    if (!bar) return;
    const pct = Math.min(100, Math.round((score / 6) * 100));
    bar.style.width = (p ? pct : 0) + '%';
    bar.style.background = score <= 2 ? '#f87171' : score <= 4 ? '#fbbf24' : '#10b981';
  }

  function updatePasswordMatch() {
    const p = ($('#reg-password') || {}).value || '';
    const p2 = ($('#reg-password-confirm') || {}).value || '';
    const el = $('#pwd-match');
    if (!el) return;
    if (!p2) { el.textContent = ''; el.className = 'pa-match'; return; }
    const ok = p === p2;
    el.textContent = ok ? '✓ Les mots de passe correspondent' : '✗ Les mots de passe ne correspondent pas';
    el.className = 'pa-match ' + (ok ? 'ok' : 'ko');
  }

  function setFieldError(el) {
    if (!el) return;
    el.classList.add('pa-input-error');
    const field = el.closest('.pa-field');
    if (field) field.classList.add('has-error');
  }
  function clearFieldError(el) {
    if (!el) return;
    el.classList.remove('pa-input-error');
    const field = el.closest('.pa-field');
    if (field) field.classList.remove('has-error');
  }

  function setBtnLoading(btn, loading, label) {
    if (!btn) return;
    if (loading) {
      btn.dataset.label = btn.dataset.label || btn.innerHTML;
      btn.innerHTML = '<span class="pa-spinner"></span>' + (label || 'Patientez...');
      btn.disabled = true;
    } else {
      btn.innerHTML = btn.dataset.label || label || btn.innerHTML;
      btn.disabled = false;
    }
  }

  // ═══════════════════════════════════════════════════════
  //  GPS CAPTURE (automatic, best-accuracy)
  // ═══════════════════════════════════════════════════════
  function setGpsUI(state, title, detail) {
    const card = $('#gps-card');
    if (!card) return;
    card.classList.remove('is-loading', 'is-ok', 'is-warn', 'is-error');
    if (state) card.classList.add('is-' + state);
    if ($('#gps-status-text')) $('#gps-status-text').textContent = title;
    if ($('#gps-detail-text')) $('#gps-detail-text').innerHTML = detail;
  }

  function renderGpsActions(mode) {
    const box = $('#gps-card .pa-gps__actions');
    if (!box) return;
    if (mode === 'loading') {
      box.innerHTML = '<button type="button" class="btn btn--secondary btn--sm" id="btn-gps-stop">⏹ Valider cette position</button>';
      $('#btn-gps-stop').addEventListener('click', () => finishGpsCapture(true));
    } else if (mode === 'done') {
      box.innerHTML = '<button type="button" class="btn btn--secondary btn--sm" id="btn-detect-gps">🔄 Recapturer</button>';
      $('#btn-detect-gps').addEventListener('click', startGpsCapture);
    } else if (mode === 'error') {
      box.innerHTML = '<button type="button" class="btn btn--primary btn--sm" id="btn-detect-gps">📡 Réessayer</button>' +
        '<button type="button" class="btn btn--ghost btn--sm" id="btn-gps-fallback" style="color: var(--amber-400);">Continuer sans GPS</button>';
      $('#btn-detect-gps').addEventListener('click', startGpsCapture);
      $('#btn-gps-fallback').addEventListener('click', () => {
        gpsFallbackAccepted = true;
        setGpsUI('warn', 'Position approximative', 'La position sera estimée à partir de la ville et du quartier. Vous pourrez la corriger plus tard depuis les paramètres, <strong>depuis la pharmacie</strong>.');
        renderGpsActions('done');
      });
    } else {
      box.innerHTML = '<button type="button" class="btn btn--primary btn--sm" id="btn-detect-gps">📡 Capturer la position</button>';
      $('#btn-detect-gps').addEventListener('click', startGpsCapture);
    }
  }

  function startGpsCapture() {
    if (!navigator.geolocation) {
      setGpsUI('error', 'GPS non disponible', 'Votre navigateur ne permet pas la géolocalisation.');
      renderGpsActions('error');
      return;
    }
    if (!window.isSecureContext && location.hostname !== 'localhost') {
      setGpsUI('error', 'Connexion non sécurisée', 'La géolocalisation nécessite une connexion HTTPS.');
      renderGpsActions('error');
      return;
    }
    stopGpsWatch();
    gpsBest = null;
    gpsFallbackAccepted = false;
    setGpsUI('loading', 'Recherche du signal GPS…', 'Autorisez l\'accès à la position. Restez à l\'intérieur de la pharmacie, près d\'une porte ou d\'une fenêtre.');
    renderGpsActions('loading');

    gpsWatchId = navigator.geolocation.watchPosition(onGpsPosition, onGpsError, {
      enableHighAccuracy: true, maximumAge: 0, timeout: 20000,
    });
    // Stop after 20 s with the best reading we got
    gpsTimer = setTimeout(() => finishGpsCapture(false), 20000);
  }

  function onGpsPosition(p) {
    const reading = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy || 9999) };
    if (!gpsBest || reading.accuracy < gpsBest.accuracy) gpsBest = reading;
    setGpsUI('loading', `Affinage de la précision… ±${gpsBest.accuracy} m`,
      `${gpsBest.lat.toFixed(6)}, ${gpsBest.lng.toFixed(6)} — patientez quelques secondes pour une meilleure précision.`);
    if (gpsBest.accuracy <= 20) finishGpsCapture(false);
  }

  function onGpsError(err) {
    if (gpsBest) return; // keep best reading if we already have one
    stopGpsWatch();
    const msgs = {
      1: 'Accès refusé. Autorisez la localisation pour ce site dans les paramètres du navigateur, puis réessayez.',
      2: 'Signal GPS indisponible. Activez la localisation (GPS) de votre téléphone.',
      3: 'Délai dépassé. Rapprochez-vous d\'une fenêtre et réessayez.',
    };
    setGpsUI('error', 'Position non capturée', msgs[err && err.code] || 'Erreur de géolocalisation.');
    renderGpsActions('error');
  }

  function stopGpsWatch() {
    if (gpsWatchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(gpsWatchId);
    gpsWatchId = null;
    if (gpsTimer) clearTimeout(gpsTimer);
    gpsTimer = null;
  }

  function finishGpsCapture(manual) {
    stopGpsWatch();
    if (!gpsBest) {
      if (manual) { setGpsUI('error', 'Aucune position reçue', 'Le signal GPS n\'a pas encore été reçu. Réessayez.'); renderGpsActions('error'); }
      else onGpsError({ code: 3 });
      return;
    }
    const { lat, lng, accuracy } = gpsBest;
    $('#reg-lat').value = lat;
    $('#reg-lng').value = lng;
    $('#reg-accuracy').value = accuracy;

    const good = accuracy <= 50;
    setGpsUI(good ? 'ok' : 'warn',
      good ? `✅ Position exacte capturée (±${accuracy} m)` : `⚠️ Position capturée — précision faible (±${accuracy} m)`,
      `${lat.toFixed(6)}, ${lng.toFixed(6)}` + (good ? '' : '<br>Pour plus de précision, activez le GPS et recapturez depuis la pharmacie.'));
    renderGpsActions('done');
    renderGpsMap(lat, lng);
    reverseGeocode(lat, lng);
  }

  function renderGpsMap(lat, lng) {
    const map = $('#gps-map');
    if (!map) return;
    const d = 0.0025;
    const bbox = [lng - d, lat - d, lng + d, lat + d].join('%2C');
    map.innerHTML = `<iframe loading="lazy" title="Position de la pharmacie" src="https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${lat}%2C${lng}"></iframe>`;
  }

  async function reverseGeocode(lat, lng) {
    try {
      // Utilise PG.reverse (zoom=18 + filtrage arrondissements génériques + fallback 58 départements)
      let city = '';
      let quarter = '';
      let road = '';
      if (window.PG && typeof PG.reverse === 'function') {
        const info = await PG.reverse(lat, lng);
        if (info) {
          city = info.city || '';
          quarter = info.quarter || '';
          road = info.road || '';
        }
      } else {
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&accept-language=fr`);
        if (res.ok) {
          const data = await res.json();
          const a = data.address || {};
          city = a.city || a.town || a.village || a.municipality || a.county || '';
          quarter = a.neighbourhood || a.quarter || a.suburb || a.hamlet || '';
          road = a.road || '';
        }
      }
      const citySel = $('#reg-city');
      if (citySel && !citySel.value && city) {
        const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const match = Array.from(citySel.options).find(o => o.value && norm(city).includes(norm(o.value)));
        if (match) citySel.value = match.value;
        else { citySel.value = 'Autre'; $('#reg-other-city-group').style.display = 'block'; $('#reg-other-city').value = city; }
        clearFieldError(citySel);
      }
      const q = $('#reg-quarter');
      if (q && !q.value && quarter) { q.value = quarter; clearFieldError(q); }
      const lm = $('#reg-landmark');
      if (lm && !lm.value && road) lm.placeholder = 'Ex : ' + road;
    } catch (e) { /* silent: optional enhancement */ }
  }

  async function handleDetectGPS() { startGpsCapture(); }

  // ── LOGIN ──────────────────────────────────────────────
  async function handleLogin() {
    const emailEl = $('#login-email');
    const pwdEl = $('#login-password');
    const email = ((emailEl || {}).value || '').trim().toLowerCase();
    const password = (pwdEl || {}).value || '';
    if (!email || !password) { showToast('Veuillez saisir votre email et votre mot de passe', 'error'); return; }
    if (!isValidEmail(email)) { showToast('Adresse email invalide', 'error'); return; }
    if (typeof supabase === 'undefined' || !supabase.auth) { showToast('Service indisponible. Vérifiez votre connexion internet.', 'error'); return; }

    const btn = $('#btn-login');
    setBtnLoading(btn, true, 'Connexion...');

    try {
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({ email, password });
      if (authError || !authData || !authData.user) {
        const msg = authError && /confirm/i.test(authError.message)
          ? '📧 Confirmez d\'abord votre email (lien reçu à l\'inscription).'
          : '❌ Email ou mot de passe incorrect';
        showToast(msg, 'error');
        return;
      }

      let profile = await fetchOwnPharmacyProfile(authData.user.id);

      // Profile pending (email confirmation was required at sign-up)
      if (!profile) {
        const pending = loadPendingProfile(email);
        if (pending) {
          pending.id = authData.user.id;
          profile = await insertPharmacyProfile(pending);
          clearPendingProfile();
        }
      }

      if (!profile) {
        await supabase.auth.signOut().catch(() => {});
        showToast('⚠️ Aucun profil pharmacie lié à ce compte. Veuillez vous inscrire.', 'error');
        return;
      }

      currentPharmacy = profile;
      saveSession(profile);
      showDashboard();
      showToast(`✅ Bienvenue, ${profile.name} !`, 'success');
    } catch (err) {
      console.error('Login error:', err);
      showToast('❌ Erreur de connexion : ' + (err.message || 'réessayez'), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  // ── REGISTER ───────────────────────────────────────────
  function savePendingProfile(p) { try { localStorage.setItem(PENDING_KEY, JSON.stringify(p)); } catch (e) { } }
  function loadPendingProfile(email) {
    try {
      const p = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
      return p && p.email === email ? p : null;
    } catch (e) { return null; }
  }
  function clearPendingProfile() { try { localStorage.removeItem(PENDING_KEY); } catch (e) { } }

  // Insert profile; if optional columns don't exist yet in DB, retry with base columns only
  async function insertPharmacyProfile(data) {
    const optional = ['manager_name', 'license_number', 'landmark', 'gps_accuracy'];
    let { data: row, error } = await supabase.from('pharmacies').insert([data]).select(PUBLIC_PHARMACY_COLS).single();
    if (error && /column|schema cache/i.test(error.message || '')) {
      const base = Object.assign({}, data);
      optional.forEach(k => delete base[k]);
      ({ data: row, error } = await supabase.from('pharmacies').insert([base]).select(PUBLIC_PHARMACY_COLS).single());
    }
    if (error) {
      console.error('Profile insertion error:', error);
      if (/duplicate|unique/i.test(error.message || '')) {
        throw new Error(/phone/i.test(error.message) ? 'Ce numéro de téléphone est déjà utilisé par une autre pharmacie.' : 'Cette pharmacie est déjà inscrite.');
      }
      throw new Error('Profil non créé : ' + (error.message || 'erreur inconnue'));
    }
    const fullOwn = await fetchOwnPharmacyProfile(row && row.id);
    return fullOwn || Object.assign({}, data, row);
  }

  function validateRegisterForm() {
    const get = (id) => document.getElementById(id);
    const errors = [];
    const req = (id, ok) => { const el = get(id); if (!ok) { setFieldError(el); errors.push(el); } else clearFieldError(el); };

    const city = get('reg-city').value;
    req('reg-name', get('reg-name').value.trim().length >= 3);
    req('reg-manager', get('reg-manager').value.trim().length >= 3);
    req('reg-license', get('reg-license').value.trim().length >= 3);
    req('reg-city', !!city);
    if (city === 'Autre') req('reg-other-city', get('reg-other-city').value.trim().length >= 2);
    req('reg-quarter', get('reg-quarter').value.trim().length >= 2);
    req('reg-phone', isValidCmPhone(get('reg-phone').value));
    const wa = get('reg-whatsapp').value.trim();
    req('reg-whatsapp', !wa || isValidCmPhone(wa));
    req('reg-email', isValidEmail(get('reg-email').value));

    const p = get('reg-password').value;
    const c = passwordChecks(p);
    req('reg-password', c.len && c.upper && c.digit && c.lower);
    req('reg-password-confirm', !!p && p === get('reg-password-confirm').value);

    if (errors.length) {
      errors[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => errors[0].focus({ preventScroll: true }), 300);
      if (errors[0].id === 'reg-password') showToast('Mot de passe : 8 caractères min., 1 majuscule, 1 minuscule et 1 chiffre', 'error');
      else if (errors[0].id === 'reg-password-confirm') showToast('Les mots de passe ne correspondent pas', 'error');
      else showToast('Veuillez corriger les champs signalés en rouge', 'error');
      return false;
    }

    const hasGps = !!(get('reg-lat').value && get('reg-lng').value);
    if (!hasGps && !gpsFallbackAccepted) {
      $('#gps-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast('📍 Capturez la position GPS de la pharmacie (ou choisissez « Continuer sans GPS »)', 'error');
      if (gpsWatchId === null) { setGpsUI('error', 'Position requise', 'La position exacte permet aux patients de trouver votre officine.'); renderGpsActions('error'); }
      return false;
    }

    if (!get('reg-terms').checked) {
      get('reg-terms').closest('.pa-terms').scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast('Veuillez accepter les conditions d\'utilisation', 'error');
      return false;
    }
    return true;
  }

  async function handleRegister() {
    if (!validateRegisterForm()) return;
    if (typeof supabase === 'undefined' || !supabase.auth) { showToast('Service indisponible. Vérifiez votre connexion internet.', 'error'); return; }

    const v = (id) => ((document.getElementById(id) || {}).value || '').trim();
    const citySel = v('reg-city');
    const city = citySel === 'Autre' ? v('reg-other-city') : citySel;
    const quarter = v('reg-quarter');
    const landmark = v('reg-landmark');
    const email = v('reg-email').toLowerCase();
    const password = document.getElementById('reg-password').value;
    const phone = normalizeCmPhone(v('reg-phone'));
    const whatsapp = v('reg-whatsapp') ? normalizeCmPhone(v('reg-whatsapp')) : null;

    const btn = $('#btn-register');
    setBtnLoading(btn, true, 'Inscription en cours...');

    try {
      // Coordinates: precise GPS, otherwise geocode quarter + city
      let lat = parseFloat(v('reg-lat'));
      let lng = parseFloat(v('reg-lng'));
      const accuracy = v('reg-accuracy') ? parseFloat(v('reg-accuracy')) : null;
      if (isNaN(lat) || isNaN(lng)) {
        try {
          const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(quarter + ', ' + city + ', Cameroun')}`);
          const geo = await res.json();
          if (geo && geo.length) { lat = parseFloat(geo[0].lat); lng = parseFloat(geo[0].lon); }
        } catch (e) { }
        if (isNaN(lat) || isNaN(lng)) { const c = getCityCoords(city); lat = c.lat; lng = c.lng; }
      }

      const services = [];
      if ($('#reg-service-garde').checked) services.push('garde_nuit');
      if ($('#reg-service-livraison').checked) services.push('livraison');
      if ($('#reg-service-assurance').checked) services.push('assurance');
      if ($('#reg-service-conseil').checked) services.push('conseil');

      const profileData = {
        name: v('reg-name'),
        address: [landmark, quarter, city].filter(Boolean).join(', '),
        city, quarter, phone, whatsapp, email, lat, lng,
        status: 'open', hours: `${v('reg-hour-open') || '08:00'} - ${v('reg-hour-close') || '21:00'}`,
        services, is_on_duty: false, is_open: true,
        manager_name: v('reg-manager'),
        license_number: v('reg-license').toUpperCase(),
        landmark: landmark || null,
        gps_accuracy: accuracy,
        created_at: new Date().toISOString(),
      };

      // 1) Auth account
      let userId = null;
      let hasSession = false;
      const { data: authData, error: authError } = await supabase.auth.signUp({ email, password, options: { data: { role: 'pharmacy', name: profileData.name } } });
      if (authError) {
        if (/already|registered|exists/i.test(authError.message || '')) {
          const { data: s, error: sErr } = await supabase.auth.signInWithPassword({ email, password });
          if (sErr) throw new Error('Cet email est déjà utilisé. Connectez-vous ou réinitialisez votre mot de passe.');
          userId = s.user.id; hasSession = true;
        } else { throw authError; }
      } else {
        if (!authData || !authData.user) throw new Error('Création du compte impossible.');
        userId = authData.user.id;
        hasSession = !!authData.session;
        // Supabase returns a user with no identities when the email already exists
        if (authData.user.identities && authData.user.identities.length === 0) {
          throw new Error('Cet email est déjà utilisé. Connectez-vous ou réinitialisez votre mot de passe.');
        }
      }

      profileData.id = userId;

      // 2) Email confirmation required → store profile, create it on first login
      if (!hasSession) {
        savePendingProfile(profileData);
        showToast('📧 Compte créé ! Confirmez votre email via le lien reçu, puis connectez-vous.', 'success');
        showAuthView('login');
        if ($('#login-email')) $('#login-email').value = email;
        return;
      }

      // 3) Profile
      const existingProfile = await fetchOwnPharmacyProfile(userId);
      const data = existingProfile || await insertPharmacyProfile(profileData);

      clearPendingProfile();
      showToast('✅ Pharmacie inscrite avec succès !', 'success');
      currentPharmacy = data;
      saveSession(data);
      showDashboard();
    } catch (err) {
      console.error('Registration error:', err);
      showToast('❌ ' + (err.message || 'Erreur lors de l\'inscription'), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  // ── PASSWORD RESET ─────────────────────────────────────
  async function handlePasswordReset() {
    const email = (($('#reset-email') || {}).value || '').trim().toLowerCase();
    if (!isValidEmail(email)) { showToast('Veuillez saisir un email valide', 'error'); return; }

    const btn = $('#btn-reset-password');
    setBtnLoading(btn, true, 'Envoi en cours...');

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + '/pharmacien.html?reset=true' });
      if (error) throw error;
      showToast('✅ Lien de réinitialisation envoyé ! Consultez votre boîte mail.', 'success');
      setTimeout(() => showAuthView('login'), 2500);
    } catch (err) {
      showToast('❌ Erreur lors de l\'envoi : ' + (err.message || ''), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  // Back from the email link: let the user choose a new password (non-blocking modal)
  async function handleRecoveryReturn() {
    showAuthView('login');
    const pwd = (window.PG && PG.promptModal)
      ? await PG.promptModal('Nouveau mot de passe', '8 caractères min., 1 majuscule, 1 minuscule, 1 chiffre :', { type: 'password', placeholder: '••••••••' })
      : null;
    if (!pwd) return;
    const c = passwordChecks(pwd);
    if (!(c.len && c.upper && c.digit && c.lower)) { showToast('Mot de passe trop faible. Recommencez depuis le lien reçu.', 'error'); return; }
    try {
      const { error } = await supabase.auth.updateUser({ password: pwd });
      if (error) throw error;
      showToast('✅ Mot de passe mis à jour. Connectez-vous.', 'success');
      history.replaceState(null, '', window.location.pathname);
    } catch (err) {
      showToast('❌ Lien expiré ou invalide. Refaites une demande.', 'error');
    }
  }

  // ── Events ─────────────────────────────────────────────
  function bindEvents() {
    const btnLogin = document.getElementById('btn-login');
    const btnRegister = document.getElementById('btn-register');
    const btnResetPw = document.getElementById('btn-reset-password');
    const btnLogout = document.getElementById('btn-logout');
    const btnConfirmOk = document.getElementById('btn-confirm-ok');
    const btnDetectGps = document.getElementById('btn-detect-gps');
    const btnDeleteAccount = document.getElementById('btn-delete-account');
    const btnDeleteCancel = document.getElementById('delete-cancel');
    const btnDeleteConfirm = document.getElementById('delete-confirm');

    if (btnLogin) btnLogin.addEventListener('click', handleLogin);
    if (btnRegister) btnRegister.addEventListener('click', handleRegister);
    if (btnResetPw) btnResetPw.addEventListener('click', handlePasswordReset);
    if (btnLogout) btnLogout.addEventListener('click', handleLogout);
    if (btnDetectGps) btnDetectGps.addEventListener('click', handleDetectGPS);
    if (btnDeleteAccount) btnDeleteAccount.addEventListener('click', () => {
      const m = document.getElementById('delete-modal');
      if (m) m.style.display = 'flex';
    });
    if (btnDeleteCancel) btnDeleteCancel.addEventListener('click', () => {
      const m = document.getElementById('delete-modal');
      if (m) m.style.display = 'none';
    });
    if (btnDeleteConfirm) btnDeleteConfirm.addEventListener('click', handleDeleteAccount);

    // Empêcher soumission native des 3 formulaires d'auth
    ['login-form', 'register-form', 'reset-form'].forEach((fid) => {
      const f = document.getElementById(fid);
      if (f) f.addEventListener('submit', (e) => { e.preventDefault(); });
    });

    // Confirm response modal
    const confirmCancel = $('#confirm-response-cancel');
    const confirmOk = $('#confirm-response-ok');
    const confirmBackdrop = $('#confirm-response-backdrop');
    if (confirmCancel) confirmCancel.addEventListener('click', () => { const m = $('#confirm-response-modal'); if (m) m.style.display = 'none'; });
    if (confirmBackdrop) confirmBackdrop.addEventListener('click', () => { const m = $('#confirm-response-modal'); if (m) m.style.display = 'none'; });
    if (confirmOk) confirmOk.addEventListener('click', executeSendResponse);
  }

  // ── Délégation globale des actions UI (zéro onclick/onchange inline dans pharmacien.html) ──
  function bindDelegatedPharmacyUI() {
    if (delegatedUiBound) return;
    delegatedUiBound = true;

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-ph-action]');
      if (!el) return;
      const act = el.getAttribute('data-ph-action');
      const pd = window.PharmDash || {};

      if (act === 'clear-session-back') { clearSession(); return; }
      if (act === 'toggle-status') { togglePharmacyStatus(el.getAttribute('data-status')); return; }
      if (act === 'toggle-notifications') { if (pd.toggleNotifications) pd.toggleNotifications(); return; }
      if (act === 'mark-all-notifs-read') { if (pd.markAllNotificationsRead) pd.markAllNotificationsRead(); return; }
      if (act === 'open-support') { if (window.PGConnect) PGConnect.openSupport('Espace Pharmacie'); return; }
      if (act === 'switch-space') { if (pd.switchSpace) pd.switchSpace(el.getAttribute('data-space')); return; }
      if (act === 'open-patient-dmp') { if (pd.openPatientDmp) pd.openPatientDmp(); return; }
      if (act === 'open-verify') { openUniversalVerification(el.getAttribute('data-verify-mode') || 'patient'); return; }
      if (act === 'set-response-mode') { if (pd.setResponseMode) pd.setResponseMode(el.getAttribute('data-mode')); return; }
      if (act === 'client-subtab') { if (pd.switchClientSubtab) pd.switchClientSubtab(el.getAttribute('data-subtab')); return; }
      if (act === 'load-history') { loadHistory(el.getAttribute('data-period') || 'today'); return; }
      if (act === 'open-stock-hub') { openStockHub(el.getAttribute('data-tab') || 'inventory'); return; }
      if (act === 'close-stock-hub') { closeStockHub(); return; }
      if (act === 'hub-tab') { switchHubTab(el.getAttribute('data-tab') || 'inventory'); return; }
      if (act === 'delegate-subtab') { if (pd.switchDelegateSubtab) pd.switchDelegateSubtab(el.getAttribute('data-subtab')); return; }
      if (act === 'mgmt-subtab') { if (pd.switchManagementSubtab) pd.switchManagementSubtab(el.getAttribute('data-subtab')); return; }
      if (act === 'export-stats-pdf') { if (pd.exportStatsPDF) pd.exportStatsPDF(); return; }
      if (act === 'export-stats-csv') { if (pd.exportStatsCSV) pd.exportStatsCSV(); return; }
      if (act === 'render-top-meds') { if (pd.renderTopMeds) pd.renderTopMeds(el.getAttribute('data-period') || 'today'); return; }
      if (act === 'auto-order-ruptures') { if (pd.autoOrderAllRupturesB2B) pd.autoOrderAllRupturesB2B(); return; }
      if (act === 'quick-add-stock') { quickAddStockProduct(); return; }
      if (act === 'save-insurances') { if (pd.saveInsuranceConventions) pd.saveInsuranceConventions(); return; }
      if (act === 'test-connector') { if (pd.testConnectorConnection) pd.testConnectorConnection(); return; }
      if (act === 'save-connector') { if (pd.saveConnectorConfigUI) pd.saveConnectorConfigUI(); return; }
      if (act === 'sync-connector') { if (pd.triggerImmediateSync) pd.triggerImmediateSync(); return; }
      if (act === 'trigger-file-input') { const fi = document.getElementById('connector-file-input'); if (fi) fi.click(); return; }
      if (act === 'reload-wholesalers') { if (pd.loadWholesalersHub) pd.loadWholesalersHub(); return; }
      if (act === 'wh-subtab') { if (pd.switchWholesalerSubtab) pd.switchWholesalerSubtab(el.getAttribute('data-subtab')); return; }
      if (act === 'send-stock-alert') { sendStockAlert(); return; }
      if (act === 'close-modal') { const m = el.closest('.modal-overlay'); if (m) { m.classList.remove('active'); if (m.id === 'confirm-response-modal') m.style.display = 'none'; } return; }
      if (act === 'close-confirm-response') { const m = document.getElementById('confirm-response-modal'); if (m) m.style.display = 'none'; return; }
      if (act === 'run-verify-code') { const inp = document.getElementById('verify-code-input'); verifyCodeUniversal(inp ? inp.value : ''); return; }
      if (act === 'submit-reschedule') { submitRescheduleVisit(); return; }
      if (act === 'execute-send-response') { executeSendResponse(); return; }
      if (act === 'submit-b2b-order') { if (pd.submitB2BOrderModal) pd.submitB2BOrderModal(); return; }
      if (act === 'open-share') { if (window.PharmaShare) PharmaShare.openModal('share'); return; }
      if (act === 'open-legal') { const m = document.getElementById('legal-modal'); if (m) m.classList.add('active'); return; }
      if (act === 'settings-detect-gps') { detectSettingsGps(); return; }
      // Dynamic cards actions (zero inline onclick)
      if (act === 'select-med-status') { selectMedStatus(el); return; }
      if (act === 'prepare-response') { prepareResponse(el.getAttribute('data-req-id')); return; }
      if (act === 'open-client-geo') {
        if (window.PGProGeo) {
          const distVal = el.getAttribute('data-dist') || '';
          PGProGeo.openActorModal('client', { code: el.getAttribute('data-code') || '', distanceKm: distVal, distance: distVal });
        }
        return;
      }
      if (act === 'confirm-arrival') { confirmPatientArrival(el.getAttribute('data-rec-id'), el.getAttribute('data-code')); return; }
      if (act === 'dispense-rx') { dispenseVerifiedPrescription(el.getAttribute('data-rx-code')); return; }
      if (act === 'chat-doctor-rx') {
        if (window.PGMessaging && typeof PGMessaging.openThread === 'function') {
          const rxCode = el.getAttribute('data-rx-code') || '';
          const docId = el.getAttribute('data-doc-id') || '';
          const docName = el.getAttribute('data-doc-name') || 'Médecin Prescripteur';
          PGMessaging.openThread({
            contextType: 'prescription',
            contextRef: rxCode,
            title: 'Ordonnance ' + rxCode,
            myRole: 'pharmacy',
            peerRole: 'doctor',
            peerActorId: docId,
            peerName: docName,
            quickReplies: [
              'Médicament en rupture : puis-je substituer par un générique DCI équivalent ?',
              'Pouvez-vous confirmer la posologie sur l\'ordonnance ' + rxCode + ' ?',
              'Ordonnance ' + rxCode + ' délivrée au patient au comptoir.'
            ]
          });
        } else {
          showToast('Messagerie unifiée indisponible.', 'error');
        }
        return;
      }
      if (act === 'cancel-reservation') { cancelReservation(el.getAttribute('data-res-id')); return; }
      if (act === 'toggle-stock') { toggleProductStock(el.getAttribute('data-prod-id')); return; }
      if (act === 'prefill-rupture') { prefillRuptureAlert(el.getAttribute('data-prod-id')); return; }
      if (act === 'resolve-stock-alert') { resolveStockAlert(el.getAttribute('data-alert-id')); return; }
      if (act === 'respond-promo') { respondToPromotion(el.getAttribute('data-target-id'), el.getAttribute('data-status')); return; }
      if (act === 'respond-visit') { respondToVisit(el.getAttribute('data-visit-id'), el.getAttribute('data-status')); return; }
      if (act === 'open-reschedule') { openRescheduleVisit(el.getAttribute('data-visit-id'), el.getAttribute('data-date') || ''); return; }
      if (act === 'open-delegate-chat') {
        openDelegateChat(
          el.getAttribute('data-del-id'),
          el.getAttribute('data-del-name'),
          el.getAttribute('data-del-lab') || 'Laboratoire partenaire',
          el.getAttribute('data-del-phone') || '',
          el.getAttribute('data-del-wa') || el.getAttribute('data-del-phone') || '',
          el.getAttribute('data-del-code') || '',
          el.getAttribute('data-del-avatar') || ''
        );
        return;
      }
    });

    document.addEventListener('input', (e) => {
      const el = e.target.closest('[data-ph-input]');
      if (!el) return;
      const act = el.getAttribute('data-ph-input');
      const pd = window.PharmDash || {};
      if (act === 'filter-stock') filterStockProducts(el.value);
      else if (act === 'filter-wh-catalog') {
        if (pd.filterWholesalerCatalogDebounced) pd.filterWholesalerCatalogDebounced();
        else if (pd.filterWholesalerCatalog) pd.filterWholesalerCatalog();
      }
      else if (act === 'b2b-modal-qty') { if (pd.updateB2BModalTotal) pd.updateB2BModalTotal(); }
    });

    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-ph-change]');
      if (!el) return;
      const act = el.getAttribute('data-ph-change');
      const pd = window.PharmDash || {};
      if (act === 'import-stock-file') { if (pd.importStockFromFile) pd.importStockFromFile(el); }
      else if (act === 'filter-wh-catalog') { if (pd.filterWholesalerCatalog) pd.filterWholesalerCatalog(); }
      else if (act === 'update-stock-price') { updateProductPrice(el.getAttribute('data-prod-id'), el.value); }
    });
  }

  // ── DELETE ACCOUNT (contrôle d'erreur strict + mention honnête) ──
  async function handleDeleteAccount() {
    if (!currentPharmacy) return;
    const btn = document.getElementById('delete-confirm');
    setBtnLoading(btn, true, 'Suppression...');
    try {
      const { error } = await supabase.from('pharmacies').delete().eq('id', currentPharmacy.id);
      if (error) throw error;
      showToast('✅ Fiche officine supprimée. Contactez le support pour purger votre compte d\'authentification.', 'success');
      const m = $('#delete-modal');
      if (m) m.style.display = 'none';
      handleLogout();
    } catch (err) {
      console.error('Delete error:', err);
      showToast('❌ Impossible de supprimer la fiche officine : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  // ── City Coordinates (tous les 58 départements du Cameroun via PGProGeo) ──
  function getCityCoords(city) {
    if (city && window.PGProGeo && typeof window.PGProGeo.lookupCityHub === 'function') {
      const hub = window.PGProGeo.lookupCityHub(city);
      if (hub && Number.isFinite(hub.lat) && Number.isFinite(hub.lng)) {
        return { lat: hub.lat, lng: hub.lng };
      }
    }
    const coords = {
      'Douala': { lat: 4.0511, lng: 9.7085 }, 'Yaoundé': { lat: 3.8480, lng: 11.5021 },
      'Bafoussam': { lat: 5.4764, lng: 10.4175 }, 'Bamenda': { lat: 5.9631, lng: 10.1591 },
      'Garoua': { lat: 9.3014, lng: 13.3977 }, 'Maroua': { lat: 10.5956, lng: 14.3157 },
      'Kribi': { lat: 2.9405, lng: 9.9076 }, 'Limbé': { lat: 4.0247, lng: 9.2032 },
      'Buéa': { lat: 4.1560, lng: 9.2632 }, 'Bertoua': { lat: 4.5763, lng: 13.6846 },
      'Ngaoundéré': { lat: 7.3219, lng: 13.5847 }, 'Ebolowa': { lat: 2.9000, lng: 11.1500 },
      'Kumba': { lat: 4.6363, lng: 9.4469 }, 'Nkongsamba': { lat: 4.9547, lng: 9.9404 },
      'Edéa': { lat: 3.7981, lng: 10.1348 }, 'Dschang': { lat: 5.4438, lng: 10.0531 },
      'Foumban': { lat: 5.7264, lng: 10.9022 }, 'Sangmélima': { lat: 2.9333, lng: 11.9833 },
    };
    return coords[city] || { lat: 4.0511, lng: 9.7085 };
  }

  // ═══════════════════════════════════════════════════════
  //  DASHBOARD (OR · ÉMERAUDE · BLANC · 30 ANS D'EXPÉRIENCE)
  // ═══════════════════════════════════════════════════════

  // In-memory state
  let pharmacyStock = [];
  let patientArrivalsCount = 0;
  let activeReservationsList = [];
  let currentMainTab = 'requests';
  let currentStatSubSection = 'requests';
  let currentTopMedsPeriod = 'today';
  let currentHistoryPeriod = 'today';

  // ── Escape HTML Helper ──
  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ── Haversine Distance Helper (km) ──
  function haversine(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // ── Relative Time Helper ──
  function getTimeAgo(dateStr) {
    const diffMs = new Date() - new Date(dateStr);
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return "À l'instant";
    if (diffMin < 60) return `Il y a ${diffMin} min`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `Il y a ${diffH}h`;
    return new Date(dateStr).toLocaleDateString('fr-FR');
  }

  // ── Date Range Helper ──
  function getDateRange(filter) {
    const now = new Date();
    let start = new Date();
    let end = new Date();

    if (filter === 'today') {
      start.setHours(0, 0, 0, 0);
      end.setHours(23, 59, 59, 999);
    } else if (filter === 'week') {
      const day = now.getDay() || 7;
      start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - day + 1, 0, 0, 0, 0);
      end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
    } else if (filter === 'month') {
      start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0);
      end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
    } else if (filter === 'year') {
      start = new Date(now.getFullYear(), 0, 1, 0, 0, 0);
      end = new Date(now.getFullYear(), 11, 31, 23, 59, 59);
    }
    return { start: start.toISOString(), end: end.toISOString() };
  }

  // ── Toast System ──
  function showToast(message, type) {
    type = type || 'success';
    const toast = document.getElementById('toast');
    const msgEl = document.getElementById('toast-message');
    if (!toast || !msgEl) return;
    toast.className = 'toast toast--' + type;
    let txt = (window.I18n && typeof I18n.translateText === 'function') ? I18n.translateText(String(message || '')) : String(message || '');
    if (window.PGUx && typeof window.PGUx.cleanMessage === 'function') txt = window.PGUx.cleanMessage(txt);
    msgEl.textContent = txt;
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('show'), 3800);
  }

  // ── Notification Sound (AudioContext singleton + vibration + titre clignotant + PGNotify) ──
  function playNotificationSound(alertTitle, alertBody) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') sharedAudioCtx = new Ctx();
        if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
        const beep = (freq, startTime, duration) => {
          const osc = sharedAudioCtx.createOscillator();
          const g = sharedAudioCtx.createGain();
          osc.connect(g);
          g.connect(sharedAudioCtx.destination);
          osc.frequency.value = freq;
          osc.type = 'sine';
          g.gain.setValueAtTime(0.6, startTime);
          g.gain.exponentialRampToValueAtTime(0.01, startTime + duration);
          osc.start(startTime);
          osc.stop(startTime + duration);
        };
        const t = sharedAudioCtx.currentTime;
        beep(880, t, 0.14);
        beep(1100, t + 0.18, 0.14);
        beep(1320, t + 0.36, 0.2);
      }
    } catch (e) {}
    try { if (navigator.vibrate) navigator.vibrate([180, 80, 180]); } catch (e) {}
    if (document.hidden && alertTitle) {
      if (window.PGNotify && typeof PGNotify.notify === 'function') {
        PGNotify.notify(alertTitle, { body: alertBody || '', url: '/pharmacien.html' });
      }
      if (!titleFlashTimer) {
        const origTitle = document.title;
        let flip = false;
        titleFlashTimer = setInterval(() => {
          if (!document.hidden) {
            clearInterval(titleFlashTimer);
            titleFlashTimer = null;
            document.title = origTitle;
            return;
          }
          flip = !flip;
          document.title = flip ? '🔔 ' + alertTitle : origTitle;
        }, 1200);
      }
    }
  }

  function renderVerificationBanner() {
    const banner = document.getElementById('pharmacy-verification-banner');
    if (!banner || !currentPharmacy) return;
    const vs = String(currentPharmacy.verification_status || 'pending').toLowerCase();
    if (vs === 'verified') {
      banner.style.display = 'none';
      banner.textContent = '';
      return;
    }
    banner.style.display = 'block';
    banner.innerHTML = vs === 'rejected'
      ? '❌ <strong>Officine non validée :</strong> votre numéro d\'autorisation ONPC a été refusé. Contactez le support pour régulariser votre dossier.'
      : '⏳ <strong>Vérification ONPC en cours :</strong> votre officine est en attente de validation administrative. Complétez vos horaires et votre position GPS dans <em>Paramètres</em>.';
  }

  // ── Show Dashboard ──
  function showDashboard() {
    const loginScreen = document.getElementById('login-screen');
    const dashScreen = document.getElementById('dashboard');
    if (loginScreen) {
      loginScreen.classList.add('hidden');
      loginScreen.style.display = 'none';
    }
    if (dashScreen) {
      dashScreen.classList.remove('hidden');
      dashScreen.style.display = '';
    }
    try { window.scrollTo(0, 0); } catch (e) {}

    // Display Pharmacy Name in Gold
    const nameEl = document.getElementById('dash-pharmacy-name');
    if (nameEl && currentPharmacy) {
      nameEl.textContent = currentPharmacy.name || 'PHARMACIE';
    }
    renderVerificationBanner();

    // Badge & Rappels d'abonnement / Pack Pro Officine
    if (window.PGSubscription && currentPharmacy) {
      window.PGSubscription.renderHeaderBadge('pharmacy-sub-badge-slot', 'pharmacy', currentPharmacy);
      window.PGSubscription.checkAndShowReminders('pharmacy', currentPharmacy, 'pharmacy-reminder-slot');
      if (typeof window.PGSubscription.subscribeToReminders === 'function') {
        window.PGSubscription.subscribeToReminders(currentPharmacy, 'pharmacy', 'pharmacy-reminder-slot');
      }
      window.PGSubscription.syncWithSupabase(currentPharmacy, 'pharmacy').then(() => {
        window.PGSubscription.renderHeaderBadge('pharmacy-sub-badge-slot', 'pharmacy', currentPharmacy);
        window.PGSubscription.checkAndShowReminders('pharmacy', currentPharmacy, 'pharmacy-reminder-slot');
      }).catch(() => {});
    }

    // Initialize Header Status
    updateHeaderStatusDisplay();

    // Initialize Inventory Database (local + Supabase sync) & Insurance Conventions
    initStockDatabase();
    if (window.PharmDash) {
      if (typeof window.PharmDash.initInsuranceConventions === 'function') window.PharmDash.initInsuranceConventions();
      if (typeof window.PharmDash.initResponseMode === 'function') window.PharmDash.initResponseMode();
    }

    // Load active space data only (lazy load other tabs on demand)
    renderActiveRequests();
    renderActiveReservations();
    Promise.allSettled([
      loadActiveRequests(),
      loadActiveReservations()
    ]);

    // Realtime Subscriptions (Clients, Réservations, Délégués, Grossistes B2B, Entraide, Messagerie directe PGConnect)
    subscribeToRealTimeRequests();
    subscribeToReservations();
    subscribeToDelegateVisitsAndPromos();
    subscribeToB2BWholesalerUpdates();
    if (window.PGPharmacyPro && typeof window.PGPharmacyPro.initPeerRealtime === 'function') {
      window.PGPharmacyPro.initPeerRealtime();
    }
    startExpirationChecker();
    if (window.PGConnect && PGConnect.chat && typeof PGConnect.chat.listen === 'function' && currentPharmacy) {
      PGConnect.chat.listen('pharmacy', currentPharmacy.id, (payload) => {
        if (typeof PGConnect.handleIncoming === 'function') PGConnect.handleIncoming(payload);
        if (payload && payload.eventType === 'INSERT' && payload.new && payload.new.sender_role !== 'pharmacy') {
          playNotificationSound('Nouveau message délégué', payload.new.body || '');
          pushBellNotif({
            type: 'delegate',
            title: '💬 Nouveau message d\'un délégué',
            desc: String(payload.new.body || '').slice(0, 90),
            space: 'delegates',
            subtab: 'promos',
            targetId: 'delegate-promos-list'
          });
        }
      });
    }
    if (window.PGMessaging && typeof window.PGMessaging.startInboxWatch === 'function' && currentPharmacy) {
      window.PGMessaging.startInboxWatch({ myRole: 'pharmacy' });
    }
    if (window.PharmDash) {
      if (typeof window.PharmDash.start24hCountdownTimer === 'function') window.PharmDash.start24hCountdownTimer();
      if (typeof window.PharmDash.initConnectorDaemon === 'function') window.PharmDash.initConnectorDaemon();
      if (typeof window.PharmDash.initNotifications === 'function') window.PharmDash.initNotifications();
    }

    // Bind Controls & Set Default Space
    initDashboardControls();
    initSettings();
    if (window.PharmDash && typeof window.PharmDash.switchSpace === 'function') {
      window.PharmDash.switchSpace('clients');
    }
  }

  function handleLogout() {
    const pid = currentPharmacy && currentPharmacy.id ? String(currentPharmacy.id) : null;
    if (realtimeChannel) { try { supabase.removeChannel(realtimeChannel); } catch (e) {} realtimeChannel = null; }
    if (reservationChannel) { try { supabase.removeChannel(reservationChannel); } catch (e) {} reservationChannel = null; }
    if (delegateChannel) { try { supabase.removeChannel(delegateChannel); } catch (e) {} delegateChannel = null; }
    if (stockAlertChannel) { try { supabase.removeChannel(stockAlertChannel); } catch (e) {} stockAlertChannel = null; }
    if (expirationCheckTimer) { clearInterval(expirationCheckTimer); expirationCheckTimer = null; }
    if (titleFlashTimer) { clearInterval(titleFlashTimer); titleFlashTimer = null; }
    if (stockFilterTimer) { clearTimeout(stockFilterTimer); stockFilterTimer = null; }
    stopGpsWatch();
    if (window.PGNotify && typeof window.PGNotify.stopTitleFlash === 'function') {
      window.PGNotify.stopTitleFlash();
    }
    if (window.PGConnect && PGConnect.chat && typeof PGConnect.chat.stopListening === 'function') {
      PGConnect.chat.stopListening();
    }
    if (window.PGMessaging && typeof window.PGMessaging.cleanup === 'function') {
      window.PGMessaging.cleanup();
    }
    if (window.PharmDash && typeof window.PharmDash.cleanupSpaces === 'function') {
      window.PharmDash.cleanupSpaces();
    }
    if (window.PGPharmacyPro && typeof window.PGPharmacyPro.cleanup === 'function') {
      window.PGPharmacyPro.cleanup();
    }
    if (window.PGPharmacyERP && typeof window.PGPharmacyERP.cleanup === 'function') {
      window.PGPharmacyERP.cleanup();
    }
    if (window.PGSubscription && typeof window.PGSubscription.unsubscribeReminders === 'function') {
      window.PGSubscription.unsubscribeReminders();
    }
    Object.values(pendingTimers).forEach(t => clearTimeout(t));
    pendingTimers = {};
    pendingConfirmData = null;
    pharmacyStock = [];
    window.pharmacyStock = [];
    activeRequests = [];
    activeReservationsList = [];
    if (pid) {
      try { sessionStorage.removeItem('pharmagarde_connector_key_' + pid); } catch (e) {}
      [
        'pharmagarde_stock_' + pid,
        'pharmagarde_stock_alerts_' + pid,
        'pharmagarde_response_mode_' + pid,
        'pharmagarde_insurance_conventions_' + pid,
        'pharmagarde_connector_cfg_' + pid,
        'pharmagarde_guard_schedule_' + pid,
        'pharmagarde_expiry_batches_' + pid,
        'pharmagarde_peer_exchanges_v23_' + pid
      ].forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} });
    }
    currentPharmacy = null;
    clearSession();
    if (typeof supabase !== 'undefined' && supabase && supabase.auth) {
      supabase.auth.signOut().catch(() => {});
    }
    const dashScreen = document.getElementById('dashboard');
    const loginScreen = document.getElementById('login-screen');
    const settingsPanel = document.getElementById('settings-panel');
    if (settingsPanel) settingsPanel.style.display = 'none';
    if (dashScreen) {
      dashScreen.classList.add('hidden');
      dashScreen.style.display = 'none';
    }
    if (loginScreen) {
      loginScreen.classList.remove('hidden');
      loginScreen.style.display = '';
      showAuthView('login');
    }
    showToast('Déconnexion réussie', 'info');
  }

  // ═══════════════════════════════════════════════════════
  //  HEADER STATUS & CONTROLS (OR / ÉMERAUDE / BLANC)
  // ═══════════════════════════════════════════════════════
  function updateHeaderStatusDisplay() {
    const status = (currentPharmacy && currentPharmacy.status) || 'open';
    const btnOpen = document.getElementById('header-status-open');
    const btnGuard = document.getElementById('header-status-guard');
    const btnClosed = document.getElementById('header-status-closed');

    if (btnOpen) { btnOpen.classList.toggle('active', status === 'open'); btnOpen.setAttribute('aria-pressed', String(status === 'open')); }
    if (btnGuard) { btnGuard.classList.toggle('active', status === 'guard'); btnGuard.setAttribute('aria-pressed', String(status === 'guard')); }
    if (btnClosed) { btnClosed.classList.toggle('active', status === 'closed'); btnClosed.setAttribute('aria-pressed', String(status === 'closed')); }
  }

  async function togglePharmacyStatus(status) {
    if (!currentPharmacy) return;
    const previous = currentPharmacy.status;
    currentPharmacy.status = status;
    updateHeaderStatusDisplay();

    try {
      const { error } = await supabase.from('pharmacies')
        .update({
          status: status,
          is_open: status !== 'closed',
          is_on_duty: status === 'guard'
        })
        .eq('id', currentPharmacy.id);

      if (error) throw error;
      saveSession(currentPharmacy);
      const labels = { open: 'Ouverte', guard: 'De Garde 🌙', closed: 'Fermée' };
      showToast(`✅ Statut officine enregistré : ${labels[status] || status}`, 'success');
    } catch (err) {
      console.error('Status update failed:', err);
      currentPharmacy.status = previous;
      updateHeaderStatusDisplay();
      showToast('❌ Impossible de mettre à jour le statut en base (vérifiez votre connexion).', 'error');
    }
  }

  function initDashboardControls() {
    if (controlsInitialized) return;
    controlsInitialized = true;

    const btnFullscreen = document.getElementById('btn-fullscreen');
    if (btnFullscreen) {
      btnFullscreen.addEventListener('click', () => {
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(() => {});
        } else {
          document.exitFullscreen().catch(() => {});
        }
      });
    }

    document.querySelectorAll('.modal-overlay').forEach(modal => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) {
          modal.classList.remove('active');
          if (modal.id === 'confirm-response-modal') modal.style.display = 'none';
        }
      });
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      document.querySelectorAll('.modal-overlay.active').forEach(m => m.classList.remove('active'));
      const cm = document.getElementById('confirm-response-modal');
      if (cm && cm.style.display !== 'none') cm.style.display = 'none';
      const sp = document.getElementById('settings-panel');
      if (sp && sp.style.display !== 'none') sp.style.display = 'none';
    });
  }

  // ═══════════════════════════════════════════════════════
  //  MAIN NAVIGATION TABS (Demandes, Historique, Délégués, Stats)
  // ═══════════════════════════════════════════════════════
  function switchMainTab(tabName) {
    currentMainTab = tabName;
    const tabs = ['requests', 'history', 'delegates', 'stats'];

    tabs.forEach(t => {
      const tabBtn = document.getElementById('tab-' + t);
      const panel = document.getElementById(t === 'stats' ? 'panel-stats-pharm' : 'panel-' + t);
      if (tabBtn) tabBtn.classList.toggle('active', t === tabName);
      if (panel) panel.style.display = (t === tabName) ? 'block' : 'none';
    });

    if (tabName === 'history') loadHistory(currentHistoryPeriod);
    if (tabName === 'delegates') loadDelegateInteractions();
    if (tabName === 'stats') loadAllStatistics();
    if (tabName === 'requests') {
      loadActiveRequests();
      loadActiveReservations();
    }
  }

  // ═══════════════════════════════════════════════════════
  //  SPECIAL ACTION 1: STOCK HUB & ALERTE RUPTURE (SYNC SUPABASE)
  // ═══════════════════════════════════════════════════════
  function normalizeStockKey(name) {
    return String(name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 80);
  }

  // Retourne uniquement un prix explicitement saisi par le pharmacien (jamais de prix inventé)
  function lookupCatalogPrice(medName) {
    const list = pharmacyStock || [];
    const target = String(medName || '').toLowerCase().trim();
    if (!target) return 0;
    const exact = list.find(p => String(p.name || '').toLowerCase().trim() === target);
    if (exact && Number(exact.price) > 0) return Number(exact.price);
    const fuzzy = list.find(p => {
      const pn = String(p.name || '').toLowerCase().trim();
      return pn && pn.length >= 4 && (pn.includes(target) || target.includes(pn));
    });
    return (fuzzy && Number(fuzzy.price) > 0) ? Number(fuzzy.price) : 0;
  }

  function getStock() {
    return pharmacyStock;
  }

  function setStock(newList, syncRemote) {
    pharmacyStock = Array.isArray(newList) ? newList : [];
    window.pharmacyStock = pharmacyStock;
    renderStockTable(pharmacyStock);
    return saveStockDatabase(syncRemote !== false);
  }

  async function initStockDatabase() {
    pharmacyStock = [];
    if (currentPharmacy) {
      try {
        const stored = localStorage.getItem('pharmagarde_stock_' + currentPharmacy.id);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (Array.isArray(parsed)) pharmacyStock = parsed;
        }
      } catch (e) { pharmacyStock = []; }

      // Synchronisation prioritaire depuis Supabase `pharmacy_stock`
      if (typeof supabase !== 'undefined' && supabase) {
        try {
          const { data, error } = await supabase
            .from('pharmacy_stock')
            .select('id, product_name, product_key, in_stock, insured, unit_price, quantity, category, updated_at')
            .eq('pharmacy_id', currentPharmacy.id)
            .order('product_name', { ascending: true })
            .limit(500);
          if (!error && Array.isArray(data) && data.length > 0) {
            pharmacyStock = data.map((r) => ({
              id: r.id || ('stock_' + r.product_key),
              key: r.product_key,
              name: r.product_name,
              price: Number(r.unit_price) > 0 ? Number(r.unit_price) : 0,
              quantity: r.quantity != null ? Number(r.quantity) : null,
              status: r.in_stock === false ? 'rupture' : 'en_stock',
              insured: !!r.insured,
              last_updated: r.updated_at || new Date().toISOString()
            }));
            localStorage.setItem('pharmagarde_stock_' + currentPharmacy.id, JSON.stringify(pharmacyStock));
          }
        } catch (e) {
          console.warn('Supabase pharmacy_stock sync skipped:', e);
        }
      }
    }
    window.pharmacyStock = pharmacyStock;
    renderStockTable(pharmacyStock);
  }

  async function saveStockDatabase(syncRemote) {
    window.pharmacyStock = pharmacyStock;
    if (!currentPharmacy) return { ok: false, error: 'Session officine requise' };
    try {
      localStorage.setItem('pharmagarde_stock_' + currentPharmacy.id, JSON.stringify(pharmacyStock));
    } catch (e) {}
    if (syncRemote && typeof supabase !== 'undefined' && supabase && pharmacyStock.length > 0) {
      const rows = pharmacyStock.slice(0, 300).map((p) => ({
        pharmacy_id: currentPharmacy.id,
        product_name: String(p.name || '').trim().slice(0, 120),
        product_key: p.key || normalizeStockKey(p.name),
        in_stock: p.status !== 'rupture',
        insured: p.insured !== false,
        unit_price: Number(p.price) > 0 ? Math.round(Number(p.price)) : null,
        quantity: p.quantity != null && isFinite(Number(p.quantity)) ? Math.round(Number(p.quantity)) : null,
        updated_at: new Date().toISOString()
      })).filter((r) => r.product_name && r.product_key);
      if (rows.length > 0) {
        try {
          const { error } = await supabase.from('pharmacy_stock').upsert(rows, { onConflict: 'pharmacy_id,product_key' });
          if (error) {
            console.warn('pharmacy_stock upsert warning:', error.message);
            return { ok: false, error: error.message };
          }
        } catch (err) {
          console.warn('pharmacy_stock upsert error:', err);
          return { ok: false, error: (err && err.message) || 'Erreur réseau' };
        }
      }
    }
    return { ok: true, error: null };
  }

  function openStockHub(initialTab) {
    const modal = document.getElementById('stock-hub-modal');
    if (modal) {
      modal.classList.add('active');
      switchHubTab(initialTab === 'broadcast' ? 'broadcast' : 'inventory');
      renderStockTable(pharmacyStock);
    }
  }

  function closeStockHub() {
    const modal = document.getElementById('stock-hub-modal');
    if (modal) modal.classList.remove('active');
  }

  function switchHubTab(tab) {
    const tabInv = document.getElementById('hub-tab-inventory');
    const tabBroad = document.getElementById('hub-tab-broadcast');
    const viewInv = document.getElementById('hub-view-inventory');
    const viewBroad = document.getElementById('hub-view-broadcast');

    if (tabInv) tabInv.classList.toggle('active', tab === 'inventory');
    if (tabBroad) tabBroad.classList.toggle('active', tab === 'broadcast');
    if (viewInv) viewInv.style.display = (tab === 'inventory') ? 'block' : 'none';
    if (viewBroad) viewBroad.style.display = (tab === 'broadcast') ? 'block' : 'none';
  }

  function renderStockTable(products) {
    window.pharmacyStock = pharmacyStock;
    const tbodies = document.querySelectorAll('.js-stock-table-body, #stock-table-body');
    if (!tbodies || tbodies.length === 0) return;

    if (!products || products.length === 0) {
      const emptyRow = '<tr><td colspan="4" style="text-align:center; padding:22px; color:var(--text-muted);">Votre inventaire est vide. Cliquez sur <strong>+ Ajouter un Médicament</strong> ou importez votre fichier CSV/JSON dans l\'onglet Connecteur.</td></tr>';
      tbodies.forEach(tb => { tb.innerHTML = emptyRow; });
      return;
    }

    const html = products.map((prod) => {
      const isRupture = prod.status === 'rupture';
      const pid = escapeHtml(String(prod.id || prod.key || prod.name));
      const statusBadge = isRupture
        ? '<span class="chip chip--red" style="font-size:11px;">❌ En Rupture</span>'
        : '<span class="chip chip--green" style="font-size:11px;">✅ En Stock</span>';

      const toggleBtn = isRupture
        ? `<button type="button" class="btn btn--sm" data-ph-action="toggle-stock" data-prod-id="${pid}" style="background:rgba(16,185,129,0.15); color:#10b981; border:1px solid rgba(16,185,129,0.4);">Passer En Stock</button>`
        : `<button type="button" class="btn btn--sm" data-ph-action="toggle-stock" data-prod-id="${pid}" style="background:rgba(239,68,68,0.15); color:#f87171; border:1px solid rgba(239,68,68,0.4);">Marquer Rupture</button>`;

      const alertDelegateBtn = isRupture
        ? `<div style="display:flex; gap:6px; flex-wrap:wrap;">
             <button type="button" class="btn btn--sm" data-ph-action="prefill-rupture" data-prod-id="${pid}" style="background:linear-gradient(135deg, #fbbf24, #d97706); color:#000; font-weight:800; border:none;">📢 Alerter Délégués</button>
             <button type="button" class="btn btn--sm" data-ph-action="switch-space" data-space="wholesalers" style="background:rgba(16,185,129,0.15); color:#34d399; border:1px solid rgba(16,185,129,0.4); font-weight:700;">🏭 Grossistes</button>
           </div>`
        : '<span style="color:var(--text-muted); font-size:12px;">—</span>';

      const catalogPrice = Number(prod.price) > 0 ? Number(prod.price) : '';
      return `
        <tr>
          <td style="font-weight:700; color:#fff;">
            <div>💊 ${escapeHtml(prod.name)}</div>
            <div style="display:flex; align-items:center; gap:6px; margin-top:4px; flex-wrap:wrap;">
              <label style="font-size:10.5px; color:#fbbf24; font-weight:700;">Prix public :</label>
              <input type="number" min="0" step="50" value="${catalogPrice}" placeholder="Non saisi" data-ph-change="update-stock-price" data-prod-id="${pid}" style="width:92px; padding:2px 6px; border-radius:6px; background:rgba(15,23,42,0.85); border:1px solid rgba(251,191,36,0.35); color:#fbbf24; font-size:11.5px; font-weight:800;" title="Prix public transmis au patient uniquement si saisi">
              <span style="font-size:10.5px; color:#94a3b8;">FCFA</span>
              <span style="font-size:10px; color:#64748b;" title="Seul le prix public est transmis au patient, jamais vos quantités">🔒 Qté privée</span>
            </div>
          </td>
          <td>${statusBadge}</td>
          <td>${toggleBtn}</td>
          <td>${alertDelegateBtn}</td>
        </tr>
      `;
    }).join('');

    tbodies.forEach(tb => { tb.innerHTML = html; });
  }

  function findStockItem(idOrName) {
    const key = String(idOrName || '');
    return pharmacyStock.find(p => String(p.id) === key || String(p.key) === key || p.name === key);
  }

  async function updateProductPrice(idOrName, newPrice) {
    const val = Math.max(0, parseInt(newPrice, 10) || 0);
    const item = findStockItem(idOrName);
    if (item) {
      item.price = val;
      item.last_updated = new Date().toISOString();
      const res = await saveStockDatabase(true);
      if (res && res.ok === false) {
        showToast(`⚠️ Prix « ${item.name} » enregistré en local uniquement (erreur synchro serveur).`, 'warning');
      } else {
        showToast(val > 0 ? `🏷️ Prix public « ${item.name} » enregistré : ${val.toLocaleString('fr-FR')} FCFA` : `🏷️ Prix public retiré pour « ${item.name} »`, 'success');
      }
    }
  }

  let stockFilterTimer = null;
  function filterStockProducts(query) {
    clearTimeout(stockFilterTimer);
    stockFilterTimer = setTimeout(() => {
      const q = (query || '').toLowerCase().trim();
      if (!q) { renderStockTable(pharmacyStock); return; }
      renderStockTable(pharmacyStock.filter(p => String(p.name || '').toLowerCase().includes(q)));
    }, 120);
  }

  async function toggleProductStock(idOrName) {
    const item = findStockItem(idOrName);
    if (item) {
      item.status = (item.status === 'rupture') ? 'en_stock' : 'rupture';
      item.last_updated = new Date().toISOString();
      const searchVal = document.getElementById('stock-search-input')?.value || document.getElementById('stock-search-mgmt')?.value || '';
      if (searchVal) renderStockTable(pharmacyStock.filter(p => String(p.name || '').toLowerCase().includes(searchVal.toLowerCase().trim())));
      else renderStockTable(pharmacyStock);
      const res = await saveStockDatabase(true);
      if (res && res.ok === false) {
        showToast(`⚠️ Statut de « ${item.name} » mis à jour en local uniquement (erreur synchro serveur).`, 'warning');
      } else {
        showToast(`📦 Statut de « ${item.name} » mis à jour : ${item.status === 'rupture' ? 'Rupture' : 'En stock'}`, 'info');
      }
    }
  }

  function prefillRuptureAlert(idOrName) {
    const item = findStockItem(idOrName);
    openStockHub('broadcast');
    const input = document.getElementById('stock-alert-product');
    if (input) input.value = item ? item.name : String(idOrName || '');
  }

  async function quickAddStockProduct() {
    const name = (window.PG && PG.promptModal)
      ? await PG.promptModal('Ajouter un médicament au stock', "Saisissez le nom du produit à ajouter à l'inventaire :", { placeholder: 'Ex: Doliprane 1000mg' })
      : null;
    if (!name || !name.trim()) return;
    const cleanName = name.trim();
    if (pharmacyStock.some(p => String(p.name || '').toLowerCase() === cleanName.toLowerCase())) {
      showToast('⚠️ Ce produit est déjà présent dans votre inventaire.', 'warning');
      return;
    }
    pharmacyStock.unshift({
      id: 'stock_' + Date.now(),
      key: normalizeStockKey(cleanName),
      name: cleanName,
      price: 0,
      status: 'en_stock',
      last_updated: new Date().toISOString()
    });
    renderStockTable(pharmacyStock);
    const res = await saveStockDatabase(true);
    if (res && res.ok === false) {
      showToast(`⚠️ Produit « ${cleanName} » ajouté en local uniquement (erreur synchro serveur).`, 'warning');
    } else {
      showToast(`✅ Produit « ${cleanName} » ajouté à votre inventaire (synchronisé).`, 'success');
    }
  }

  function prepareStockAlert(productName) {
    openStockHub('broadcast');
    const input = document.getElementById('stock-alert-product');
    if (input) input.value = productName || '';
  }

  // ── Alerte Rupture : Insertion Supabase vérifiée (zéro canal public, zéro faux succès) ──
  async function sendStockAlert() {
    if (!currentPharmacy) return;
    const product = ((document.getElementById('stock-alert-product') || {}).value || '').trim();
    if (!product) {
      showToast('⚠️ Veuillez indiquer le nom du produit en rupture', 'error');
      return;
    }

    const urgency = ((document.getElementById('stock-alert-urgency') || {}).value || 'critical');
    const radius = Math.min(50, Math.max(1, parseInt(((document.getElementById('stock-alert-radius') || {}).value || '15'), 10) || 15));
    const message = ((document.getElementById('stock-alert-message') || {}).value || '').trim();

    const btn = document.getElementById('btn-send-stock-alert');
    setBtnLoading(btn, true, 'Enregistrement de l\'alerte...');

    const dbPayload = {
      pharmacy_id: currentPharmacy.id,
      pharmacy_lat: currentPharmacy.lat || null,
      pharmacy_lng: currentPharmacy.lng || null,
      product_name: product,
      urgency: urgency,
      radius: radius,
      message: message || null
    };

    try {
      const { error } = await supabase.from('stock_alerts').insert([dbPayload]);
      if (error) throw error;

      // Scoper le cache local par pharmacy_id
      try {
        const cacheKey = 'pharmagarde_stock_alerts_' + currentPharmacy.id;
        const existingAlerts = JSON.parse(localStorage.getItem(cacheKey) || '[]');
        existingAlerts.unshift(Object.assign({}, dbPayload, { created_at: new Date().toISOString() }));
        localStorage.setItem(cacheKey, JSON.stringify(existingAlerts.slice(0, 50)));
      } catch (e) {}

      // Marquer le produit en rupture dans le stock officine
      const inStockItem = pharmacyStock.find(p => String(p.name || '').toLowerCase() === product.toLowerCase());
      if (inStockItem) {
        inStockItem.status = 'rupture';
        saveStockDatabase(true);
      }

      showToast(`📢 Alerte Rupture pour « ${product} » enregistrée pour les délégués et grossistes (${radius} km).`, 'success');
      if (document.getElementById('stock-alert-product')) document.getElementById('stock-alert-product').value = '';
      if (document.getElementById('stock-alert-message')) document.getElementById('stock-alert-message').value = '';
      closeStockHub();
      loadMyStockAlerts().catch(() => {});
    } catch (err) {
      console.error('Stock alert insert error:', err);
      showToast('❌ Impossible d\'enregistrer l\'alerte rupture : ' + (err && err.message ? err.message : 'vérifiez votre connexion'), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  // ═══════════════════════════════════════════════════════
  //  SPECIAL ACTION 2: UNIVERSAL CODE VERIFICATION (RPC SÉCURISÉE)
  // ═══════════════════════════════════════════════════════
  let verifySeq = 0;

  function openUniversalVerification() {
    const modal = document.getElementById('code-verify-modal');
    if (modal) {
      modal.classList.add('active');
      const input = document.getElementById('verify-code-input');
      if (input) { input.value = ''; input.focus(); }
      const resBox = document.getElementById('verify-result-box');
      if (resBox) { resBox.innerHTML = ''; resBox.style.display = 'none'; }
    }
  }

  async function verifyCodeUniversal(code) {
    if (!currentPharmacy) return;
    const cleanCode = String(code || '').trim().toUpperCase();
    const resBox = document.getElementById('verify-result-box');
    if (!cleanCode) {
      showToast('Veuillez entrer un code (ex: PG-8472 ou DM-014)', 'error');
      return;
    }
    if (!/^[A-Z0-9\-_]{3,40}$/.test(cleanCode)) {
      showToast('Format de code invalide (lettres, chiffres et tirets uniquement).', 'error');
      return;
    }

    const reqId = ++verifySeq;
    if (resBox) {
      resBox.style.display = 'block';
      resBox.innerHTML = '<div style="text-align:center; padding:12px; color:var(--text-muted);"><span class="pa-spinner"></span> Vérification sécurisée dans la base...</div>';
    }

    try {
      const { data, error } = await supabase.rpc('pharmacy_verify_code', { p_code: cleanCode });
      if (reqId !== verifySeq) return;
      if (error) throw error;

      if (!data || !data.ok) {
        const msg = (data && data.error) ? data.error : `Code « ${cleanCode} » introuvable dans votre officine.`;
        if (resBox) {
          resBox.innerHTML = `
            <div style="background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:12px; padding:14px; text-align:center;">
              <div style="font-size:24px; margin-bottom:6px;">❌</div>
              <div style="font-weight:800; color:#f87171; font-size:14px; margin-bottom:4px;">Code non validé</div>
              <div style="font-size:12px; color:var(--text-muted);">${escapeHtml(msg)}</div>
            </div>
          `;
        }
        return;
      }

      if (data.kind === 'delegate' && data.delegate) {
        const d = data.delegate;
        const labsText = Array.isArray(d.labs) && d.labs.length > 0 ? d.labs.join(', ') : 'Aucun laboratoire renseigné';
        const verBadge = d.is_verified
          ? '<span class="chip chip--green" style="font-size:11px;">✔️ Compte vérifié</span>'
          : '<span class="chip chip--gold" style="font-size:11px;">⏳ Vérification en attente</span>';
        resBox.innerHTML = `
          <div style="background:rgba(251,191,36,0.08); border:1px solid rgba(251,191,36,0.3); border-radius:12px; padding:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px; flex-wrap:wrap;">
              <span class="chip chip--gold" style="font-size:12px;">💼 Délégué Médical Enregistré</span>
              ${verBadge}
            </div>
            <div style="font-size:14px; font-weight:800; color:#fff; margin-bottom:4px;">${escapeHtml(d.full_name || 'Délégué Médical')}</div>
            <div style="font-size:12.5px; color:#fbbf24; margin-bottom:4px;">Matricule : <strong>${escapeHtml(d.pro_card_number || cleanCode)}</strong>${d.city ? ' · ' + escapeHtml(d.city) : ''}</div>
            <div style="font-size:12px; color:var(--text-secondary); margin-bottom:6px;">Laboratoires : ${escapeHtml(labsText)}</div>
            <div style="font-size:12px; color:var(--text-muted);">Visites en attente vers votre officine : <strong>${Number(d.pending_visits) || 0}</strong></div>
          </div>
        `;
        return;
      }

      if (data.kind === 'prescription' && data.prescription) {
        const rx = data.prescription;
        const meds = Array.isArray(rx.medications) ? rx.medications : [];
        const dispStatus = String(rx.dispensation_status || 'issued');
        const isDispensed = dispStatus === 'dispensed';
        const isPartial = dispStatus === 'partially_dispensed';
        const isCancelled = dispStatus === 'cancelled';
        const isRxExpired = !!rx.is_expired;
        const onmcBadge = rx.doctor_verified
          ? '<span class="chip chip--green" style="font-size:11px;">✓ ONMC Vérifié</span>'
          : '<span class="chip chip--gold" style="font-size:11px;">⏳ ONMC en vérification</span>';
        const validStr = rx.valid_until ? new Date(rx.valid_until).toLocaleDateString('fr-FR') : '—';
        const dispDateStr = rx.dispensed_at ? new Date(rx.dispensed_at).toLocaleString('fr-FR') : '';

        const medsChecklistHtml = meds.map((m, idx) => {
          const mName = m && m.name ? String(m.name) : 'Médicament';
          const mPoso = [m && m.dosage, m && m.duration].filter(Boolean).join(' · ');
          if (isDispensed || isCancelled || isRxExpired) {
            return `
              <div style="display:flex; justify-content:space-between; gap:8px; padding:5px 0; border-bottom:1px dashed rgba(255,255,255,0.1); font-size:12.5px;">
                <span style="color:#fff; font-weight:700;">💊 ${escapeHtml(mName)}</span>
                <span style="color:#94a3b8; font-size:11.5px;">${escapeHtml(mPoso || 'Posologie prescrite')}</span>
              </div>
            `;
          }
          return `
            <label style="display:flex; align-items:flex-start; gap:8px; padding:6px 0; border-bottom:1px dashed rgba(255,255,255,0.1); font-size:12.5px; cursor:pointer;">
              <input type="checkbox" class="rx-disp-check" data-med-name="${escapeHtml(mName)}" data-med-idx="${idx}" checked style="margin-top:3px; accent-color:#10b981;">
              <span style="flex:1;">
                <strong style="color:#fff;">💊 ${escapeHtml(mName)}</strong>
                ${mPoso ? `<div style="font-size:11px; color:#94a3b8;">${escapeHtml(mPoso)}</div>` : ''}
              </span>
            </label>
          `;
        }).join('') || '<div style="font-size:12px; color:var(--text-muted);">Aucun médicament détaillé</div>';

        resBox.innerHTML = `
          <div style="background:rgba(14,165,233,0.08); border:1px solid rgba(56,189,248,0.4); border-radius:12px; padding:14px;">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
              <span class="chip chip--blue" style="font-size:12px;">📝 Ordonnance Médicale Authentique</span>
              <span style="font-family:monospace; font-weight:900; color:#fbbf24; font-size:14px;">${escapeHtml(rx.rx_code || cleanCode)}</span>
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
              <div style="font-size:13.5px; font-weight:800; color:#fff;">🩺 ${escapeHtml(rx.doctor_name || 'Médecin')} ${rx.doctor_onmc ? `· <span style="color:#38bdf8;">${escapeHtml(rx.doctor_onmc)}</span>` : ''}</div>
              ${onmcBadge}
            </div>
            <div style="font-size:12px; color:#cbd5e1; margin-bottom:10px;">
              Patient : <strong>${escapeHtml(rx.patient_alias || 'Patient')}</strong>${rx.patient_code ? ` · Carnet <code>${escapeHtml(rx.patient_code)}</code>` : ''} · Valide jusqu'au <strong>${escapeHtml(validStr)}</strong>
            </div>
            ${rx.advice ? `<div style="font-size:11.5px; color:#bae6fd; background:rgba(14,165,233,0.1); border-radius:8px; padding:7px 9px; margin-bottom:10px;">💬 Recommandations : ${escapeHtml(rx.advice)}</div>` : ''}
            <div style="background:rgba(0,0,0,0.22); border-radius:10px; padding:8px 10px; margin-bottom:12px;">
              ${medsChecklistHtml}
            </div>
            ${isDispensed ? `
              <div style="background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.5); color:#fecaca; font-weight:800; text-align:center; padding:10px; border-radius:10px; font-size:12.5px; margin-bottom:10px;">
                🚫 DÉJÀ DÉLIVRÉE (Anti-double dispensation) — ${escapeHtml(rx.dispensed_by_pharmacy_name || 'Pharmacie')}${dispDateStr ? ' le ' + escapeHtml(dispDateStr) : ''}.
              </div>
            ` : isCancelled ? `
              <div style="background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.5); color:#fecaca; font-weight:800; text-align:center; padding:10px; border-radius:10px; font-size:12.5px; margin-bottom:10px;">
                ❌ Ordonnance annulée par le prescripteur.
              </div>
            ` : isRxExpired ? `
              <div style="background:rgba(245,158,11,0.15); border:1px solid #f59e0b; color:#fde68a; font-weight:800; text-align:center; padding:10px; border-radius:10px; font-size:12.5px; margin-bottom:10px;">
                ⏱️ Ordonnance expirée — demandez un renouvellement au médecin.
              </div>
            ` : `
              ${isPartial ? `<div style="background:rgba(245,158,11,0.14); border:1px solid rgba(245,158,11,0.45); color:#fde68a; font-size:12px; padding:8px 10px; border-radius:8px; margin-bottom:10px;">⚠️ Délivrance partielle précédente par ${escapeHtml(rx.dispensed_by_pharmacy_name || 'une officine')}. Cochez les produits que vous délivrez maintenant.</div>` : ''}
              <input type="text" id="rx-disp-notes" class="form-input" maxlength="200" placeholder="Note / substitution générique DCI (optionnel)..." style="margin-bottom:10px; font-size:12.5px;">
              <button type="button" class="btn btn--primary btn--block" data-ph-action="dispense-rx" data-rx-code="${escapeHtml(rx.rx_code || cleanCode)}" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:800; font-size:13.5px; margin-bottom:8px;">
                ✅ Valider la Dispensation (Anti-Double Délivrance + DMP)
              </button>
            `}
            ${rx.doctor_id ? `
              <button type="button" class="btn btn--secondary btn--block btn--sm" data-ph-action="chat-doctor-rx" data-doc-id="${escapeHtml(rx.doctor_id)}" data-doc-name="${escapeHtml(rx.doctor_name || 'Médecin Prescripteur')}" data-rx-code="${escapeHtml(rx.rx_code || cleanCode)}" style="border-color:rgba(56,189,248,0.45); color:#38bdf8; font-weight:800;">
                💬 Écrire au Médecin Prescripteur (Substitution / Posologie)
              </button>
            ` : ''}
          </div>
        `;
        return;
      }

      const item = data.record || {};
      const isCollected = !!(item.collected_at || item.status === 'collected');
      const isExpired = !!item.is_expired;
      const medStatus = item.medicines_status || {};
      const medListHtml = Object.entries(medStatus).map(([m, s]) => {
        const label = s === 'en_stock_assure'
          ? '✅ En stock assuré'
          : s === 'en_stock_non_assure'
            ? '⚠️ En stock non assuré'
            : (s === 'en_stock' || s === 'reserved')
              ? '✅ Réservé (en stock)'
              : '❌ Rupture';
        return `<div style="display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px dashed rgba(255,255,255,0.1); font-size:12.5px;"><span>💊 ${escapeHtml(m)}</span><span style="font-weight:700;">${label}</span></div>`;
      }).join('') || '<div style="font-size:12px; color:var(--text-muted);">Détails médicaments enregistrés</div>';

      resBox.innerHTML = `
        <div style="background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.3); border-radius:12px; padding:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <span class="chip chip--green" style="font-size:12px;">👤 Patient Pharma-Garde</span>
            <span style="font-family:monospace; font-weight:900; color:#fbbf24; font-size:15px;">${escapeHtml(item.reservation_code || cleanCode)}</span>
          </div>
          <div style="font-size:12px; color:var(--text-muted); margin-bottom:10px;">Date : ${new Date(item.created_at || Date.now()).toLocaleString('fr-FR')}</div>
          <div style="margin-bottom:14px;">${medListHtml}</div>
          ${isCollected ? `
            <div style="background:rgba(52,211,153,0.15); border:1px solid #10b981; color:#34d399; font-weight:800; text-align:center; padding:10px; border-radius:10px; font-size:13px;">
              ✔️ Ce patient est déjà arrivé et a retiré ses médicaments.
            </div>
          ` : isExpired ? `
            <div style="background:rgba(245,158,11,0.15); border:1px solid #f59e0b; color:#fde68a; font-weight:800; text-align:center; padding:10px; border-radius:10px; font-size:12.5px; margin-bottom:8px;">
              ⏱️ Délai de 60 min dépassé — vérifiez votre stock avant délivrance.
            </div>
            <button type="button" class="btn btn--primary btn--block" data-ph-action="confirm-arrival" data-rec-id="${escapeHtml(item.id || '')}" data-code="${escapeHtml(item.reservation_code || cleanCode)}" style="background:linear-gradient(135deg, #10b981, #059669); font-weight:800; font-size:14px;">
              ✅ Valider la Délivrance au Comptoir
            </button>
          ` : `
            <button type="button" class="btn btn--primary btn--block" data-ph-action="confirm-arrival" data-rec-id="${escapeHtml(item.id || '')}" data-code="${escapeHtml(item.reservation_code || cleanCode)}" style="background:linear-gradient(135deg, #10b981, #059669); font-weight:800; font-size:14px;">
              ✅ Valider l'Arrivée du Patient &amp; Délivrance
            </button>
          `}
        </div>
      `;
    } catch (err) {
      if (reqId !== verifySeq) return;
      console.error('verifyCodeUniversal error:', err);
      if (resBox) {
        resBox.innerHTML = `<div style="background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:12px; padding:14px; text-align:center; color:#fca5a5; font-size:12.5px;">❌ Erreur serveur lors de la vérification : ${escapeHtml(err && err.message ? err.message : 'réessayez')}</div>`;
      }
    }
  }

  let rxDispenseInFlight = false;
  async function dispenseVerifiedPrescription(rxCode) {
    if (!currentPharmacy || !rxCode || rxDispenseInFlight) return;
    const checks = Array.from(document.querySelectorAll('#verify-result-box .rx-disp-check'));
    const notes = (document.getElementById('rx-disp-notes')?.value || '').trim();
    const dispensedItems = checks.map((cb) => ({
      name: cb.getAttribute('data-med-name') || '',
      status: cb.checked ? 'dispensed' : 'unavailable',
      substitute_name: '',
      note: notes
    })).filter((it) => it.name);

    if (checks.length > 0 && !dispensedItems.some((it) => it.status === 'dispensed')) {
      showToast('⚠️ Cochez au moins un médicament délivré au patient.', 'error');
      return;
    }

    rxDispenseInFlight = true;
    try {
      const { data, error } = await supabase.rpc('pharmacy_dispense_prescription', {
        p_rx_code: rxCode,
        p_dispensed_items: dispensedItems,
        p_notes: notes || null
      });
      if (error) throw error;
      if (!data || !data.ok) throw new Error((data && data.error) || 'Dispensation refusée par le serveur.');

      const dmpInfo = data.dmp_recorded ? ' + inscrit au Carnet DMP Patient' : '';
      showToast(`✅ Ordonnance ${rxCode} dispensée (${data.dispensation_status === 'partially_dispensed' ? 'partielle' : 'complète'})${dmpInfo} !`, 'success');
      await verifyCodeUniversal(rxCode);
    } catch (err) {
      console.error('dispenseVerifiedPrescription error:', err);
      showToast('❌ ' + (err && err.message ? err.message : 'Erreur lors de la dispensation'), 'error');
    } finally {
      rxDispenseInFlight = false;
    }
  }

  let arrivalInFlight = false;
  async function confirmPatientArrival(id, code) {
    if (!currentPharmacy || arrivalInFlight) return;
    arrivalInFlight = true;
    try {
      const uuidOrNull = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || '')) ? id : null;
      const { data, error } = await supabase.rpc('pharmacy_confirm_arrival', {
        p_record_id: uuidOrNull,
        p_reservation_code: code || null
      });
      if (error) throw error;
      if (!data || !data.ok) throw new Error((data && data.error) || 'Validation refusée par le serveur.');

      showToast(`🎉 Retrait (${code}) validé et enregistré en base !`, 'success');
      const modal = document.getElementById('code-verify-modal');
      if (modal) modal.classList.remove('active');
      loadActiveReservations();
      loadAllStatistics();
    } catch (err) {
      console.error('confirmPatientArrival error:', err);
      showToast('❌ Impossible de valider le retrait : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    } finally {
      arrivalInFlight = false;
    }
  }

  function updateArrivedPatientDisplay() {
    const el = document.getElementById('stat-total-arrived');
    if (el) el.textContent = patientArrivalsCount;
  }

  // ═══════════════════════════════════════════════════════
  //  PANEL 1: DEMANDES ACTIVES (RPC SANS PII, DÉLAI 2H, ZÉRO PRÉSÉLECTION OPTIMISTE)
  // ═══════════════════════════════════════════════════════
  function generateSecureCode(prefix) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const arr = new Uint8Array(6);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    let out = '';
    for (let i = 0; i < arr.length; i++) out += chars[arr[i] % chars.length];
    return (prefix || 'PG') + '-' + out;
  }

  async function loadActiveRequests() {
    if (!currentPharmacy) return;
    try {
      const { data, error } = await supabase.rpc('pharmacy_get_nearby_requests', { p_limit: 50 });
      if (error) throw error;
      activeRequests = Array.isArray(data) ? data : [];
      renderActiveRequests();
    } catch (err) {
      console.error('Load active requests error:', err);
      activeRequests = [];
      renderActiveRequests('Impossible de charger les demandes (vérifiez votre connexion).');
    }
  }

  function renderActiveRequests(errMsg) {
    const container = document.getElementById('active-requests');
    const badge = document.getElementById('requests-count-badge');
    const spaceBadge = document.getElementById('space-badge-clients') || document.getElementById('badge-space-clients');
    if (!container) return;

    const now = Date.now();
    // Exclure localement les demandes expirées
    activeRequests = (activeRequests || []).filter((r) => {
      const exp = r.expires_at ? new Date(r.expires_at).getTime() : (new Date(r.created_at || now).getTime() + 2 * 3600000);
      return exp > now;
    });

    if (spaceBadge) {
      spaceBadge.textContent = String(activeRequests.length);
      spaceBadge.style.display = activeRequests.length > 0 ? '' : 'none';
    }

    if (errMsg) {
      if (badge) badge.textContent = 'Erreur réseau';
      container.innerHTML = `<div class="empty-state" style="padding:30px 20px; text-align:center; color:#fca5a5;">⚠️ ${escapeHtml(errMsg)}</div>`;
      return;
    }

    if (!activeRequests || activeRequests.length === 0) {
      if (badge) badge.textContent = '0 en attente';
      container.innerHTML = `
        <div class="empty-state" style="padding: 40px 20px; text-align: center;">
          <div style="font-size: 40px; margin-bottom: 10px;">📭</div>
          <div style="font-size: 15px; font-weight: 700; color: #fff; margin-bottom: 4px;">Aucune demande active</div>
          <div style="font-size: 12.5px; color: var(--text-muted);">Les sollicitations de patients de votre secteur apparaîtront ici en direct (validité 2h).</div>
        </div>
      `;
      return;
    }

    if (badge) badge.textContent = `${activeRequests.length} en attente`;

    container.innerHTML = activeRequests.map(req => {
      const meds = Array.isArray(req.medicines) ? req.medicines : [req.medicines];
      const safeCode = escapeHtml(req.safe_code || ('PG-' + String(req.id || '').replace(/-/g, '').slice(0, 4).toUpperCase()));
      const insuranceName = req.insurance_name || 'Sans Assurance (Patient Direct)';
      const timeExact = new Date(req.created_at || Date.now()).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const dateExact = new Date(req.created_at || Date.now()).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
      const expMs = req.expires_at ? new Date(req.expires_at).getTime() : (new Date(req.created_at || now).getTime() + 2 * 3600000);
      const remMin = Math.max(0, Math.floor((expMs - now) / 60000));
      const distLabel = (req.distance_km != null && isFinite(Number(req.distance_km))) ? `~${Number(req.distance_km).toFixed(1)} km` : `rayon ${req.radius || 5} km`;

      const medRowsHtml = meds.map((med) => {
        const cleanMed = String(med || '');
        const stockMatch = pharmacyStock.find(p => String(p.name || '').toLowerCase() === cleanMed.toLowerCase());
        const stockHint = stockMatch
          ? (stockMatch.status === 'rupture'
              ? '<span style="font-size:10.5px; color:#f87171; background:rgba(239,68,68,0.12); padding:2px 6px; border-radius:6px;">Inventaire : Rupture</span>'
              : `<span style="font-size:10.5px; color:#34d399; background:rgba(16,185,129,0.12); padding:2px 6px; border-radius:6px;">Inventaire : En stock${Number(stockMatch.price) > 0 ? ' · ' + Number(stockMatch.price).toLocaleString('fr-FR') + ' F' : ''}</span>`)
          : '<span style="font-size:10.5px; color:#94a3b8;">Non référencé en stock</span>';

        return `
          <div class="med-item-card" data-med-name="${escapeHtml(cleanMed)}" style="background:rgba(255,255,255,0.02); border:1px solid rgba(255,255,255,0.07); border-radius:12px; padding:12px; margin-bottom:10px;">
            <div style="font-size:14px; font-weight:800; color:#ffffff; margin-bottom:10px; display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px;">
              <span>💊 ${escapeHtml(cleanMed)}</span>
              ${stockHint}
            </div>
            <div class="med-choice-btn-group" role="radiogroup" aria-label="Disponibilité de ${escapeHtml(cleanMed)}" style="display:grid; grid-template-columns:repeat(auto-fit, minmax(110px, 1fr)); gap:8px;">
              <button type="button" class="med-opt-btn med-opt-btn--assure" data-ph-action="select-med-status" data-status="en_stock_assure" aria-pressed="false">
                ✅ En stock &amp; assuré
              </button>
              <button type="button" class="med-opt-btn med-opt-btn--nonassure" data-ph-action="select-med-status" data-status="en_stock_non_assure" aria-pressed="false">
                ⚠️ En stock non assuré
              </button>
              <button type="button" class="med-opt-btn med-opt-btn--rupture" data-ph-action="select-med-status" data-status="indisponible" aria-pressed="false">
                ❌ En rupture
              </button>
            </div>
          </div>
        `;
      }).join('');

      return `
        <div class="pharm-card" id="request-card-${escapeHtml(req.id)}" data-insurance="${escapeHtml(insuranceName)}" data-expires-at="${escapeHtml(new Date(expMs).toISOString())}" style="margin-bottom:18px; border-color:rgba(16,185,129,0.35); box-shadow:0 8px 30px rgba(0,0,0,0.3);">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:8px; margin-bottom:14px; padding-bottom:12px; border-bottom:1px solid rgba(255,255,255,0.08);">
            <div>
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span style="font-family:monospace; font-size:14px; font-weight:900; color:#fbbf24; background:rgba(251,191,36,0.12); border:1px solid rgba(251,191,36,0.35); padding:3px 10px; border-radius:8px;">
                  ${safeCode}
                </span>
                <span style="font-size:12px; font-weight:800; color:#34d399; background:rgba(16,185,129,0.12); padding:3px 8px; border-radius:6px;">
                  🛡️ ${escapeHtml(insuranceName)}
                </span>
                <span class="pharm-24h-badge" style="font-size:11px; font-weight:800; color:${remMin <= 20 ? '#f87171' : '#fbbf24'}; background:rgba(251,191,36,0.1); border:1px solid rgba(251,191,36,0.3); padding:2px 8px; border-radius:999px;">
                  ⏳ Expire dans ${remMin} min
                </span>
              </div>
              <div style="font-size:12px; color:var(--text-muted); margin-top:6px; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span>📍 Distance : ${escapeHtml(distLabel)}</span>
                <span style="background:rgba(16,185,129,0.12); color:#34d399; border:1px solid rgba(16,185,129,0.3); padding:1px 8px; border-radius:999px; font-size:11px; font-weight:700;">
                  🔒 Patient Anonyme • Identité &amp; GPS exact protégés
                </span>
                <button type="button" class="btn btn--ghost btn--sm" data-ph-action="open-client-geo" data-code="${safeCode}" data-dist="${escapeHtml(distLabel)}" style="font-size:11px; color:#93c5fd; padding:2px 6px;">
                  🛡️ Charte Anonymat Patient
                </button>
              </div>
            </div>
            <div style="text-align:right;">
              <span style="font-size:12.5px; font-weight:800; color:#fff;">🕒 ${timeExact}</span>
              <div style="font-size:11px; color:var(--text-muted);">${dateExact}</div>
            </div>
          </div>

          <div class="request-meds-block" style="margin-bottom:16px;">
            ${medRowsHtml}
          </div>

          <button type="button" class="btn btn--primary btn--block" data-ph-action="prepare-response" data-req-id="${escapeHtml(req.id)}" style="background:linear-gradient(135deg, #10b981, #059669); font-weight:900; font-size:14.5px; padding:12px;">
            📤 Vérifier &amp; Envoyer la Réponse au Patient
          </button>
        </div>
      `;
    }).join('');
    if (window.PharmDash && typeof window.PharmDash.processPendingRequestsAuto === 'function') {
      window.PharmDash.processPendingRequestsAuto();
    }
  }

  function selectMedStatus(btn) {
    const parent = btn.closest('.med-choice-btn-group');
    if (!parent) return;
    parent.querySelectorAll('.med-opt-btn').forEach(b => {
      b.classList.remove('active');
      b.setAttribute('aria-pressed', 'false');
    });
    btn.classList.add('active');
    btn.setAttribute('aria-pressed', 'true');
  }

  function prepareResponse(requestId) {
    if (!currentPharmacy) return;
    const card = document.getElementById('request-card-' + requestId);
    if (!card) return;

    const medicinesStatus = {};
    const medicinesPrices = {};
    let estimatedPrice = 0;
    let unselectedCount = 0;
    const medCards = card.querySelectorAll('.med-item-card');

    medCards.forEach(mc => {
      const name = mc.getAttribute('data-med-name');
      const activeBtn = mc.querySelector('.med-opt-btn.active');
      if (!activeBtn) {
        unselectedCount++;
        return;
      }
      const status = activeBtn.getAttribute('data-status');
      medicinesStatus[name] = status;
      if (status.startsWith('en_stock')) {
        const unitPrice = lookupCatalogPrice(name);
        if (unitPrice > 0) {
          medicinesPrices[name] = unitPrice;
          estimatedPrice += unitPrice;
        }
      }
    });

    if (unselectedCount > 0) {
      showToast(`⚠️ Veuillez sélectionner le statut de disponibilité pour chaque médicament (${unselectedCount} restant(s)).`, 'warning');
      return;
    }

    pendingConfirmData = { requestId, medicinesStatus, medicinesPrices, estimatedPrice };

    const body = document.getElementById('confirm-response-body');
    if (body) {
      const rows = Object.entries(medicinesStatus).map(([med, st]) => {
        const badge = st === 'en_stock_assure'
          ? '<span class="chip chip--green">✅ En stock assuré</span>'
          : st === 'en_stock_non_assure'
          ? '<span class="chip chip--gold">⚠️ En stock non assuré</span>'
          : '<span class="chip chip--red">❌ En rupture</span>';
        const priceHtml = medicinesPrices[med]
          ? `<span style="color:#fbbf24; font-weight:800; font-size:12px;">${Number(medicinesPrices[med]).toLocaleString('fr-FR')} F</span>`
          : '<span style="color:#94a3b8; font-size:11px;">Prix non saisi</span>';
        return `<div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 0; border-bottom:1px solid rgba(255,255,255,0.06); font-size:13px;"><span style="flex:1;">💊 ${escapeHtml(med)}</span>${priceHtml}${badge}</div>`;
      }).join('');
      const totalBar = estimatedPrice > 0
        ? `<div style="display:flex; justify-content:space-between; align-items:center; margin-top:10px; padding:8px 10px; border-radius:10px; background:rgba(251,191,36,0.1); border:1px solid rgba(251,191,36,0.35); font-size:12.5px;"><span style="color:#cbd5e1;">🏷️ Total catalogue saisi (hors quantités)</span><strong style="color:#fbbf24;">${estimatedPrice.toLocaleString('fr-FR')} FCFA</strong></div>`
        : '';
      body.innerHTML = rows + totalBar;
    }

    const modal = document.getElementById('confirm-response-modal');
    if (modal) modal.style.display = 'flex';
  }

  let sendResponseInFlight = false;
  async function executeSendResponse() {
    if (!pendingConfirmData || !currentPharmacy || sendResponseInFlight) return;
    sendResponseInFlight = true;
    const btn = document.getElementById('btn-confirm-send-response');
    setBtnLoading(btn, true, 'Envoi...');
    const { requestId, medicinesStatus, medicinesPrices, estimatedPrice } = pendingConfirmData;
    const modal = document.getElementById('confirm-response-modal');

    const hasAnyStock = Object.values(medicinesStatus).some(s => s.startsWith('en_stock'));
    const responseStatus = hasAnyStock ? 'accepted' : 'out_of_stock';
    const reservationCode = generateSecureCode('PG');

    const fullPayload = {
      request_id: requestId,
      pharmacy_id: currentPharmacy.id,
      pharmacy_name: currentPharmacy.name,
      pharmacy_phone: currentPharmacy.phone,
      pharmacy_address: currentPharmacy.address,
      status: responseStatus,
      reservation_code: reservationCode,
      medicines_status: medicinesStatus,
      medicines_prices: medicinesPrices || {},
      estimated_price: estimatedPrice > 0 ? estimatedPrice : null,
      responded_at: new Date().toISOString(),
      created_at: new Date().toISOString()
    };

    try {
      const { error } = await supabase.from('responses').insert([fullPayload]);
      if (error) throw error;

      // Notifier le patient en temps réel via Broadcast scopé (après insertion confirmée)
      try {
        const bCh = supabase.channel('pg_req_' + requestId);
        bCh.subscribe((st) => {
          if (st === 'SUBSCRIBED') {
            bCh.send({ type: 'broadcast', event: 'new_response', payload: fullPayload });
            setTimeout(() => { try { supabase.removeChannel(bCh); } catch (e) {} }, 1500);
          }
        });
      } catch (e) {}

      if (modal) modal.style.display = 'none';
      activeRequests = activeRequests.filter(r => r.id !== requestId);
      renderActiveRequests();
      showToast(`✅ Réponse enregistrée et transmise ! Référence : ${reservationCode}`, 'success');
      pendingConfirmData = null;
    } catch (err) {
      console.error('Execute response error:', err);
      showToast('❌ Échec d\'envoi de la réponse : ' + (err && err.message ? err.message : 'vérifiez votre connexion'), 'error');
    } finally {
      setBtnLoading(btn, false);
      sendResponseInFlight = false;
    }
  }

  // ── Réservations Actives (60 minutes — uniquement vraies réservations Supabase) ──
  async function loadActiveReservations() {
    if (!currentPharmacy) return;
    try {
      const nowIso = new Date().toISOString();
      const { data, error } = await supabase
        .from('reservations')
        .select('id, request_id, reservation_code, medicines, medicines_status, status, expires_at, created_at')
        .eq('pharmacy_id', currentPharmacy.id)
        .eq('status', 'active')
        .gt('expires_at', nowIso)
        .order('created_at', { ascending: false })
        .limit(50);

      if (error) throw error;
      activeReservationsList = Array.isArray(data) ? data : [];
    } catch (e) {
      console.warn('loadActiveReservations error:', e);
    }
    renderActiveReservations();
  }

  function renderActiveReservations() {
    const container = document.getElementById('reservations-active-container');
    const countBadge = document.getElementById('active-reservations-count');
    if (!container) return;

    const now = Date.now();
    activeReservationsList = (activeReservationsList || []).filter((res) => {
      const exp = new Date(res.expires_at || 0).getTime();
      return exp > now;
    });

    if (activeReservationsList.length === 0) {
      if (countBadge) countBadge.textContent = '0 active(s)';
      container.innerHTML = `
        <div style="background:rgba(255,255,255,0.02); border:1px dashed rgba(255,255,255,0.1); border-radius:12px; padding:20px; text-align:center; color:var(--text-muted); font-size:13px;">
          Aucune réservation patient en cours pour le moment.
        </div>
      `;
      return;
    }

    if (countBadge) countBadge.textContent = `${activeReservationsList.length} active(s)`;

    container.innerHTML = activeReservationsList.map(res => {
      const expires = new Date(res.expires_at).getTime();
      const diffMin = Math.max(1, Math.ceil((expires - now) / 60000));
      const isUrgent = diffMin <= 15;

      const medNames = (Array.isArray(res.medicines) && res.medicines.length > 0)
        ? res.medicines
        : Object.keys(res.medicines_status || {});
      const medListHtml = medNames.map((m) =>
        `<span style="background:rgba(16,185,129,0.1); border:1px solid rgba(16,185,129,0.25); color:#34d399; font-size:11.5px; font-weight:700; padding:2px 8px; border-radius:6px;">💊 ${escapeHtml(m)}</span>`
      ).join(' ');
      const safeResCode = escapeHtml(res.reservation_code || 'PG-CONFIRME');

      return `
        <div class="pharm-card" id="res-${escapeHtml(res.id)}" data-res-expires="${expires}" style="margin-bottom:12px; border-color:${isUrgent ? 'rgba(239,68,68,0.5)' : 'rgba(251,191,36,0.35)'};">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
            <div style="display:flex; align-items:center; gap:8px;">
              <span style="font-family:monospace; font-weight:900; color:#fbbf24; font-size:14px;">${safeResCode}</span>
              <span class="countdown-pill" style="${isUrgent ? 'background:rgba(239,68,68,0.18); color:#f87171; border-color:#ef4444;' : ''}">
                ⏱️ ${diffMin} min restantes
              </span>
            </div>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn--sm" data-ph-action="confirm-arrival" data-rec-id="${escapeHtml(res.id)}" data-code="${safeResCode}" style="background:linear-gradient(135deg, #10b981, #059669); color:#fff; font-weight:800;">
                ✅ Valider Retrait
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="cancel-reservation" data-res-id="${escapeHtml(res.id)}" style="background:rgba(239,68,68,0.15); color:#f87171; border:1px solid rgba(239,68,68,0.35);">
                ❌ Annuler
              </button>
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            ${medListHtml || '<span style="font-size:12px; color:var(--text-muted);">Médicament réservé</span>'}
          </div>
        </div>
      `;
    }).join('');
  }

  async function cancelReservation(reservationId) {
    if (!currentPharmacy || !reservationId) return;
    const ok = (window.PG && PG.confirmModal)
      ? await PG.confirmModal('Annuler la réservation', 'Voulez-vous vraiment annuler cette réservation de 60 minutes ?')
      : window.confirm('Voulez-vous vraiment annuler cette réservation ?');
    if (!ok) return;
    try {
      const { error } = await supabase
        .from('reservations')
        .update({ status: 'cancelled' })
        .eq('id', reservationId)
        .eq('pharmacy_id', currentPharmacy.id);
      if (error) throw error;
      activeReservationsList = activeReservationsList.filter(r => r.id !== reservationId);
      renderActiveReservations();
      showToast('Réservation annulée et enregistrée en base.', 'info');
    } catch (err) {
      console.error('cancelReservation error:', err);
      showToast('❌ Impossible d\'annuler la réservation : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    }
  }

  // ═══════════════════════════════════════════════════════
  //  PANEL 2: HISTORIQUE PAR JOUR / SEMAINE / MOIS / ANNÉE
  // ═══════════════════════════════════════════════════════
  async function loadHistory(period) {
    currentHistoryPeriod = period || 'today';
    ['today', 'week', 'month', 'year'].forEach(p => {
      const btn = document.getElementById('hist-filter-' + p);
      if (btn) btn.classList.toggle('active', p === currentHistoryPeriod);
    });

    const list = document.getElementById('history-list');
    if (!list) return;

    list.innerHTML = '<div style="text-align:center; padding:20px; color:var(--text-muted);"><span class="pa-spinner"></span> Chargement de l\'historique...</div>';

    try {
      const { start, end } = getDateRange(currentHistoryPeriod);
      const { data, error } = await supabase.from('responses')
        .select('id, reservation_code, status, medicines_status, collected_at, created_at')
        .eq('pharmacy_id', currentPharmacy.id)
        .gte('created_at', start)
        .lte('created_at', end)
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) throw error;

      if (!data || data.length === 0) {
        list.innerHTML = `
          <div class="empty-state" style="padding:40px 20px; text-align:center;">
            <div style="font-size:36px; margin-bottom:8px;">📜</div>
            <div style="font-size:14px; font-weight:700; color:#fff;">Aucun historique pour cette période</div>
            <div style="font-size:12px; color:var(--text-muted); margin-top:4px;">Les demandes traitées apparaîtront ici.</div>
          </div>
        `;
        return;
      }

      list.innerHTML = `
        <div class="pharm-table-wrap">
          <table class="pharm-table">
            <thead>
              <tr>
                <th>Date / Heure</th>
                <th>Code Client</th>
                <th>Médicaments &amp; Statuts</th>
                <th>Résultat</th>
              </tr>
            </thead>
            <tbody>
              ${data.map(item => {
                const dateStr = new Date(item.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
                const meds = item.medicines_status || {};
                const medsSummary = Object.entries(meds).map(([m, s]) => {
                  const color = s.includes('stock') ? '#34d399' : '#f87171';
                  return `<span style="color:${color}; font-size:11.5px;">• ${escapeHtml(m)}</span>`;
                }).join('<br>');

                const isDelivered = !!item.collected_at;
                const resultBadge = isDelivered
                  ? '<span class="chip chip--green">Délivré</span>'
                  : item.status === 'out_of_stock'
                  ? '<span class="chip chip--red">Rupture</span>'
                  : '<span class="chip chip--gold">Répondu</span>';

                return `
                  <tr>
                    <td style="white-space:nowrap; font-size:12px;">${dateStr}</td>
                    <td style="font-family:monospace; font-weight:800; color:#fbbf24;">${escapeHtml(item.reservation_code || 'PG-ARCHIVE')}</td>
                    <td>${medsSummary || '—'}</td>
                    <td>${resultBadge}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      console.warn('History fetch error:', err);
      list.innerHTML = '<div style="padding:20px; text-align:center; color:#fca5a5;">⚠️ Impossible de charger l\'historique. Vérifiez votre connexion et réessayez.</div>';
    }
  }

  // ═══════════════════════════════════════════════════════
  //  PANEL 3: DÉLÉGUÉS MÉDICAUX (PROMOTIONS & VISITES)
  // ═══════════════════════════════════════════════════════
  async function loadDelegateInteractions() {
    if (!currentPharmacy) return;
    await Promise.allSettled([
      loadReceivedPromotions(),
      loadReceivedVisits(),
      loadMyStockAlerts()
    ]);
  }

  async function loadMyStockAlerts() {
    const container = document.getElementById('delegate-alerts-tracking-list');
    if (!container || !currentPharmacy) return;
    try {
      const { data: rows, error } = await supabase
        .from('stock_alerts')
        .select('id, product_name, urgency, message, radius, is_resolved, created_at')
        .eq('pharmacy_id', currentPharmacy.id)
        .order('created_at', { ascending: false })
        .limit(30);
      if (error) throw error;
      if (!rows || rows.length === 0) {
        container.innerHTML = '<div class="empty-state" style="padding:24px 16px; text-align:center; color:var(--text-muted);">Aucune alerte rupture diffusée pour le moment. Utilisez « Signaler une rupture » depuis votre stock.</div>';
        return;
      }
      container.innerHTML = rows.map((a) => {
        const isRes = Boolean(a.is_resolved);
        const urgColor = a.urgency === 'critical' ? '#f87171' : (a.urgency === 'urgent' ? '#fbbf24' : '#38bdf8');
        const urgLabel = a.urgency === 'critical' ? '🚨 Critique' : (a.urgency === 'urgent' ? '⚠️ Urgent' : 'ℹ️ Normal');
        return `
          <div class="pharm-card" style="margin-bottom:10px; border-color:${isRes ? 'rgba(148,163,184,0.22)' : 'rgba(245,158,11,0.4)'}; opacity:${isRes ? '0.72' : '1'};">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
              <div>
                <div style="font-weight:800; font-size:14px; color:#fff;">💊 ${escapeHtml(a.product_name)}</div>
                <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">
                  <span style="color:${urgColor}; font-weight:700;">${urgLabel}</span> · Rayon ${Number(a.radius || 15)} km · ${escapeHtml(new Date(a.created_at || Date.now()).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }))}
                </div>
                ${a.message ? `<div style="font-size:12px; color:#cbd5e1; margin-top:5px;">${escapeHtml(a.message)}</div>` : ''}
              </div>
              <div style="display:flex; align-items:center; gap:6px;">
                ${isRes
                  ? '<span class="chip chip--green" style="font-size:11px;">✓ Résolue</span>'
                  : `<button type="button" class="btn btn--sm btn--primary" data-ph-action="resolve-stock-alert" data-alert-id="${escapeHtml(a.id)}" style="font-size:11.5px; font-weight:800;">✓ Marquer résolue</button>`}
              </div>
            </div>
          </div>
        `;
      }).join('');
    } catch (e) {
      console.error('loadMyStockAlerts error:', e);
      container.innerHTML = '<div style="padding:18px; text-align:center; color:#fca5a5;">⚠️ Impossible de charger vos alertes ruptures.</div>';
    }
  }

  async function resolveStockAlert(alertId) {
    if (!currentPharmacy || !alertId) return;
    try {
      const { error } = await supabase
        .from('stock_alerts')
        .update({ is_resolved: true })
        .eq('id', alertId)
        .eq('pharmacy_id', currentPharmacy.id);
      if (error) throw error;
      showToast('✅ Alerte rupture marquée comme résolue.', 'success');
      loadMyStockAlerts();
    } catch (e) {
      showToast('❌ Impossible de clôturer l\'alerte : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function loadReceivedPromotions() {
    const container = document.getElementById('delegate-promos-list');
    if (!container || !currentPharmacy) return;

    try {
      const { data: targets, error } = await supabase
        .from('promotion_targets')
        .select('id, status, sent_at, delegate_promotions(id, delegate_id, product_name, lab_name, description, document_url)')
        .eq('pharmacy_id', currentPharmacy.id)
        .order('sent_at', { ascending: false })
        .limit(50);

      if (error) throw error;

      if (!targets || targets.length === 0) {
        container.innerHTML = '<div class="empty-state" style="padding:28px 16px; text-align:center; color:var(--text-muted);">Aucune offre promotionnelle reçue pour le moment.</div>';
        return;
      }

      const delegateIds = [...new Set(targets.map(t => t.delegate_promotions && t.delegate_promotions.delegate_id).filter(Boolean))];
      const delegateProfiles = {};
      if (delegateIds.length > 0) {
        const { data: delegatesData } = await supabase.rpc('get_partner_delegates_info', { p_delegate_ids: delegateIds });
        (Array.isArray(delegatesData) ? delegatesData : []).forEach(d => { delegateProfiles[d.id] = d; });
      }

      container.innerHTML = targets.map(t => {
        const promo = t.delegate_promotions || {};
        const isInterested = t.status === 'interested';
        const isIgnored = t.status === 'ignored';
        const delId = promo.delegate_id || '';
        const del = delegateProfiles[delId] || {};
        const delName = (del.first_name || del.last_name) ? `${del.first_name || ''} ${del.last_name || ''}`.trim() : 'Délégué Médical';
        const delCard = del.pro_card_number || 'Non renseigné';
        const isDelVerified = !!(del.is_verified || del.verification_status === 'verified');
        const delAvatar = del.avatar_url || '';
        const safeDocUrl = (promo.document_url && /^https?:\/\//i.test(String(promo.document_url))) ? escapeHtml(promo.document_url) : '';
        const avatarMarkup = (typeof PGConnect !== 'undefined')
          ? PGConnect.avatarHtml({ url: delAvatar, name: delName, size: 42, variant: 'delegate' })
          : '<div style="width:40px; height:40px; border-radius:50%; background:#b45309; display:flex; align-items:center; justify-content:center; font-weight:800; color:#fff;">💼</div>';

        return `
          <div class="pharm-card" style="margin-bottom:12px; border-color:rgba(251,191,36,0.3); background: rgba(15, 23, 42, 0.85);">
            <div style="display:flex; justify-content:space-between; align-items:center; padding-bottom:10px; margin-bottom:10px; border-bottom:1px solid rgba(255,255,255,0.07); gap:8px; flex-wrap:wrap;">
              <button type="button" class="pg-who" data-ph-action="open-delegate-chat" data-del-id="${escapeHtml(delId)}" data-del-name="${escapeHtml(delName)}" data-del-lab="${escapeHtml(promo.lab_name || 'Partenaire')}" data-del-phone="${escapeHtml(del.phone || '')}" data-del-wa="${escapeHtml(del.whatsapp || del.phone || '')}" data-del-code="${escapeHtml(delCard)}" data-del-avatar="${escapeHtml(delAvatar)}" title="Voir le profil du délégué et l'historique complet">
                ${avatarMarkup}
                <div>
                  <span class="pg-who__name">💼 ${escapeHtml(delName)} ${isDelVerified ? '<span style="color:#10b981; font-size:11px;">✔️ Vérifié</span>' : '<span style="color:#fbbf24; font-size:11px;">⏳ Non vérifié</span>'}</span>
                  <span class="pg-who__sub">Laboratoire : ${escapeHtml(promo.lab_name || 'Partenaire')} · Matricule : ${escapeHtml(delCard)}</span>
                </div>
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="open-delegate-chat" data-del-id="${escapeHtml(delId)}" data-del-name="${escapeHtml(delName)}" data-del-lab="${escapeHtml(promo.lab_name || 'Partenaire')}" data-del-phone="${escapeHtml(del.phone || '')}" data-del-wa="${escapeHtml(del.whatsapp || del.phone || '')}" data-del-code="${escapeHtml(delCard)}" data-del-avatar="${escapeHtml(delAvatar)}" style="background:rgba(251,191,36,0.14); color:#fbbf24; border:1px solid rgba(251,191,36,0.4); font-weight:800; font-size:11.5px;">
                💬 Échanges &amp; Profil
              </button>
            </div>

            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px;">
              <div>
                <div style="font-weight:800; font-size:15px; color:#fff;">🎁 ${escapeHtml(promo.product_name || 'Offre Délégué')}</div>
                <div style="font-size:12px; color:#fbbf24; margin-top:2px;">🏭 Laboratoire : ${escapeHtml(promo.lab_name || 'Non précisé')}</div>
              </div>
              <span class="chip ${isInterested ? 'chip--green' : isIgnored ? 'chip--gray' : 'chip--gold'}" style="font-size:11px;">
                ${isInterested ? '✅ Intéressé' : isIgnored ? '❌ Ignorée' : '📨 Nouvelle Offre'}
              </span>
            </div>
            <p style="font-size:12.5px; color:var(--text-secondary); margin-bottom:10px; line-height:1.5;">
              ${escapeHtml(promo.description || '')}
            </p>
            ${safeDocUrl ? `<a href="${safeDocUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block; font-size:12px; color:#34d399; margin-bottom:10px;">📎 Consulter le document PDF</a><br>` : ''}
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn--sm" data-ph-action="respond-promo" data-target-id="${escapeHtml(t.id)}" data-status="interested" style="background:${isInterested ? '#10b981' : 'rgba(16,185,129,0.15)'}; color:${isInterested ? '#fff' : '#10b981'}; border:1px solid #10b981; font-weight:800;">
                ✅ Intéressé
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="respond-promo" data-target-id="${escapeHtml(t.id)}" data-status="ignored" style="background:${isIgnored ? '#4b5563' : 'rgba(255,255,255,0.05)'}; color:${isIgnored ? '#fff' : 'var(--text-muted)'}; border:1px solid rgba(255,255,255,0.1);">
                ❌ Ignorée
              </button>
              ${del.phone ? `<a href="tel:${escapeHtml(String(del.phone).replace(/[^\d+]/g, ''))}" class="btn btn--sm" style="background:rgba(255,255,255,0.05); color:#fff; text-decoration:none;">📞 Appeler</a>` : ''}
            </div>
          </div>
        `;
      }).join('');
    } catch (err) {
      console.error('Promos error:', err);
      container.innerHTML = '<div style="padding:18px; text-align:center; color:#fca5a5;">⚠️ Impossible de charger les promotions.</div>';
    }
  }

  async function respondToPromotion(targetId, status) {
    if (!currentPharmacy || !targetId) return;
    try {
      const { error } = await supabase.from('promotion_targets')
        .update({ status: status, responded_at: new Date().toISOString() })
        .eq('id', targetId)
        .eq('pharmacy_id', currentPharmacy.id);
      if (error) throw error;
      showToast(`✅ Statut promotion enregistré : ${status === 'interested' ? 'Intéressé' : 'Ignorée'}`, 'success');
      loadReceivedPromotions();
    } catch (e) {
      console.error('respondToPromotion error:', e);
      showToast('❌ Impossible d\'enregistrer votre réponse : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function loadReceivedVisits() {
    const container = document.getElementById('delegate-visits-list');
    if (!container || !currentPharmacy) return;

    try {
      const { data: visits, error } = await supabase
        .from('visit_requests')
        .select('id, delegate_id, proposed_date, purpose, status, created_at')
        .eq('pharmacy_id', currentPharmacy.id)
        .order('created_at', { ascending: false })
        .limit(50);

      if (error) throw error;

      const delBadge = document.getElementById('space-badge-delegates') || document.getElementById('badge-space-delegates');
      const pendingCount = (visits || []).filter(v => v.status === 'pending').length;
      if (delBadge) {
        delBadge.textContent = String(pendingCount);
        delBadge.style.display = pendingCount > 0 ? '' : 'none';
      }

      if (!visits || visits.length === 0) {
        container.innerHTML = '<div class="empty-state" style="padding:28px 16px; text-align:center; color:var(--text-muted);">Aucune demande de visite médicale reçue pour le moment.</div>';
        return;
      }

      const delIds = [...new Set(visits.map(v => v.delegate_id).filter(Boolean))];
      const delMap = {};
      if (delIds.length > 0) {
        const { data: dels } = await supabase.rpc('get_partner_delegates_info', { p_delegate_ids: delIds });
        (Array.isArray(dels) ? dels : []).forEach(d => { delMap[d.id] = d; });
      }

      container.innerHTML = visits.map(v => {
        const del = delMap[v.delegate_id] || {};
        const delName = (del.first_name || del.last_name) ? `${del.first_name || ''} ${del.last_name || ''}`.trim() : 'Délégué Médical';
        const delCard = del.pro_card_number || 'Non renseigné';
        const isDelVerified = !!(del.is_verified || del.verification_status === 'verified');
        const dateStr = v.proposed_date ? new Date(v.proposed_date).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Non précisée';
        const isConfirmed = v.status === 'confirmed';
        const isRescheduled = v.status === 'rescheduled';
        const isCancelled = v.status === 'cancelled';

        return `
          <div class="pharm-card" style="margin-bottom:12px; border-color:rgba(52,211,153,0.25);">
            <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:8px; flex-wrap:wrap; gap:8px;">
              <div>
                <div style="font-weight:800; font-size:14.5px; color:#fff;">🤝 ${escapeHtml(delName)} ${isDelVerified ? '<span style="color:#10b981; font-size:11px;">✔️ Vérifié</span>' : '<span style="color:#fbbf24; font-size:11px;">⏳ Non vérifié</span>'} · <span style="color:#fbbf24;">${escapeHtml(delCard)}</span></div>
                <div style="font-size:12.5px; color:#34d399; margin-top:2px;">📅 Date sollicitée : ${escapeHtml(dateStr)}</div>
              </div>
              <span class="chip ${isConfirmed ? 'chip--green' : isRescheduled ? 'chip--blue' : isCancelled ? 'chip--red' : 'chip--gold'}" style="font-size:11px;">
                ${isConfirmed ? '✅ Confirmée' : isRescheduled ? '🔄 Date Proposée' : isCancelled ? '❌ Rejetée' : '⏳ En attente'}
              </span>
            </div>
            <p style="font-size:12.5px; color:var(--text-secondary); margin-bottom:10px;">
              <strong>Motif :</strong> ${escapeHtml(v.purpose || 'Visite médicale')}
            </p>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn--sm" data-ph-action="respond-visit" data-visit-id="${escapeHtml(v.id)}" data-status="confirmed" style="background:linear-gradient(135deg, #10b981, #059669); color:#fff; font-weight:800;">
                ✅ Confirmer
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="open-reschedule" data-visit-id="${escapeHtml(v.id)}" data-date="${escapeHtml(v.proposed_date || '')}" style="background:rgba(251,191,36,0.15); color:#fbbf24; border:1px solid rgba(251,191,36,0.4); font-weight:800;">
                🔄 Modifier Jour &amp; Heure
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="respond-visit" data-visit-id="${escapeHtml(v.id)}" data-status="cancelled" style="background:rgba(239,68,68,0.15); color:#f87171; border:1px solid rgba(239,68,68,0.35);">
                ❌ Rejeter
              </button>
              <button type="button" class="btn btn--sm" data-ph-action="open-delegate-chat" data-del-id="${escapeHtml(v.delegate_id || '')}" data-del-name="${escapeHtml(delName)}" data-del-lab="Visite médicale" data-del-phone="${escapeHtml(del.phone || '')}" data-del-wa="${escapeHtml(del.whatsapp || del.phone || '')}" data-del-code="${escapeHtml(delCard)}" data-del-avatar="${escapeHtml(del.avatar_url || '')}" style="background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid rgba(59,130,246,0.4); font-weight:800;">
                💬 Contacter
              </button>
            </div>
          </div>
        `;
      }).join('');
    } catch (e) {
      console.error('Visits error:', e);
      container.innerHTML = '<div style="padding:18px; text-align:center; color:#fca5a5;">⚠️ Impossible de charger les demandes de visite.</div>';
    }
  }

  async function respondToVisit(visitId, status) {
    if (!currentPharmacy || !visitId) return;
    try {
      const { error } = await supabase.from('visit_requests')
        .update({ status })
        .eq('id', visitId)
        .eq('pharmacy_id', currentPharmacy.id);
      if (error) throw error;
      showToast(`✅ Visite ${status === 'confirmed' ? 'confirmée' : 'rejetée'} et enregistrée.`, 'success');
      loadReceivedVisits();
    } catch (e) {
      console.error('respondToVisit error:', e);
      showToast('❌ Impossible de mettre à jour la visite : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  function openRescheduleVisit(visitId, currentDate) {
    const modal = document.getElementById('reschedule-visit-modal');
    if (!modal) return;
    document.getElementById('reschedule-visit-id').value = visitId;
    const d = currentDate ? new Date(currentDate) : new Date(Date.now() + 24 * 3600000);
    if (!isNaN(d.getTime())) {
      const yyyy = d.getFullYear();
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      document.getElementById('reschedule-visit-date').value = `${yyyy}-${mm}-${dd}`;
      document.getElementById('reschedule-visit-time').value = `${hh}:${mi}`;
    }
    modal.classList.add('active');
  }

  async function submitRescheduleVisit() {
    if (!currentPharmacy) return;
    const visitId = document.getElementById('reschedule-visit-id')?.value;
    const dateVal = document.getElementById('reschedule-visit-date')?.value;
    const timeVal = document.getElementById('reschedule-visit-time')?.value;

    if (!visitId || !dateVal || !timeVal) {
      showToast('Veuillez indiquer la nouvelle date et la nouvelle heure', 'error');
      return;
    }

    const parsed = new Date(dateVal + 'T' + timeVal + ':00');
    if (isNaN(parsed.getTime()) || parsed.getTime() < Date.now() - 60000) {
      showToast('Veuillez choisir une date et une heure futures.', 'error');
      return;
    }

    try {
      const { error } = await supabase.from('visit_requests')
        .update({ status: 'rescheduled', proposed_date: parsed.toISOString() })
        .eq('id', visitId)
        .eq('pharmacy_id', currentPharmacy.id);
      if (error) throw error;

      showToast('✅ Contre-proposition de visite transmise au délégué !', 'success');
      const modal = document.getElementById('reschedule-visit-modal');
      if (modal) modal.classList.remove('active');
      loadReceivedVisits();
    } catch (e) {
      console.error('submitRescheduleVisit error:', e);
      showToast('❌ Impossible de replanifier la visite : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }


  // ── Open Delegate Profile Sheet & Full Exchange Timeline (WhatsApp style) ──
  async function openDelegateChat(delegateId, delegateName, labName, phone, whatsapp, cardNum, avatarUrl) {
    if (typeof PGConnect === 'undefined' || !currentPharmacy) return;
    if (!delegateId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(delegateId))) {
      showToast('⚠️ Identifiant du délégué indisponible pour ouvrir la messagerie.', 'warning');
      return;
    }

    // Fetch past promotions and visits with this delegate
    let events = [];
    try {
      const { data: promos } = await supabase
        .from('promotion_targets')
        .select('id, status, sent_at, delegate_promotions(id, delegate_id, product_name, lab_name, description)')
        .eq('pharmacy_id', currentPharmacy.id);

      (promos || []).forEach(pr => {
        const p = pr.delegate_promotions || {};
        if (p.delegate_id === delegateId) {
          const statusLabel = pr.status === 'interested' ? 'Intéressé' : pr.status === 'ignored' ? 'Ignorée' : 'Offre reçue';
          events.push({
            at: pr.sent_at || pr.created_at,
            icon: '🎁',
            title: `Offre : ${p.product_name || 'Produit'} (${p.lab_name || labName})`,
            text: p.description || 'Offre et remises proposées à votre officine.',
            status: statusLabel,
            tone: pr.status === 'interested' ? 'green' : pr.status === 'ignored' ? 'red' : 'gold',
            side: 'theirs'
          });
        }
      });

      const { data: visits } = await supabase
        .from('visit_requests')
        .select('id, proposed_date, purpose, status, created_at')
        .eq('pharmacy_id', currentPharmacy.id)
        .eq('delegate_id', delegateId);

      (visits || []).forEach(v => {
        const st = v.status === 'confirmed' ? 'Confirmée' : v.status === 'rescheduled' ? 'Date proposée' : v.status === 'cancelled' ? 'Rejetée' : 'En attente';
        events.push({
          at: v.proposed_date || v.created_at,
          icon: '🤝',
          title: 'Demande de visite médicale',
          text: `Motif : ${v.purpose || 'Présentation de gamme'}. Date : ${new Date(v.proposed_date).toLocaleString('fr-FR')}`,
          status: st,
          tone: v.status === 'confirmed' ? 'green' : v.status === 'cancelled' ? 'red' : 'gold',
          side: 'theirs'
        });
      });
    } catch (e) {
      console.warn('History fetch error:', e);
    }

    const safeCard = cardNum && cardNum !== 'Non renseigné' ? cardNum : 'Matricule non renseigné';
    PGConnect.openConversation({
      myRole: 'pharmacy',
      pharmacyId: currentPharmacy.id,
      delegateId: delegateId,
      contact: {
        name: delegateName || 'Délégué Médical',
        subtitle: `Laboratoire : ${labName || 'Partenaire Officine'} • ${safeCard}`,
        avatarUrl: avatarUrl || '',
        variant: 'delegate',
        chips: [labName || 'Laboratoire Partenaire', 'Délégué Médical'],
        phone: phone || '',
        whatsapp: whatsapp || phone || '',
        details: [
          { label: 'Nom', value: delegateName || 'Délégué Médical' },
          { label: 'Laboratoire', value: labName || 'Non renseigné' },
          { label: 'Carte Pro', value: safeCard },
          { label: 'Téléphone', value: phone || 'Non renseigné' },
          { label: 'WhatsApp', value: whatsapp || phone || 'Non renseigné' }
        ]
      },
      events: events,
      stats: [
        { label: 'Promos reçues', value: events.filter(e => e.icon === '🎁').length },
        { label: 'Visites', value: events.filter(e => e.icon === '🤝').length },
        { label: 'Statut', value: 'Partenaire' }
      ]
    });
  }

  // ═══════════════════════════════════════════════════════
  //  PANEL 4: STATISTIQUES (4 BOUTONS SPÉCIFIQUES)
  // ═══════════════════════════════════════════════════════
  function showStatSubSection(type) {
    currentStatSubSection = type;
    const types = ['requests', 'accepted', 'promos', 'visits'];

    types.forEach(t => {
      const btn = document.getElementById('btn-stat-' + t);
      const sub = document.getElementById('stat-sub-' + t);
      if (btn) btn.classList.toggle('active', t === type);
      if (sub) sub.style.display = (t === type) ? 'block' : 'none';
    });
  }

  let lastStatsCache = null;

  async function loadAllStatistics() {
    if (!currentPharmacy) return null;
    try {
      const { data, error } = await supabase.rpc('pharmacy_get_stats');
      if (error) throw error;
      if (!data || !data.ok) return null;
      lastStatsCache = data;

      const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val); };
      setTxt('stat-total-received', data.total_responded || 0);
      setTxt('stat-positive-responses', data.total_positive || 0);
      setTxt('stat-total-arrived', data.total_arrived || 0);
      setTxt('stat-conversion-rate', (data.conversion_rate || 0) + '%');

      renderTopMeds(currentTopMedsPeriod, data.top_medicines || []);
      renderMissingStockMeds(data.top_ruptures || []);
      return data;
    } catch (e) {
      console.error('loadAllStatistics error:', e);
      return null;
    }
  }

  function renderTopMeds(period, listOverride) {
    currentTopMedsPeriod = period || 'today';
    ['today', 'week', 'month', 'year'].forEach(p => {
      const btn = document.getElementById('btn-top-' + p);
      if (btn) btn.classList.toggle('active', p === currentTopMedsPeriod);
    });

    const container = document.getElementById('stat-top-meds-container');
    if (!container) return;

    const topList = Array.isArray(listOverride) ? listOverride : ((lastStatsCache && lastStatsCache.top_medicines) || []);
    if (topList.length === 0) {
      container.innerHTML = '<div style="padding:16px; text-align:center; color:var(--text-muted); font-size:12.5px;">Aucune donnée de demande enregistrée sur les 30 derniers jours.</div>';
      return;
    }

    const maxCnt = Math.max(1, Number(topList[0].count) || 1);
    container.innerHTML = topList.map((item, idx) => {
      const cnt = Number(item.count) || 0;
      const pct = Math.min(100, Math.round((cnt / maxCnt) * 100));
      return `
        <div style="margin-bottom:8px;">
          <div style="display:flex; justify-content:space-between; font-size:12.5px; font-weight:700; margin-bottom:3px;">
            <span style="color:#fff;">#${idx + 1} 💊 ${escapeHtml(item.name)}</span>
            <span style="color:#fbbf24;">${cnt} demande(s)</span>
          </div>
          <div style="width:100%; height:6px; background:rgba(255,255,255,0.06); border-radius:3px; overflow:hidden;">
            <div style="width:${pct}%; height:100%; background:linear-gradient(90deg, #10b981, #fbbf24); border-radius:3px;"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderMissingStockMeds(listOverride) {
    const container = document.getElementById('stat-missing-stock-container');
    if (!container) return;

    const missingList = Array.isArray(listOverride) ? listOverride : ((lastStatsCache && lastStatsCache.top_ruptures) || []);
    if (missingList.length === 0) {
      container.innerHTML = '<div style="padding:14px; text-align:center; color:var(--text-muted); font-size:12.5px;">Aucune rupture signalée sur les réponses des 30 derniers jours.</div>';
      return;
    }

    container.innerHTML = `
      <div class="pharm-table-wrap">
        <table class="pharm-table">
          <thead>
            <tr>
              <th>Produit en Rupture</th>
              <th>Signalements (30j)</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${missingList.map(m => `
              <tr>
                <td style="color:#f87171; font-weight:700;">⚠️ ${escapeHtml(m.name)}</td>
                <td style="font-weight:800; color:#fff;">${Number(m.count) || 0} demande(s)</td>
                <td>
                  <button type="button" class="btn btn--sm" data-ph-action="prefill-rupture" data-prod-id="${escapeHtml(m.name)}" style="background:rgba(251,191,36,0.15); color:#fbbf24; border:1px solid rgba(251,191,36,0.4);">
                    Diffuser Alerte
                  </button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  // ═══════════════════════════════════════════════════════
  //  REAL-TIME SUBSCRIPTIONS & TIMERS
  // ═══════════════════════════════════════════════════════
  function pushBellNotif(n) {
    if (window.PharmDash && typeof window.PharmDash.pushNotification === 'function') {
      window.PharmDash.pushNotification(n);
    }
  }

  function subscribeToRealTimeRequests() {
    if (!currentPharmacy) return;
    if (realtimeChannel) { try { supabase.removeChannel(realtimeChannel); } catch (e) {} realtimeChannel = null; }

    realtimeChannel = supabase
      .channel('pharmacy_requests_' + currentPharmacy.id)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'requests' }, async () => {
        if (!currentPharmacy) return;
        const prevIds = new Set(activeRequests.map(r => r.id));
        await loadActiveRequests();
        const newlyAdded = activeRequests.find(r => !prevIds.has(r.id));
        if (newlyAdded) {
          showToast('🔔 Nouvelle demande patient dans votre secteur !', 'info');
          const medCount = Array.isArray(newlyAdded.medicines) ? newlyAdded.medicines.length : 1;
          playNotificationSound(
            'Nouvelle demande patient',
            `Une demande (${medCount} médicament(s)) attend votre réponse dans votre secteur.`
          );
          pushBellNotif({
            type: 'patient',
            title: '🔍 Nouvelle recherche patient',
            desc: `${medCount} médicament(s) recherché(s) dans votre secteur`,
            space: 'clients',
            subtab: 'requests',
            targetId: 'active-requests'
          });
        }
      })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'requests' }, (payload) => {
        const idx = activeRequests.findIndex(r => r.id === payload.new.id);
        if (idx >= 0 && payload.new.status !== 'pending') {
          activeRequests.splice(idx, 1);
          renderActiveRequests();
        }
      })
      .subscribe();
  }

  function subscribeToReservations() {
    if (!currentPharmacy) return;
    if (reservationChannel) { try { supabase.removeChannel(reservationChannel); } catch (e) {} reservationChannel = null; }
    reservationChannel = supabase
      .channel('pharmacy_reservations_' + currentPharmacy.id)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'reservations', filter: `pharmacy_id=eq.${currentPharmacy.id}` }, (payload) => {
        const row = (payload && payload.new) || {};
        showToast('🔔 Nouvelle réservation patient (60 min) reçue !', 'info');
        playNotificationSound('Nouvelle réservation (60 min)', 'Un patient vient de réserver ses médicaments dans votre officine.');
        pushBellNotif({
          type: 'reservation',
          title: `🎟️ Réservation ${row.reservation_code || '(60 min)'}`,
          desc: Array.isArray(row.medicines) ? row.medicines.slice(0, 3).join(', ') : 'Un patient arrive au comptoir',
          space: 'clients',
          subtab: 'reservations',
          targetId: 'reservations-active-container'
        });
        loadActiveReservations();
      })
      .subscribe();
  }

  function subscribeToDelegateVisitsAndPromos() {
    if (!currentPharmacy) return;
    if (delegateChannel) { try { supabase.removeChannel(delegateChannel); } catch (e) {} delegateChannel = null; }
    try {
      delegateChannel = supabase
        .channel('pharmacy_delegates_' + currentPharmacy.id)
        .on('postgres_changes', {
          event: '*', schema: 'public', table: 'visit_requests',
          filter: 'pharmacy_id=eq.' + currentPharmacy.id
        }, async (payload) => {
          await loadReceivedVisits();
          if (payload.eventType === 'INSERT') {
            showToast('🔔 Nouvelle demande de visite d\'un délégué médical !', 'info');
            playNotificationSound('Demande de visite délégué', 'Nouvelle sollicitation de visite médicale.');
            pushBellNotif({
              type: 'delegate',
              title: '🤝 Nouvelle demande de visite délégué',
              desc: (payload.new && payload.new.purpose) || 'Consultez l\'onglet Visites',
              space: 'delegates',
              subtab: 'visits',
              targetId: 'delegate-visits-list'
            });
          }
        })
        .on('postgres_changes', {
          event: '*', schema: 'public', table: 'promotion_targets',
          filter: 'pharmacy_id=eq.' + currentPharmacy.id
        }, async (payload) => {
          await loadReceivedPromotions();
          if (payload.eventType === 'INSERT') {
            showToast('📢 Nouvelle promotion reçue d\'un laboratoire !', 'info');
            playNotificationSound('Nouvelle promotion laboratoire', 'Consultez l\'onglet Délégués Médicaux.');
            pushBellNotif({
              type: 'delegate',
              title: '🎁 Nouvelle offre promotionnelle labo',
              desc: 'Consultez l\'onglet Promotions Délégués',
              space: 'delegates',
              subtab: 'promos',
              targetId: 'delegate-promos-list'
            });
          }
        })
        .subscribe();
    } catch (e) {}
  }

  function subscribeToB2BWholesalerUpdates() {
    if (!currentPharmacy || typeof supabase.channel !== 'function') return;
    if (stockAlertChannel) { try { supabase.removeChannel(stockAlertChannel); } catch (e) {} stockAlertChannel = null; }
    try {
      const statusLabels = {
        confirmed: 'confirmée par le grossiste',
        preparing: 'en cours de préparation',
        shipped: 'expédiée vers votre officine',
        delivered: 'marquée livrée',
        rejected: 'rejetée par le grossiste',
        cancelled: 'annulée'
      };
      stockAlertChannel = supabase
        .channel('pharmacy_b2b_' + currentPharmacy.id)
        .on('postgres_changes', {
          event: 'UPDATE', schema: 'public', table: 'wholesaler_orders',
          filter: 'pharmacy_id=eq.' + currentPharmacy.id
        }, (payload) => {
          const ord = (payload && payload.new) || {};
          const stText = statusLabels[ord.status] || ord.status || 'mise à jour';
          const title = `🏭 Commande ${ord.order_code || 'B2B'} ${stText}`;
          showToast(title, ord.status === 'rejected' ? 'error' : 'success');
          if (window.PGNotify && PGNotify.alert) {
            PGNotify.alert(title, { body: `Suivi grossiste en direct (${ord.status || ''})`, tag: 'pg_wh_ord_' + (ord.id || Date.now()), url: '/pharmacien.html' });
          }
          pushBellNotif({
            type: 'wholesaler',
            title,
            desc: 'Mise à jour en temps réel de votre commande B2B',
            space: 'wholesalers',
            subtab: 'orders',
            targetId: 'pharm-wh-orders-container'
          });
          if (window.PharmDash && typeof window.PharmDash.loadPharmacyB2BOrders === 'function') {
            window.PharmDash.loadPharmacyB2BOrders();
          }
        })
        .on('postgres_changes', {
          event: 'INSERT', schema: 'public', table: 'wholesaler_campaigns'
        }, (payload) => {
          const c = (payload && payload.new) || {};
          const aud = String(c.target_audience || 'both').toLowerCase();
          if (aud === 'delegates') return;
          const title = `🚢 Nouvel arrivage B2B : ${c.title || 'Annonce grossiste'}`;
          showToast(title, 'info');
          pushBellNotif({
            type: 'wholesaler',
            title,
            desc: String(c.description || '').slice(0, 90),
            space: 'wholesalers',
            subtab: 'campaigns',
            targetId: 'pharm-wh-campaigns-container'
          });
          if (window.PharmDash && typeof window.PharmDash.loadWholesalerCampaignsForPharmacy === 'function') {
            window.PharmDash.loadWholesalerCampaignsForPharmacy();
          }
        })
        .subscribe();
    } catch (e) {}
  }

  let expirationCheckTimer = null;
  function startExpirationChecker() {
    if (expirationCheckTimer) clearInterval(expirationCheckTimer);
    expirationCheckTimer = setInterval(() => {
      if (document.hidden) return;
      const now = Date.now();
      let needResRerender = false;
      document.querySelectorAll('#reservations-active-container [data-res-expires]').forEach((card) => {
        const exp = Number(card.getAttribute('data-res-expires') || 0);
        const rem = Math.ceil((exp - now) / 60000);
        if (rem <= 0) {
          needResRerender = true;
        } else {
          const pill = card.querySelector('.countdown-pill');
          if (pill) pill.textContent = `⏱️ ${rem} min restantes`;
        }
      });
      if (needResRerender) renderActiveReservations();

      // Mettre à jour les délais d'expiration 2h des demandes patients actives
      let needReqRerender = false;
      document.querySelectorAll('#active-requests [data-expires-at]').forEach((card) => {
        const exp = new Date(card.getAttribute('data-expires-at') || 0).getTime();
        const rem = Math.floor((exp - now) / 60000);
        if (rem <= 0) {
          needReqRerender = true;
        } else {
          const badge = card.querySelector('.pharm-24h-badge');
          if (badge) badge.textContent = `⏳ Expire dans ${rem} min`;
        }
      });
      if (needReqRerender) renderActiveRequests();
    }, 15000);
  }

  // ═══════════════════════════════════════════════════════
  //  SETTINGS PANEL (AVEC GPS, VILLE & QUARTIER + ERREURS VÉRIFIÉES)
  // ═══════════════════════════════════════════════════════
  async function detectSettingsGps() {
    if (!navigator.geolocation) {
      showToast('❌ Géolocalisation non disponible sur cet appareil.', 'error');
      return;
    }
    const btn = document.getElementById('settings-detect-gps');
    setBtnLoading(btn, true, 'GPS...');
    try {
      let pos = null;
      if (window.PG && typeof PG.locate === 'function') {
        pos = await PG.locate({ desired: 25, coarseWait: 4500, maxWait: 18000 });
      } else {
        pos = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
            reject,
            { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
          );
        });
      }
      const lat = Number(pos.lat.toFixed(6));
      const lng = Number(pos.lng.toFixed(6));
      const elLat = document.getElementById('settings-lat');
      const elLng = document.getElementById('settings-lng');
      const elDisp = document.getElementById('settings-gps-display');
      if (elLat) elLat.value = String(lat);
      if (elLng) elLng.value = String(lng);
      let qSuffix = '';
      try {
        if (window.PG && typeof PG.reverse === 'function') {
          const info = await PG.reverse(lat, lng);
          if (info) {
            const elQ = document.getElementById('settings-quarter');
            if (elQ && !elQ.value.trim() && info.quarter) elQ.value = info.quarter;
            const elC = document.getElementById('settings-city');
            if (elC && !elC.value.trim() && info.city) elC.value = info.city;
            if (info.quarter || info.city) qSuffix = ` · ${info.quarter || info.city}`;
          }
        }
      } catch (e) {}
      if (elDisp) elDisp.value = `${lat}, ${lng} (±${Math.round(pos.accuracy || 0)} m)${qSuffix}`;
      showToast('📍 Position GPS capturée ! Cliquez sur Enregistrer pour valider.', 'success');
    } catch (err) {
      showToast('❌ Impossible de détecter la position GPS : ' + (err && err.message ? err.message : 'autorisation refusée'), 'error');
    } finally {
      setBtnLoading(btn, false);
    }
  }

  function initSettings() {
    if (typeof PGConnect !== 'undefined') {
      PGConnect.mountSupport('pharmacy-support-container', 'Espace Pharmacie');
    }
    if (settingsBound) return;
    settingsBound = true;

    const btnOpen = document.getElementById('settings-open');
    const btnClose = document.getElementById('settings-close');
    const panel = document.getElementById('settings-panel');
    const save = document.getElementById('settings-save');

    if (btnOpen) {
      btnOpen.addEventListener('click', (e) => {
        e.preventDefault();
        if (!currentPharmacy || !panel) return;
        const v = (id, val) => { const el = document.getElementById(id); if (el) el.value = val != null ? String(val) : ''; };
        v('settings-name', currentPharmacy.name);
        v('settings-address', currentPharmacy.address);
        v('settings-city', currentPharmacy.city);
        v('settings-quarter', currentPharmacy.quarter);
        v('settings-phone', currentPharmacy.phone);
        v('settings-whatsapp', currentPharmacy.whatsapp);
        v('settings-hours', currentPharmacy.hours || '08:00 - 21:00');
        v('settings-lat', currentPharmacy.lat || '');
        v('settings-lng', currentPharmacy.lng || '');
        v('settings-gps-display', (currentPharmacy.lat && currentPharmacy.lng) ? `${Number(currentPharmacy.lat).toFixed(5)}, ${Number(currentPharmacy.lng).toFixed(5)}` : 'Non définie');
        panel.style.display = 'block';
      });
    }

    if (btnClose) {
      btnClose.addEventListener('click', (e) => {
        e.preventDefault();
        if (panel) panel.style.display = 'none';
      });
    }

    if (save) {
      save.addEventListener('click', async () => {
        if (!currentPharmacy) return;
        const v = (id) => ((document.getElementById(id) || {}).value || '').trim();
        const updates = {
          name: v('settings-name'),
          address: v('settings-address'),
          city: v('settings-city') || currentPharmacy.city || null,
          quarter: v('settings-quarter') || currentPharmacy.quarter || null,
          phone: normalizeCmPhone(v('settings-phone')),
          whatsapp: v('settings-whatsapp') ? normalizeCmPhone(v('settings-whatsapp')) : null,
          hours: v('settings-hours') || '08:00 - 21:00'
        };
        const newLat = parseFloat(v('settings-lat'));
        const newLng = parseFloat(v('settings-lng'));
        if (isFinite(newLat) && isFinite(newLng)) {
          updates.lat = newLat;
          updates.lng = newLng;
        }
        if (!updates.name || !updates.address || !isValidCmPhone(updates.phone)) {
          showToast('Nom, adresse et téléphone valides requis', 'error');
          return;
        }
        setBtnLoading(save, true, 'Enregistrement...');
        try {
          const { error } = await supabase.from('pharmacies').update(updates).eq('id', currentPharmacy.id);
          if (error) throw error;
          Object.assign(currentPharmacy, updates);
          saveSession(currentPharmacy);
          const nameEl = document.getElementById('dash-pharmacy-name');
          if (nameEl) nameEl.textContent = currentPharmacy.name;
          showToast('✅ Profil et position de l\'officine mis à jour.', 'success');
          if (panel) panel.style.display = 'none';
        } catch (err) {
          console.error('Settings update error:', err);
          showToast('❌ Erreur lors de l\'enregistrement : ' + (err && err.message ? err.message : 'vérifiez votre connexion'), 'error');
        } finally {
          setBtnLoading(save, false);
        }
      });
    }
  }

  // ═══════════════════════════════════════════════════════
  //  PUBLIC INTERFACE (WINDOW.PHARMDASH — MERGE SÉCURISÉ)
  // ═══════════════════════════════════════════════════════
  window.PharmDash = Object.assign(window.PharmDash || {}, {
    clearSession,
    handleLogout,
    switchMainTab,
    toggleStatus: togglePharmacyStatus,
    showView: showAuthView,

    // Stock Hub & Alerte Rupture (source unique synchronisée)
    getStock,
    setStock,
    refreshStockFromSupabase: () => Promise.resolve(initStockDatabase()),
    openStockHub,
    closeStockHub,
    switchHubTab,
    filterStockProducts,
    toggleProductStock,
    updateProductPrice,
    lookupCatalogPrice,
    quickAddStockProduct,
    prepareStockAlert,
    sendStockAlert,

    // Universal Verification
    openUniversalVerification,
    verifyCodeUniversal,
    confirmPatientArrival,

    // Patient Requests & Responses
    loadActiveRequests,
    loadActiveReservations,
    selectMedStatus,
    prepareResponse,
    executeSendResponse,
    cancelReservation,

    // History Filters
    loadHistory,

    // Delegate Interactions
    loadDelegateInteractions,
    openDelegateChat,
    respondPromo: respondToPromotion,
    respondVisit: respondToVisit,
    openRescheduleVisit,
    submitRescheduleVisit,

    // Statistics (vraies données serveur)
    showStatSubSection,
    loadAllStatistics,
    getLastStats: () => lastStatsCache,
    renderTopMeds,
    renderMissingStockMeds,

    openPatientDmp: async () => {
      try {
        await window.PGLoadPatientDmp();
        if (window.PGPatientDMP && typeof PGPatientDMP.openProfessionalDmpViewer === 'function') {
          PGPatientDMP.openProfessionalDmpViewer('pharmacy', currentPharmacy ? currentPharmacy.name : 'Officine Pharma-Garde');
        }
      } catch (e) {
        showToast('❌ Impossible de charger le module Carnet Médical.', 'error');
      }
    },
    getCurrentPharmacy: () => currentPharmacy
  });

  // Auto-init on load
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
