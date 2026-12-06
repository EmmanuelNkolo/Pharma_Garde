/**
 * Pharma-Garde v26.0 — Delegate Dashboard Controller (Hardened)
 * Verified Supabase JWT auth, PASSWORD_RECOVERY, full logout & Realtime cleanup,
 * zero backdoors, zero fake data/charts/alerts/automations, 100% delegated events,
 * lazy-loaded Chart.js / html2pdf / reports / admin-portal with SRI SHA-384.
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
  let delegateRealtimeChannel = null;
  let userLat = null, userLng = null;
  let currentRadius = 5;
  let pharmaciesInRadius = [];
  let allPharmacies = [];
  let myPromotions = [];
  let allVisits = [];
  let allTargets = [];
  let loadedWholesalers = [];
  let loadedWholesalerCatalog = [];
  let loadedWholesalerCampaigns = [];
  let loadedStockAlerts = [];
  let currentPromoPeriod = 'all';
  let currentVisitPeriod = 'all';
  let activePanel = 'pharmacies';
  let statsChart = null;
  let chartRenderRequested = false;

  // Anti-double-click locks
  let isLoggingIn = false;
  let isRegistering = false;
  let isSavingPromo = false;
  let isSendingVisit = false;
  let isSavingSettings = false;

  const $ = (id) => document.getElementById(id);
  const $qa = (sel) => document.querySelectorAll(sel);
  const SESSION_KEY = 'pharmagarde_delegate_session';

  // ── Lazy script loader (Chart.js, html2pdf, reports, admin-portal) ──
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
    : loadScriptOnce(
        'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js',
        'sha384-Yv5O+t3uE3hunW8uyrbpPW3iw6/5/Y7HitWJBLgqfMoA36NogMmy+8wWZMpn3HWc'
      ));

  window.PGLoadChartJs = () => (window.Chart && window.PGCharts
    ? Promise.resolve(true)
    : loadScriptOnce(
        'https://cdn.jsdelivr.net/npm/chart.js@4.4.4/dist/chart.umd.min.js',
        'sha384-NrKB+u6Ts6AtkIhwPixiKTzgSKNblyhlk0Sohlgar9UHUBzai/sgnNNWWd291xqt'
      ).then(() => loadScriptOnce('js/shared/charts.js?v=31.0')));

  window.PGLoadReports = () => (window.PGReports
    ? Promise.resolve(true)
    : loadScriptOnce('js/shared/reports.js?v=31.0'));

  function loadAdminPortalOnDemand() {
    if (window.PGAdmin) return Promise.resolve(true);
    if (!document.querySelector('link[href*="admin-portal.css"]')) {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'css/admin-portal.css?v=31.0';
      document.head.appendChild(l);
    }
    return loadScriptOnce('js/shared/admin-portal.js?v=31.0');
  }

  try {
    if (sessionStorage.getItem('pharmagarde_super_admin_session') || sessionStorage.getItem('pharmagarde_admin_session_v13') || /[?&]admin=1\b/.test(window.location.search)) {
      loadAdminPortalOnDemand().catch(() => {});
    }
  } catch (e) {}

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && (e.key === 'A' || e.key === 'a')) {
      loadAdminPortalOnDemand()
        .then(() => {
          if (!window.PGAdmin) return;
          if (PGAdmin.isAdmin && PGAdmin.isAdmin() && PGAdmin.openConsoleModal) PGAdmin.openConsoleModal();
          else if (PGAdmin.openUnlockModal) PGAdmin.openUnlockModal(PGAdmin.openConsoleModal);
        })
        .catch(() => {});
    }
  });

  // ═══════════════════════════════════════════════════════
  //  INITIALIZATION (Verified JWT Session Only)
  // ═══════════════════════════════════════════════════════
  async function init() {
    bindLoginTabs();
    bindEvents();
    bindDelegatedActions();
    bindKeyboardAccessibility();

    // Listen for Supabase PASSWORD_RECOVERY link return
    let isRecoveryFlow = false;
    try {
      const hashStr = String(window.location.hash || '');
      const searchStr = String(window.location.search || '');
      if (/[?&]reset=true\b/i.test(searchStr) || /type=recovery/i.test(hashStr)) {
        isRecoveryFlow = true;
      }
      if (typeof supabase !== 'undefined' && supabase.auth && typeof supabase.auth.onAuthStateChange === 'function') {
        supabase.auth.onAuthStateChange((event) => {
          if (event === 'PASSWORD_RECOVERY') {
            showNewPasswordForm();
          }
        });
      }
    } catch (e) {}

    if (isRecoveryFlow) {
      showNewPasswordForm();
      return;
    }

    // Verify real Supabase JWT session — never trust localStorage blindly
    await restoreVerifiedSession();
  }

  async function restoreVerifiedSession() {
    try {
      if (typeof supabase === 'undefined' || !supabase.auth) {
        clearSession();
        return;
      }
      const { data: sessData, error: sessErr } = await supabase.auth.getSession();
      const user = !sessErr && sessData && sessData.session ? sessData.session.user : null;
      if (!user || !user.id) {
        clearSession();
        return;
      }

      const { data: profile, error: profErr } = await supabase
        .from('delegates')
        .select('*')
        .eq('id', user.id)
        .maybeSingle();

      if (profErr || !profile) {
        clearSession();
        return;
      }

      let labs = [];
      try {
        const { data: dbLabs } = await supabase
          .from('delegate_labs')
          .select('lab_name')
          .eq('delegate_id', user.id);
        if (dbLabs && dbLabs.length > 0) {
          labs = dbLabs.map(l => l.lab_name).filter(Boolean);
        }
      } catch (e) {}

      currentDelegate = profile;
      sessionLabs = labs;
      saveSession(profile, labs);
      showDashboard();
    } catch (e) {
      clearSession();
    }
  }

  // ── Session (ephemeral sessionStorage metadata only; auth truth = Supabase JWT) ──
  function saveSession(delegate, labs) {
    try {
      localStorage.removeItem(SESSION_KEY);
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        delegate: {
          id: delegate.id,
          last_name: delegate.last_name,
          first_name: delegate.first_name,
          email: delegate.email,
          phone: delegate.phone,
          pro_card_number: delegate.pro_card_number,
          avatar_url: delegate.avatar_url || ''
        },
        labs: labs || []
      }));
    } catch (e) { /* silent */ }
  }

  function clearSession() {
    try {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem('pharmagarde_stock_alerts_cache');
    } catch (e) { /* silent */ }
  }

  // ═══════════════════════════════════════════════════════
  //  LOGIN / REGISTER / RESET / NEW PASSWORD TABS
  // ═══════════════════════════════════════════════════════
  function showAuthCard(targetId, tabKey) {
    const ids = ['login-form', 'register-form', 'reset-form', 'new-password-form'];
    ids.forEach((id) => {
      const f = $(id);
      if (!f) return;
      const isTarget = id === targetId;
      f.classList.toggle('hidden', !isTarget);
      f.style.display = isTarget ? '' : 'none';
    });
    $qa('[data-del-tab]').forEach((t) => {
      const active = t.getAttribute('data-del-tab') === tabKey;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }

  function showNewPasswordForm() {
    const dash = $('dashboard');
    if (dash) {
      dash.classList.add('hidden');
      dash.style.display = 'none';
    }
    const ls = $('login-screen');
    if (ls) {
      ls.style.display = '';
      ls.classList.remove('hidden');
    }
    showAuthCard('new-password-form', 'login');
  }

  function bindLoginTabs() {
    $qa('[data-del-tab]').forEach((t) => {
      t.addEventListener('click', (e) => {
        e.preventDefault();
        const k = t.getAttribute('data-del-tab');
        showAuthCard(k === 'register' ? 'register-form' : 'login-form', k);
      });
    });

    bindClick('btn-show-register', () => showAuthCard('register-form', 'register'));
    bindClick('btn-show-login', () => showAuthCard('login-form', 'login'));
    bindClick('btn-show-reset', () => showAuthCard('reset-form', 'login'));
    bindClick('btn-back-login-reset', () => showAuthCard('login-form', 'login'));
    bindClick('btn-back-login-newpwd', () => showAuthCard('login-form', 'login'));
  }

  // ═══════════════════════════════════════════════════════
  //  EVENT BINDINGS
  // ═══════════════════════════════════════════════════════
  function bindEvents() {
    // Forms (Enter key submission + button clicks)
    const loginForm = $('login-form');
    if (loginForm) {
      loginForm.addEventListener('submit', (e) => { e.preventDefault(); handleLogin(); });
    }
    const registerForm = $('register-form');
    if (registerForm) {
      registerForm.addEventListener('submit', (e) => { e.preventDefault(); handleRegister(); });
    }
    const resetForm = $('reset-form');
    if (resetForm) {
      resetForm.addEventListener('submit', (e) => { e.preventDefault(); handlePasswordReset(); });
    }
    const newPwdForm = $('new-password-form');
    if (newPwdForm) {
      newPwdForm.addEventListener('submit', (e) => { e.preventDefault(); handleUpdatePassword(); });
    }

    // Fallback click bindings if button type != submit or triggered programmatically
    bindClick('btn-login', (e) => { if (e && e.target.type !== 'submit') handleLogin(); });
    bindClick('btn-register', (e) => { if (e && e.target.type !== 'submit') handleRegister(); });
    bindClick('btn-reset-password', (e) => { if (e && e.target.type !== 'submit') handlePasswordReset(); });
    bindClick('btn-save-new-pwd', (e) => { if (e && e.target.type !== 'submit') handleUpdatePassword(); });
    bindClick('btn-logout', handleLogout);

    // Add lab button
    bindClick('btn-add-lab', (e) => {
      if (e) e.preventDefault();
      addLabRow();
    });

    // Password show/hide toggle
    $qa('[data-toggle-pwd]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const input = document.getElementById(btn.getAttribute('data-toggle-pwd'));
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '🙈' : '👁';
        btn.setAttribute('aria-label', show ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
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

    // GPS, sélecteur 58 départements & skip location modal
    bindClick('btn-gps', handleGPS);
    bindClick('btn-gps-skip', () => {
      const locModal = $('location-modal');
      if (locModal) locModal.classList.remove('active');
      showToast('📍 Zone actuelle conservée. Cliquez sur votre quartier en haut pour changer de zone.', 'info');
    });
    const cityBadge = $('current-city-badge');
    if (cityBadge) {
      const openLoc = () => { const m = $('location-modal'); if (m) m.classList.add('active'); };
      cityBadge.addEventListener('click', openLoc);
      cityBadge.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLoc(); }
      });
    }
    populateDelegateHubSelect();
    const applyDelHub = () => {
      const sel = $('del-hub-select');
      if (!sel || !sel.value) return;
      const parts = sel.value.split(',');
      const lat = parseFloat(parts[0]);
      const lng = parseFloat(parts[1]);
      const opt = sel.options[sel.selectedIndex];
      const lbl = opt ? (opt.getAttribute('data-label') || opt.textContent || '').trim() : '';
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      userLat = lat;
      userLng = lng;
      const locModal = $('location-modal');
      if (locModal) locModal.classList.remove('active');
      if ($('city-name-display') && lbl) $('city-name-display').textContent = lbl;
      if (!delegateMap) initMap(userLat, userLng);
      else {
        if (userMarker) userMarker.setLatLng([userLat, userLng]);
        drawRadiusCircle(userLat, userLng, currentRadius);
        fitDelegateRadius();
        refreshDelegateQuarterLabel(userLat, userLng, null, lbl);
        if (window.PGLocation) PGLocation.showAreaLabels(delegateMap, { lat: userLat, lng: userLng }, currentRadius);
        filterPharmaciesByRadius(true);
      }
      showToast(`📍 Zone définie : ${lbl || 'Cameroun'}`, 'success');
    };
    bindClick('btn-del-hub-go', applyDelHub);
    const delHubSel = $('del-hub-select');
    if (delHubSel) delHubSel.addEventListener('change', () => { if (delHubSel.value) applyDelHub(); });

    // Radius pills
    $qa('.radius-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        $qa('.radius-pill').forEach((p) => {
          p.classList.remove('active');
          p.setAttribute('aria-pressed', 'false');
        });
        pill.classList.add('active');
        pill.setAttribute('aria-pressed', 'true');
        currentRadius = parseInt(pill.dataset.radius, 10) || 5;
        filterPharmaciesByRadius(false);
        fitDelegateRadius();
        if (delegateMap && window.PGLocation) PGLocation.showAreaLabels(delegateMap, { lat: userLat, lng: userLng }, currentRadius);
      });
    });

    // Bottom sheet tabs
    bindClick('btn-promotions', () => switchPanel('promotions'));
    bindClick('btn-pharmacies', () => switchPanel('pharmacies'));
    bindClick('btn-wholesalers', () => switchPanel('wholesalers'));
    bindClick('btn-stats', () => switchPanel('stats'));
    bindClick('btn-alerts', () => switchPanel('alerts'));

    // Outils Pro Délégué (Tournée TSP, Rapports Visites, Échantillons)
    bindClick('btn-open-delegate-pro', () => {
      if (window.PGDelegatePro && typeof window.PGDelegatePro.openProModal === 'function') {
        window.PGDelegatePro.openProModal('tour');
      } else {
        showToast('Module Outils Pro indisponible.', 'error');
      }
    });

    // Share app button in Settings
    bindClick('btn-share-app', () => {
      if (window.PharmaShare && typeof window.PharmaShare.openModal === 'function') {
        window.PharmaShare.openModal('share');
      }
    });

    // Reports & Subscription buttons
    bindClick('btn-download-report', exportDelegateStatsPDF);
    bindClick('btn-download-csv', exportDelegateStatsCSV);
    bindClick('btn-open-delegate-sub', () => {
      if (window.PGSubscription) {
        window.PGSubscription.openPaywallModal(currentDelegate, 'delegate');
      }
    });

    // Map controls
    bindClick('btn-recenter', () => {
      if (delegateMap && userLat && userLng) delegateMap.setView([userLat, userLng], 14);
    });
    bindClick('btn-zoom-in', () => { if (delegateMap) delegateMap.zoomIn(); });
    bindClick('btn-zoom-out', () => { if (delegateMap) delegateMap.zoomOut(); });
    bindClick('btn-fullscreen', () => {
      if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
      } else {
        document.exitFullscreen().catch(() => {});
      }
    });

    // New promotion modal
    bindClick('btn-new-promo', openNewPromoModal);
    bindClick('btn-new-promo-tab', openNewPromoModal);

    bindClick('btn-cancel-promo', closeNewPromoModal);
    bindClick('btn-save-promo-all', () => handleSavePromotion('all'));
    bindClick('btn-save-promo-specific', () => {
      if (!pharmaciesInRadius || pharmaciesInRadius.length === 0) {
        return showToast('Aucune pharmacie dans le rayon. Détectez votre position ou élargissez le rayon.', 'error');
      }
      const bc = $('promo-buttons-container');
      const sc = $('promo-specific-container');
      if (bc) bc.style.display = 'none';
      if (sc) sc.style.display = 'flex';
      const sel = $('promo-specific-pharmacy');
      if (sel) {
        sel.innerHTML = '<option value="">-- Choisir une pharmacie --</option>' +
          pharmaciesInRadius.map(p => '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name) + ' (' + haversine(userLat, userLng, p.lat, p.lng).toFixed(1) + ' km)</option>').join('');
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
    $qa('#promo-period-filters .period-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        $qa('#promo-period-filters .period-pill').forEach((p) => p.classList.remove('active'));
        pill.classList.add('active');
        currentPromoPeriod = pill.dataset.period || 'all';
        renderPromotionsList();
      });
    });

    // Period filters for visits
    $qa('#visit-period-filters .period-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        $qa('#visit-period-filters .period-pill').forEach((p) => p.classList.remove('active'));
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

    // Backdrop click closes any modal (except location modal while user hasn't dismissed it)
    $qa('.modal-overlay').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.remove('active');
      });
    });

    // Visit modal (BOTH X button and secondary Cancel button)
    bindClick('btn-cancel-visit', () => { const m = $('visit-modal'); if (m) m.classList.remove('active'); });
    bindClick('btn-cancel-visit-2', () => { const m = $('visit-modal'); if (m) m.classList.remove('active'); });
    bindClick('btn-send-visit', handleSendVisit);
    bindClick('btn-open-calendar', () => {
      const dateInput = $('visit-date-only');
      if (!dateInput) return;
      if (typeof dateInput.showPicker === 'function') {
        try { dateInput.showPicker(); } catch (e) { dateInput.focus(); }
      } else {
        dateInput.focus();
      }
    });

    // Send promo modal (BOTH X button and secondary Cancel button)
    bindClick('btn-cancel-send-promo', () => { const m = $('send-promo-modal'); if (m) m.classList.remove('active'); });
    bindClick('btn-cancel-send-promo-2', () => { const m = $('send-promo-modal'); if (m) m.classList.remove('active'); });
    bindClick('btn-confirm-send-promo', handleConfirmSendPromo);

    // Delete account modal (classList.active consistent with all other modals)
    bindClick('btn-delete-account', () => { const m = $('delete-modal'); if (m) m.classList.add('active'); });
    bindClick('delete-cancel', () => { const m = $('delete-modal'); if (m) m.classList.remove('active'); });
    bindClick('delete-confirm', handleDeleteAccount);

    // Legal / CGU modal
    bindClick('btn-open-legal', (e) => {
      if (e) e.preventDefault();
      const m = $('legal-modal');
      if (m) m.classList.add('active');
    });
    bindClick('btn-close-legal', () => {
      const m = $('legal-modal');
      if (m) m.classList.remove('active');
    });

    // Settings panel
    bindClick('settings-open', () => {
      if (!currentDelegate) return;
      const s = (id, val) => { const el = $(id); if (el) el.value = val || ''; };
      s('settings-lastname', currentDelegate.last_name);
      s('settings-firstname', currentDelegate.first_name);
      s('settings-email', currentDelegate.email);
      s('settings-phone', currentDelegate.phone);
      const labsDiv = $('settings-labs');
      if (labsDiv) labsDiv.textContent = (sessionLabs && sessionLabs.length > 0) ? sessionLabs.join(', ') : 'Aucun';
      updateDelegateProfileUI();
      const panel = $('settings-panel');
      if (panel) {
        panel.style.display = 'block';
        panel.classList.add('open');
      }
    });
    bindClick('settings-close', closeSettingsPanel);
    bindClick('settings-save', handleSaveSettings);

    // Profile & Avatar events
    bindClick('btn-delegate-avatar', handleAvatarCamera);
    bindClick('btn-cam-avatar', handleAvatarCamera);
    bindClick('btn-gallery-avatar', handleAvatarGallery);
    bindClick('btn-remove-avatar', handleAvatarRemove);

    // Bottom sheet drag
    initBottomSheetDrag();
  }

  function closeSettingsPanel() {
    const panel = $('settings-panel');
    if (panel) {
      panel.style.display = 'none';
      panel.classList.remove('open');
    }
  }

  function openNewPromoModal() {
    const doOpen = () => {
      populateLabSelect('promo-lab');
      const sc = $('promo-specific-container');
      const bc = $('promo-buttons-container');
      if (sc) sc.style.display = 'none';
      if (bc) bc.style.display = 'flex';
      const modal = $('new-promo-modal');
      if (modal) modal.classList.add('active');
    };
    if (window.PGSubscription) {
      window.PGSubscription.enforcePaywall(currentDelegate, 'delegate', 'la diffusion de promotions médicales aux officines', doOpen);
    } else {
      doOpen();
    }
  }

  function closeNewPromoModal() {
    const modal = $('new-promo-modal');
    if (modal) modal.classList.remove('active');
    const sc = $('promo-specific-container');
    const bc = $('promo-buttons-container');
    if (sc) sc.style.display = 'none';
    if (bc) bc.style.display = 'flex';
  }

  function bindKeyboardAccessibility() {
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      $qa('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
      closeSettingsPanel();
    });
  }

  // ── 100% Delegated Event Handling (ZERO inline onclick) ──
  function bindDelegatedActions() {
    document.addEventListener('click', (e) => {
      const actionEl = e.target && e.target.closest ? e.target.closest('[data-del-action]') : null;
      if (!actionEl) return;

      const action = actionEl.getAttribute('data-del-action');
      const id = actionEl.getAttribute('data-id') || '';

      if (action === 'open-send-promo') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        if (p) openSendPromo(p.id, p.name);
        return;
      }

      if (action === 'open-visit') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        if (p) openVisitRequest(p.id, p.name);
        return;
      }

      if (action === 'call-phone') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        const digits = sanitizePhoneDigits(p && p.phone);
        if (digits) window.location.href = 'tel:+237' + digits;
        return;
      }

      if (action === 'open-whatsapp') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        const digits = sanitizePhoneDigits((p && (p.whatsapp || p.phone)) || '');
        if (digits) window.open('https://wa.me/237' + digits, '_blank', 'noopener,noreferrer');
        return;
      }

      if (action === 'get-route') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        if (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))) {
          getRoute(Number(p.lat), Number(p.lng), p.name);
        }
        return;
      }

      if (action === 'open-actor-pharmacy') {
        e.stopPropagation();
        const p = findPharmacyById(id);
        if (p && window.PGProGeo && typeof window.PGProGeo.openActorModal === 'function') {
          window.PGProGeo.openActorModal('pharmacy', {
            id: p.id,
            name: p.name,
            city: p.city || 'Douala',
            quarter: p.quarter || '',
            address: p.address || (p.quarter ? `${p.quarter}, ${p.city || ''}` : p.city || ''),
            phone: p.phone || '',
            whatsapp: p.whatsapp || p.phone || '',
            hours: p.hours || '',
            status: resolvePharmacyState(p).status,
            lat: Number(p.lat),
            lng: Number(p.lng)
          });
        }
        return;
      }

      if (action === 'open-detail') {
        if (id) openPharmacyDetail(id);
        return;
      }

      if (action === 'open-actor-wholesaler') {
        e.stopPropagation();
        const ws = loadedWholesalers.find(w => String(w.id) === String(id));
        if (ws && window.PGProGeo && typeof window.PGProGeo.openActorModal === 'function') {
          window.PGProGeo.openActorModal('wholesaler', {
            id: ws.id,
            name: ws.company_name,
            company_name: ws.company_name,
            wholesaler_code: ws.wholesaler_code || '',
            license_number: ws.license_number || '',
            city: ws.city || 'Douala',
            quarter: ws.quarter || '',
            address: ws.address || ws.city || '',
            phone: ws.phone || '',
            whatsapp: ws.whatsapp || ws.phone || '',
            opening_hours: ws.opening_hours || '',
            delivery_zones: ws.delivery_zones || [],
            lat: Number(ws.lat),
            lng: Number(ws.lng)
          });
        }
        return;
      }

      if (action === 'open-alert-actor') {
        e.stopPropagation();
        const idx = parseInt(actionEl.getAttribute('data-alert-idx') || '-1', 10);
        const alertItem = loadedStockAlerts[idx];
        if (!alertItem || !window.PGProGeo) return;
        const ph = alertItem.pharmacy || findPharmacyById(alertItem.pharmacy_id) || {};
        window.PGProGeo.openActorModal('pharmacy', {
          id: ph.id || alertItem.pharmacy_id || '',
          name: ph.name || alertItem.pharmacy_name || 'Pharmacie',
          city: ph.city || 'Douala',
          quarter: ph.quarter || '',
          address: ph.address || '',
          phone: ph.phone || '',
          whatsapp: ph.phone || '',
          lat: Number(ph.lat || alertItem.pharmacy_lat || userLat || 4.0511),
          lng: Number(ph.lng || alertItem.pharmacy_lng || userLng || 9.7085)
        });
        return;
      }

      if (action === 'open-alert-visit') {
        e.stopPropagation();
        const idx = parseInt(actionEl.getAttribute('data-alert-idx') || '-1', 10);
        const alertItem = loadedStockAlerts[idx];
        if (!alertItem) return;
        const phId = (alertItem.pharmacy && alertItem.pharmacy.id) || alertItem.pharmacy_id;
        const phName = (alertItem.pharmacy && alertItem.pharmacy.name) || alertItem.pharmacy_name || 'Pharmacie';
        if (!phId) {
          showToast('Impossible de planifier : identifiant officine manquant.', 'error');
          return;
        }
        openVisitRequest(phId, phName);
        return;
      }

      if (action === 'new-promo') {
        e.stopPropagation();
        openNewPromoModal();
        return;
      }

      if (action === 'clear-route') {
        e.stopPropagation();
        clearRoute();
        return;
      }

      if (action === 'open-legal') {
        e.preventDefault();
        const m = $('legal-modal');
        if (m) m.classList.add('active');
        return;
      }
    });
  }

  function findPharmacyById(id) {
    if (!id) return null;
    return allPharmacies.find(item => String(item.id) === String(id)) ||
      pharmaciesInRadius.find(item => String(item.id) === String(id)) ||
      null;
  }

  function resolvePharmacyState(p) {
    const isGuard = Boolean(p && (p.is_on_duty || p.status === 'guard'));
    const isOpen = Boolean(p && (isGuard || p.is_open || p.status === 'open'));
    const status = isGuard ? 'guard' : (isOpen ? 'open' : 'closed');
    return { isGuard, isOpen, status };
  }

  function sanitizePhoneDigits(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d.slice(0, 9);
  }

  function sanitizeTelHref(raw) {
    return String(raw || '').replace(/[^\d+]/g, '');
  }

  function isValidHttpUrl(url) {
    return /^https?:\/\/[^\s]+$/i.test(String(url || '').trim());
  }

  function isValidAvatarUrl(url) {
    if (!url) return true;
    const s = String(url).trim();
    if (s.length > 420000) return false;
    return /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s) || /^https?:\/\/[^\s]+$/i.test(s);
  }

  function bindClick(id, handler) {
    const el = $(id);
    if (el) el.addEventListener('click', handler);
  }

  // ═══════════════════════════════════════════════════════
  //  DELEGATE PROFILE & AVATAR
  // ═══════════════════════════════════════════════════════
  function getDelegateAvatar() {
    if (!currentDelegate) return '';
    const url = currentDelegate.avatar_url || '';
    return isValidAvatarUrl(url) ? url : '';
  }

  async function saveDelegateAvatar(dataUrl) {
    if (!currentDelegate) return;
    if (dataUrl && !isValidAvatarUrl(dataUrl)) {
      showToast('❌ Format ou taille de photo invalide (PNG/JPEG/WebP, max 400 Ko).', 'error');
      return;
    }

    try {
      const { error } = await supabase
        .from('delegates')
        .update({ avatar_url: dataUrl || null })
        .eq('id', currentDelegate.id);
      if (error) throw error;

      currentDelegate.avatar_url = dataUrl || '';
      saveSession(currentDelegate, sessionLabs);
      updateDelegateProfileUI();
      showToast(dataUrl ? '✅ Photo de profil mise à jour !' : 'Photo de profil supprimée.', 'success');
    } catch (e) {
      console.error('Avatar update error:', e);
      showToast('❌ Impossible d\'enregistrer la photo sur le serveur : ' + (e.message || 'erreur réseau'), 'error');
    }
  }

  function updateDelegateProfileUI() {
    if (!currentDelegate) return;
    const avatar = getDelegateAvatar();
    const fullName = `${currentDelegate.first_name || ''} ${currentDelegate.last_name || ''}`.trim() || 'Mon Profil';

    const headSlot = $('header-avatar-slot');
    if (headSlot && typeof PGConnect !== 'undefined') {
      headSlot.innerHTML = PGConnect.avatarHtml({ url: avatar, name: fullName, size: 30, variant: 'delegate' });
    }
    const headName = $('header-delegate-name');
    if (headName) headName.textContent = fullName;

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
    input.setAttribute('aria-label', 'Nom du laboratoire');
    input.style.flex = '1';
    input.value = value;

    const btnRemove = document.createElement('button');
    btnRemove.type = 'button';
    btnRemove.className = 'btn-remove-lab';
    btnRemove.textContent = '✕';
    btnRemove.title = 'Supprimer ce laboratoire';
    btnRemove.setAttribute('aria-label', 'Supprimer ce laboratoire');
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
    $qa('#pwd-rules li').forEach((li) => {
      const rule = li.dataset.rule;
      li.classList.toggle('ok', Boolean(rule && c[rule]));
    });
    const score = Object.values(c).filter(Boolean).length + (p.length >= 12 ? 1 : 0);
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
    if (isLoggingIn) return;
    const email = ($('login-email') || {}).value?.trim().toLowerCase();
    const password = ($('login-password') || {}).value;

    if (!email || !password) return showToast('Veuillez remplir email et mot de passe.', 'error');

    const btn = $('btn-login');
    isLoggingIn = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Connexion...'; }

    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;

      const { data: profile, error: profileError } = await supabase
        .from('delegates')
        .select('*')
        .eq('id', data.user.id)
        .maybeSingle();
      if (profileError || !profile) {
        await supabase.auth.signOut().catch(() => {});
        throw new Error('Profil délégué non trouvé. Veuillez vous inscrire dans l\'onglet Inscription.');
      }

      let labs = [];
      try {
        const { data: dbLabs } = await supabase
          .from('delegate_labs')
          .select('lab_name')
          .eq('delegate_id', data.user.id);
        if (dbLabs && dbLabs.length > 0) {
          labs = dbLabs.map(l => l.lab_name).filter(Boolean);
        }
      } catch (e) {
        console.warn('Could not fetch delegate labs:', e);
      }

      currentDelegate = profile;
      sessionLabs = labs;
      saveSession(profile, labs);

      const pwdInput = $('login-password');
      if (pwdInput) pwdInput.value = '';

      showDashboard();
      showToast(`✅ Bienvenue, ${profile.first_name} ${profile.last_name} !`, 'success');
    } catch (err) {
      console.error('Login error:', err);
      showToast('❌ ' + (err.message || 'Erreur de connexion'), 'error');
    } finally {
      isLoggingIn = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Connexion'; }
    }
  }

  async function handleRegister() {
    if (isRegistering) return;
    const nom = ($('reg-lastname') || {}).value?.trim();
    const prenom = ($('reg-firstname') || {}).value?.trim();
    const proCard = ($('reg-procard') || {}).value?.trim();
    const cni = ($('reg-cni') || {}).value?.trim();
    const phone = sanitizePhoneDigits(($('reg-phone') || {}).value || '');
    const email = ($('reg-email') || {}).value?.trim().toLowerCase();
    const password = ($('reg-password') || {}).value || '';
    const confirmPassword = ($('reg-password-confirm') || {}).value || '';
    const cguChecked = Boolean(($('reg-cgu') || {}).checked);

    const labInputs = document.querySelectorAll('.lab-input');
    const labs = Array.from(labInputs).map(i => i.value.trim()).filter(Boolean);

    if (!nom || !prenom || !proCard || !cni || !phone || !email) {
      return showToast('Veuillez remplir tous les champs obligatoires (*).', 'error');
    }
    if (!/^[26]\d{8}$/.test(phone)) {
      return showToast('Numéro de téléphone camerounais invalide (9 chiffres commençant par 6 ou 2).', 'error');
    }
    if (labs.length === 0) {
      return showToast('Veuillez renseigner au moins un laboratoire d\'attache.', 'error');
    }

    const checks = passwordChecks(password);
    if (!checks.len) return showToast('Le mot de passe doit comporter au moins 8 caractères.', 'error');
    if (!checks.upper) return showToast('Le mot de passe doit contenir au moins 1 lettre majuscule (A-Z).', 'error');
    if (!checks.lower) return showToast('Le mot de passe doit contenir au moins 1 lettre minuscule (a-z).', 'error');
    if (!checks.digit) return showToast('Le mot de passe doit contenir au moins 1 chiffre (0-9).', 'error');
    if (password !== confirmPassword) {
      return showToast('Les mots de passe ne correspondent pas.', 'error');
    }
    if (!cguChecked) {
      return showToast('Veuillez accepter les CGU et la Politique de Confidentialité (vérification CNI).', 'error');
    }

    const btn = $('btn-register');
    isRegistering = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Inscription en cours...'; }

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
      if (!authData || !authData.user) throw new Error('Inscription échouée.');

      const { error: insertError } = await supabase.from('delegates').insert([{
        id: authData.user.id,
        last_name: nom,
        first_name: prenom,
        pro_card_number: proCard,
        cni_number: cni,
        phone: phone,
        email: email,
        cgu_accepted_at: new Date().toISOString()
      }]);
      if (insertError) throw insertError;

      const labInserts = labs.map(lab_name => ({
        delegate_id: authData.user.id,
        lab_name: lab_name
      }));
      const { error: labErr } = await supabase.from('delegate_labs').insert(labInserts);
      if (labErr) {
        console.error('delegate_labs insert error:', labErr);
        showToast('⚠️ Compte créé, mais impossible d\'enregistrer vos laboratoires : contactez le support ou réessayez après connexion.', 'info');
      } else {
        showToast('✅ Inscription réussie ! Connectez-vous maintenant.', 'success');
      }

      ['reg-lastname', 'reg-firstname', 'reg-procard', 'reg-cni', 'reg-phone', 'reg-email', 'reg-password', 'reg-password-confirm']
        .forEach((id) => { const el = $(id); if (el) el.value = ''; });
      const cguEl = $('reg-cgu');
      if (cguEl) cguEl.checked = false;
      updatePasswordStrength();
      updatePasswordMatch();

      const labsContainer = $('labs-container');
      if (labsContainer) {
        labsContainer.innerHTML = '<div class="lab-row"><input type="text" id="reg-lab-first" class="form-input lab-input" placeholder="Ex: Axcel, Sanofi, Novartis..."></div>';
      }

      showAuthCard('login-form', 'login');
    } catch (err) {
      console.error('Registration error:', err);
      showToast('❌ ' + (err.message || 'Erreur lors de l\'inscription'), 'error');
    } finally {
      isRegistering = false;
      if (btn) { btn.disabled = false; btn.textContent = 'S\'inscrire'; }
    }
  }

  async function handlePasswordReset() {
    const email = ($('reset-email') || {}).value?.trim();
    if (!email) return showToast('Veuillez remplir votre email.', 'error');

    const btn = $('btn-reset-password');
    if (btn) { btn.disabled = true; btn.textContent = 'Envoi en cours...'; }

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: window.location.origin + '/delegue.html?reset=true'
      });
      if (error) throw error;
      showToast('✅ Lien de réinitialisation envoyé à votre adresse email !', 'success');
      setTimeout(() => showAuthCard('login-form', 'login'), 2000);
    } catch (err) {
      showToast('❌ Erreur lors de l\'envoi du lien de réinitialisation.', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer le lien'; }
    }
  }

  async function handleUpdatePassword() {
    const p1 = ($('new-pwd-1') || {}).value || '';
    const p2 = ($('new-pwd-2') || {}).value || '';
    const checks = passwordChecks(p1);
    if (!checks.len || !checks.upper || !checks.lower || !checks.digit) {
      return showToast('Le nouveau mot de passe doit contenir au moins 8 caractères, 1 majuscule, 1 minuscule et 1 chiffre.', 'error');
    }
    if (p1 !== p2) {
      return showToast('Les deux mots de passe ne correspondent pas.', 'error');
    }

    const btn = $('btn-save-new-pwd');
    if (btn) { btn.disabled = true; btn.textContent = 'Mise à jour...'; }
    try {
      const { error } = await supabase.auth.updateUser({ password: p1 });
      if (error) throw error;
      showToast('✅ Mot de passe mis à jour ! Vous pouvez vous connecter.', 'success');
      if ($('new-pwd-1')) $('new-pwd-1').value = '';
      if ($('new-pwd-2')) $('new-pwd-2').value = '';
      try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      await supabase.auth.signOut().catch(() => {});
      showAuthCard('login-form', 'login');
    } catch (err) {
      showToast('❌ ' + (err.message || 'Lien expiré ou invalide. Demandez un nouveau lien.'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Enregistrer le nouveau mot de passe'; }
    }
  }

  function unsubscribeRealtime() {
    if (delegateRealtimeChannel) {
      try {
        if (typeof supabase !== 'undefined' && typeof supabase.removeChannel === 'function') {
          supabase.removeChannel(delegateRealtimeChannel);
        }
      } catch (e) {}
      delegateRealtimeChannel = null;
    }
    if (window.PGConnect && PGConnect.chat && typeof PGConnect.chat.stopListening === 'function') {
      try { PGConnect.chat.stopListening(); } catch (e) {}
    }
    if (window.PGSubscription && typeof window.PGSubscription.unsubscribeReminders === 'function') {
      window.PGSubscription.unsubscribeReminders();
    }
    if (window.PGMessaging && typeof window.PGMessaging.cleanup === 'function') {
      window.PGMessaging.cleanup();
    }
  }

  function destroyCharts() {
    if (window.PGCharts && typeof window.PGCharts.destroyChart === 'function') {
      window.PGCharts.destroyChart('delegate-chart-trend');
      window.PGCharts.destroyChart('delegate-chart');
      window.PGCharts.destroyChart('delegate-chart-top');
    }
    if (statsChart) {
      try { statsChart.destroy(); } catch (e) {}
      statsChart = null;
    }
  }

  async function handleLogout() {
    unsubscribeRealtime();
    destroyCharts();
    clearRoute();

    currentDelegate = null;
    sessionLabs = [];
    pharmaciesInRadius = [];
    allPharmacies = [];
    myPromotions = [];
    allVisits = [];
    allTargets = [];
    loadedWholesalers = [];
    loadedWholesalerCatalog = [];
    loadedWholesalerCampaigns = [];
    loadedStockAlerts = [];
    chartRenderRequested = false;

    clearSession();

    if (window.PGDelegatePro && typeof window.PGDelegatePro.resetState === 'function') {
      try { window.PGDelegatePro.resetState(); } catch (e) {}
    }

    if (delegateMap) {
      try { delegateMap.remove(); } catch (e) {}
      delegateMap = null;
      userMarker = null;
      radiusCircle = null;
      mapMask = null;
    }

    // Purge DOM containers to avoid cross-account leakage on shared computers
    [
      'pharmacy-list', 'promotions-list', 'visit-history-list',
      'promo-tracking-list', 'delegate-wholesalers-list', 'stock-alerts-list',
      'header-avatar-slot', 'settings-avatar-slot', 'delegate-sub-badge-slot',
      'delegate-reminder-banner', 'table-body-kpi-promos', 'table-body-kpi-visits',
      'table-body-kpi-response', 'table-body-kpi-pending'
    ].forEach((id) => { const el = $(id); if (el) el.innerHTML = ''; });

    if ($('header-delegate-name')) $('header-delegate-name').textContent = 'Profil';
    if ($('alerts-badge')) { $('alerts-badge').textContent = '0'; $('alerts-badge').style.display = 'none'; }

    // Close all modals & settings drawer
    $qa('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
    closeSettingsPanel();

    if (typeof supabase !== 'undefined' && supabase.auth) {
      try { await supabase.auth.signOut(); } catch (e) {}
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
    showAuthCard('login-form', 'login');
    showToast('Déconnexion réussie.', 'info');
  }

  async function handleDeleteAccount() {
    if (!currentDelegate) return;
    const btn = $('delete-confirm');
    if (btn) { btn.disabled = true; btn.textContent = 'Suppression...'; }
    try {
      const { error } = await supabase.from('delegates').delete().eq('id', currentDelegate.id);
      if (error) throw error;
      showToast('✅ Profil délégué supprimé définitivement.', 'success');
      const modal = $('delete-modal');
      if (modal) modal.classList.remove('active');
      await handleLogout();
    } catch (err) {
      console.error('Delete account error:', err);
      showToast('❌ Erreur lors de la suppression : ' + (err.message || 'opération refusée'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Supprimer'; }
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

    // Sync CSS --header-height variable now that dashboard header is visible
    if (window.PG && typeof window.PG.syncHeaderHeight === 'function') {
      window.PG.syncHeaderHeight();
      setTimeout(() => window.PG.syncHeaderHeight(), 140);
    }

    // Populate settings & header profile widget immediately
    if (currentDelegate) {
      const s = (id, val) => { const el = $(id); if (el) el.value = val || ''; };
      s('settings-lastname', currentDelegate.last_name);
      s('settings-firstname', currentDelegate.first_name);
      s('settings-email', currentDelegate.email);
      s('settings-phone', currentDelegate.phone);
      const labsDiv = $('settings-labs');
      if (labsDiv) labsDiv.textContent = sessionLabs.join(', ') || 'Aucun';
      updateDelegateProfileUI();

      // Bannière de statut de vérification du compte Délégué
      const verBanner = $('delegate-verification-banner');
      if (verBanner) {
        const isVer = Boolean(currentDelegate.is_verified || currentDelegate.verification_status === 'verified');
        const isRej = String(currentDelegate.verification_status || '').toLowerCase() === 'rejected';
        if (isVer) {
          verBanner.style.display = 'none';
          verBanner.textContent = '';
        } else {
          verBanner.style.display = 'block';
          verBanner.innerHTML = isRej
            ? '❌ <strong>Compte délégué refusé :</strong> votre carte professionnelle n\'a pas été validée. Contactez l\'assistance.'
            : '⏳ <strong>Vérification carte pro en cours :</strong> votre profil délégué apparaîtra avec le badge ✔️ Vérifié dès validation par l\'équipe Pharma-Garde.';
        }
      }
    }

    if (window.PGConnect && typeof PGConnect.mountSupport === 'function') {
      PGConnect.mountSupport('delegate-support-container', 'Espace Délégué Médical');
    }

    // Abonnement Pro : badge Header & rappels J-7 / J-3 / J-1 (dont Broadcast serveur)
    if (window.PGSubscription) {
      window.PGSubscription.renderHeaderBadge('delegate-sub-badge-slot', currentDelegate, 'delegate');
      window.PGSubscription.checkAndShowReminders(currentDelegate, 'delegate', 'delegate-reminder-banner');
      if (typeof window.PGSubscription.subscribeToReminders === 'function' && currentDelegate) {
        window.PGSubscription.subscribeToReminders(currentDelegate, 'delegate', 'delegate-reminder-banner');
      }
      if (currentDelegate) {
        window.PGSubscription.syncWithSupabase(currentDelegate, 'delegate').then(() => {
          window.PGSubscription.renderHeaderBadge('delegate-sub-badge-slot', currentDelegate, 'delegate');
          window.PGSubscription.checkAndShowReminders(currentDelegate, 'delegate', 'delegate-reminder-banner');
        }).catch(() => {});
      }
    }

    subscribeToDelegateUpdates();
    if (window.PGMessaging && typeof window.PGMessaging.startInboxWatch === 'function') {
      window.PGMessaging.startInboxWatch({ myRole: 'delegate' });
    }

    // Default to Douala coordinates if not yet set
    if (!userLat || !userLng) {
      userLat = 4.0511;
      userLng = 9.7085;
    }

    if (!delegateMap) {
      initMap(userLat, userLng);
    } else {
      setTimeout(() => { if (delegateMap) delegateMap.invalidateSize(); }, 150);
      loadAllDashboardData();
    }
  }

  function loadAllDashboardData() {
    Promise.allSettled([
      loadPharmacies(),
      loadStats(),
      loadStockAlerts(),
      loadDelegateWholesalers()
    ]);
  }

  // ═══════════════════════════════════════════════════════
  //  GPS & MAP (58 Départements Cameroun · Nom exact du quartier · Rayon dynamique)
  // ═══════════════════════════════════════════════════════
  const GPS_BTN_DEFAULT_HTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg> <span data-i18n="btn_detect">Détecter ma position</span>';

  function populateDelegateHubSelect() {
    const sel = $('del-hub-select');
    if (!sel || sel._pgPopulated) return;
    const hubs = (window.PGProGeo && Array.isArray(PGProGeo.CAMEROON_DEPARTMENT_HUBS))
      ? PGProGeo.CAMEROON_DEPARTMENT_HUBS
      : [];
    if (!hubs.length) return;
    sel._pgPopulated = true;
    const byRegion = new Map();
    hubs.forEach((h) => {
      const r = h.region || 'Cameroun';
      if (!byRegion.has(r)) byRegion.set(r, []);
      byRegion.get(r).push(h);
    });
    const frag = document.createDocumentFragment();
    byRegion.forEach((list, reg) => {
      const grp = document.createElement('optgroup');
      grp.label = `🇨🇲 ${reg}`;
      list.forEach((h) => {
        const opt = document.createElement('option');
        opt.value = `${h.lat},${h.lng}`;
        opt.setAttribute('data-label', h.city);
        opt.textContent = `${h.city} (${h.department})`;
        grp.appendChild(opt);
      });
      frag.appendChild(grp);
    });
    sel.appendChild(frag);
  }

  function fitDelegateRadius() {
    if (delegateMap && radiusCircle) {
      try { delegateMap.fitBounds(radiusCircle.getBounds(), { padding: [20, 20], maxZoom: 15 }); } catch (e) {}
    }
  }

  async function refreshDelegateQuarterLabel(lat, lng, accuracy, fallbackLabel) {
    try {
      let info = null;
      if (window.PGLocation && typeof PGLocation.reverse === 'function') {
        info = await PGLocation.reverse(lat, lng);
      } else if (window.PG && typeof PG.reverse === 'function') {
        info = await PG.reverse(lat, lng);
      }
      const quarterName = (info && (info.quarter || info.quarterLabel || info.short || info.city)) || fallbackLabel || 'Cameroun';
      const cityDisplay = $('city-name-display');
      if (cityDisplay) cityDisplay.textContent = quarterName;
      const badge = $('current-city-badge');
      if (badge && info) badge.title = `📍 ${info.full || info.short || quarterName} — Cliquer pour changer de zone`;
      if (userMarker && info && window.PGLocation && typeof PGLocation.labelUserMarker === 'function') {
        PGLocation.labelUserMarker(userMarker, info, accuracy);
      }
    } catch (e) { /* silent */ }
  }

  async function handleGPS() {
    const btn = $('btn-gps');
    if (btn) {
      btn.innerHTML = '<span class="spinner" style="width:18px;height:18px;border-width:2px;margin-right:8px;"></span> Détection...';
      btn.disabled = true;
    }

    try {
      const pos = await PG.locate({ desired: 30, coarseWait: 4500, maxWait: 20000 });
      userLat = pos.lat;
      userLng = pos.lng;

      const locModal = $('location-modal');
      if (locModal) locModal.classList.remove('active');

      if (!delegateMap) {
        initMap(userLat, userLng);
      } else {
        if (userMarker) userMarker.setLatLng([userLat, userLng]);
        drawRadiusCircle(userLat, userLng, currentRadius);
        fitDelegateRadius();
        if (window.PGLocation) PGLocation.showAreaLabels(delegateMap, { lat: userLat, lng: userLng }, currentRadius);
        filterPharmaciesByRadius(true);
      }
      refreshDelegateQuarterLabel(userLat, userLng, pos.accuracy);
      showToast(`✅ Position détectée${pos.accuracy ? ' (±' + Math.round(pos.accuracy) + ' m)' : ''} !`, 'success');
    } catch (err) {
      console.error('GPS error:', err);
      showToast('❌ GPS indisponible — sélectionnez votre département dans la liste ci-dessous.', 'error');
    } finally {
      if (btn) {
        btn.innerHTML = GPS_BTN_DEFAULT_HTML;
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

    radiusCircle = L.circle([lat, lng], {
      radius: radiusKm * 1000,
      color: '#3b82f6',
      fillColor: '#bfdbfe',
      fillOpacity: 0.1,
      weight: 2
    }).addTo(delegateMap);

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

    const outerBounds = [[90, -360], [90, 360], [-90, 360], [-90, -360]];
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
    if (!mapEl || typeof L === 'undefined') return;

    delegateMap = L.map('delegate-map', { zoomControl: false }).setView([lat, lng], 13);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19
    }).addTo(delegateMap);
    if (window.PG && typeof PG.registerMap === 'function') PG.registerMap(delegateMap);

    const userIcon = L.divIcon({
      className: 'user-marker-icon',
      html: '<div class="user-marker-pulse"></div><div class="user-marker-dot"></div>',
      iconSize: [20, 20],
      iconAnchor: [10, 10]
    });
    userMarker = L.marker([lat, lng], { icon: userIcon, zIndexOffset: 1000 }).addTo(delegateMap);

    drawRadiusCircle(lat, lng, currentRadius);
    fitDelegateRadius();
    refreshDelegateQuarterLabel(lat, lng);
    if (window.PGLocation) PGLocation.showAreaLabels(delegateMap, { lat, lng }, currentRadius);

    setTimeout(() => { if (delegateMap) delegateMap.invalidateSize(); }, 100);
    loadAllDashboardData();
  }

  // ═══════════════════════════════════════════════════════
  //  PHARMACIES (Strictement les officines réelles en base)
  // ═══════════════════════════════════════════════════════
  async function loadPharmacies() {
    try {
      const { data, error } = await supabase
        .from('pharmacies')
        .select('id, name, address, city, quarter, phone, whatsapp, lat, lng, status, hours, services, is_open, is_on_duty')
        .limit(300);
      if (error) throw error;
      allPharmacies = (data || []).filter(p => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
      filterPharmaciesByRadius(true);
    } catch (err) {
      console.error('Load pharmacies error:', err);
      const container = $('pharmacy-list');
      if (container && allPharmacies.length === 0) {
        container.innerHTML = '<div style="text-align:center;padding:32px 16px;color:#fca5a5;font-size:13px;">Impossible de charger les officines pour le moment. Vérifiez votre connexion.</div>';
      }
    }
  }

  function filterPharmaciesByRadius(allowAutoExpand) {
    if (!userLat || !userLng) return;

    const filterAt = (r) => allPharmacies
      .filter(p => haversine(userLat, userLng, Number(p.lat), Number(p.lng)) <= r)
      .sort((a, b) => haversine(userLat, userLng, Number(a.lat), Number(a.lng)) - haversine(userLat, userLng, Number(b.lat), Number(b.lng)));

    pharmaciesInRadius = filterAt(currentRadius);

    // Adaptation dynamique du rayon si aucune officine dans le rayon courant (zones semi-urbaines / rurales Cameroun)
    if (allowAutoExpand && pharmaciesInRadius.length === 0 && allPharmacies.length > 0) {
      const steps = [10, 20, 50, 100];
      for (const step of steps) {
        if (step <= currentRadius) continue;
        const found = filterAt(step);
        if (found.length > 0 || step === 100) {
          currentRadius = step;
          pharmaciesInRadius = found;
          $qa('.radius-pill').forEach((p) => {
            const match = parseInt(p.dataset.radius, 10) === currentRadius;
            p.classList.toggle('active', match);
            p.setAttribute('aria-pressed', match ? 'true' : 'false');
          });
          if (found.length > 0) {
            showToast(`⚡ Rayon automatiquement élargi à ${currentRadius} km (${found.length} officine(s))`, 'info');
          }
          break;
        }
      }
    }

    renderPharmacyMarkers();
    if (allowAutoExpand) fitDelegateRadius();
    renderPharmacyList();
  }

  function renderPharmacyMarkers() {
    if (!delegateMap) return;

    delegateMap.eachLayer((layer) => {
      if (layer._isPharmacyMarker) delegateMap.removeLayer(layer);
    });

    pharmaciesInRadius.forEach((p) => {
      const st = resolvePharmacyState(p);
      let bgColor = '#64748b';
      let emoji = '✚';
      if (st.isGuard) {
        bgColor = '#f59e0b';
        emoji = '🌙';
      } else if (st.isOpen) {
        bgColor = '#10b981';
        emoji = '✚';
      }

      const icon = L.divIcon({
        className: 'pharm-marker',
        html: `<div style="width:26px;height:26px;background:${bgColor};border:2px solid #ffffff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:12px;box-shadow:0 3px 10px rgba(0,0,0,0.4);">${emoji}</div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 13],
        popupAnchor: [0, -14]
      });
      const marker = L.marker([Number(p.lat), Number(p.lng)], { icon }).addTo(delegateMap);
      marker._isPharmacyMarker = true;
      marker.bindPopup(`
        <div style="font-family:Inter,sans-serif;min-width:180px;">
          <strong style="color:#0f172a;font-size:14px;">${escapeHtml(p.name)}</strong><br>
          <span style="color:#475569;font-size:12px;">${escapeHtml(p.address || p.quarter || '')}</span><br>
          <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;">
            <span style="font-weight:700;font-size:12px;color:${bgColor};">${st.isGuard ? 'De garde' : (st.isOpen ? 'Ouverte' : 'Fermée')}</span>
            <span style="font-size:11px;color:#475569;">${haversine(userLat, userLng, Number(p.lat), Number(p.lng)).toFixed(1)} km</span>
          </div>
        </div>
      `);
    });

    drawRadiusCircle(userLat, userLng, currentRadius);
  }

  function renderPharmacyList() {
    const container = $('pharmacy-list');
    if (!container) return;

    if (pharmaciesInRadius.length === 0) {
      if ($('open-count')) $('open-count').textContent = '0 ouverte(s)';
      if ($('guard-count')) $('guard-count').textContent = '0 de garde';

      container.innerHTML = '<div style="text-align:center;padding:40px 16px;color:#94a3b8;font-size:13px;">Aucune pharmacie inscrite dans ce rayon de ' + currentRadius + ' km.<br>Essayez un rayon plus large (10 à 20 km).</div>';
      return;
    }

    const openCount = pharmaciesInRadius.filter(p => resolvePharmacyState(p).isOpen).length;
    const guardCount = pharmaciesInRadius.filter(p => resolvePharmacyState(p).isGuard).length;

    if ($('open-count')) $('open-count').textContent = `${openCount} ouverte(s)`;
    if ($('guard-count')) $('guard-count').textContent = `${guardCount} de garde`;

    container.innerHTML = pharmaciesInRadius.map((p) => {
      const dist = haversine(userLat, userLng, Number(p.lat), Number(p.lng)).toFixed(1);
      const safeId = escapeHtml(p.id);
      const safePhoneDigits = sanitizePhoneDigits(p.phone);
      const safeWaDigits = sanitizePhoneDigits(p.whatsapp || p.phone);
      const st = resolvePharmacyState(p);

      const statusBadge = st.isGuard
        ? '<div style="background:rgba(217,119,6,0.18); border:1px solid #f59e0b; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#fbbf24; display:inline-flex; align-items:center; gap:4px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg> DE GARDE</div>'
        : (st.isOpen
            ? '<div style="background:rgba(16,185,129,0.16); border:1px solid #10b981; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#34d399; display:inline-flex; align-items:center; gap:4px;">OUVERT</div>'
            : '<div style="background:rgba(148,163,184,0.16); border:1px solid #94a3b8; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#cbd5e1; display:inline-flex; align-items:center; gap:4px;">FERMÉ</div>');

      const addrText = p.address || [p.quarter, p.city].filter(Boolean).join(', ') || 'Adresse non renseignée';

      return `
        <div class="pharma-card ${st.isGuard ? 'pharma-card--guard' : ''}" data-del-action="open-detail" data-id="${safeId}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:10px;">
            <div style="min-width:0;">
              <div style="font-weight:700; font-size:15.5px; color:#fff; margin-bottom:4px;">${escapeHtml(p.name)}</div>
              <div style="font-size:12.5px; color:#cbd5e1; display:flex; align-items:center; gap:4px;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                <span>${escapeHtml(addrText)}</span>
              </div>
            </div>
            <div style="text-align:right; flex-shrink:0;">
              <div style="font-weight:700; font-size:15.5px; color:#34d399;">${dist}</div>
              <div style="font-size:11.5px; color:#94a3b8;">km</div>
            </div>
          </div>

          <div style="display:flex; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:14px;">
            ${statusBadge}
            <div style="font-size:12px; color:#cbd5e1; display:inline-flex; align-items:center; gap:4px;">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              ${escapeHtml(p.hours || 'Horaires non précisés')}
            </div>
          </div>

          <div style="display:flex; flex-direction:column; gap:8px;">
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
              <button type="button" class="pharma-btn" style="flex:1; min-width:110px; background:rgba(59,130,246,0.12); border:1px solid rgba(59,130,246,0.35); color:#93c5fd;" data-del-action="open-send-promo" data-id="${safeId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg> Promo
              </button>
              <button type="button" class="pharma-btn" style="flex:1; min-width:110px; background:rgba(139,92,246,0.12); border:1px solid rgba(139,92,246,0.35); color:#d8b4fe;" data-del-action="open-visit" data-id="${safeId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg> Visite
              </button>
            </div>

            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${safePhoneDigits ? `<button type="button" class="pharma-btn btn-call" style="flex:1; min-width:90px;" data-del-action="call-phone" data-id="${safeId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f472b6" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg> Appeler
              </button>` : ''}

              ${safeWaDigits ? `<button type="button" class="pharma-btn btn-whatsapp" style="flex:1; min-width:96px;" data-del-action="open-whatsapp" data-id="${safeId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="#34d399"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.888-.788-1.489-1.761-1.663-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.5.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.885-9.885 9.885m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>
                WhatsApp
              </button>` : ''}

              <button type="button" class="pharma-btn btn-route" style="flex:1; min-width:86px;" data-del-action="get-route" data-id="${safeId}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg> Y aller
              </button>
              <button type="button" class="pharma-btn" style="flex:1; min-width:116px; background:rgba(59,130,246,0.14); border:1px solid rgba(59,130,246,0.4); color:#93c5fd;" data-del-action="open-actor-pharmacy" data-id="${safeId}" title="Fiche officine & Position GPS">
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

    if (period === 'today') return d.toDateString() === now.toDateString();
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
    if (period === 'year') return d.getFullYear() === now.getFullYear();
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
            promotion_id,
            pharmacy_id,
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

    const filtered = myPromotions.filter(p => isDateInPeriod(p.created_at, currentPromoPeriod));

    if (filtered.length === 0) {
      container.innerHTML = `
        <div style="text-align:center;padding:36px 16px;background:var(--dark-800, rgba(15,23,42,0.7));border-radius:14px;border:1px dashed var(--border-default);">
          <div style="font-size:30px;margin-bottom:8px;">📢</div>
          <div style="font-weight:700;color:#e2e8f0;margin-bottom:4px;">Aucune promotion trouvée pour cette période</div>
          <div style="font-size:12px;color:#94a3b8;margin-bottom:14px;">Créez une nouvelle campagne pour diffuser vos produits aux pharmacies.</div>
          <button type="button" class="btn btn--primary btn--sm" data-del-action="new-promo">+ Créer une Promotion</button>
        </div>`;
      return;
    }

    let html = `
      <div class="pro-table-wrapper">
      <table class="pro-table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Produit &amp; Labo</th>
            <th>Type</th>
            <th>Pharmacies ciblées</th>
            <th>Retours</th>
          </tr>
        </thead>
        <tbody>
    `;

    filtered.forEach((p) => {
      const date = new Date(p.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const targets = p.promotion_targets || [];
      const totalTargets = targets.length;
      const interested = targets.filter(t => t.status === 'interested').length;
      const read = targets.filter(t => t.status !== 'sent').length;

      const pharmaPills = targets.map((t) => {
        const pName = t.pharmacy?.name || 'Pharmacie';
        let badgeClass = 'badge-status--pending';
        let statusText = 'En attente';
        if (t.status === 'interested') { badgeClass = 'badge-status--interested'; statusText = 'Intéressée'; }
        else if (t.status === 'already_stocked') { badgeClass = 'badge-status--pending'; statusText = 'En stock'; }
        else if (t.status === 'ignored') { badgeClass = 'badge-status--cancelled'; statusText = 'Ignorée'; }
        else if (t.status === 'read') { badgeClass = 'badge-status--info'; statusText = 'Vue'; }

        return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 0;border-bottom:1px solid rgba(255,255,255,0.05);">
          <span>${escapeHtml(pName)}</span>
          <span class="badge-status ${badgeClass}" style="font-size:10px;">${escapeHtml(statusText)}</span>
        </div>`;
      }).join('');

      const safeDocLink = (p.document_url && isValidHttpUrl(p.document_url))
        ? `<div style="margin-top:4px;"><a href="${escapeHtml(p.document_url)}" target="_blank" rel="noopener noreferrer" style="font-size:11px;color:#60a5fa;text-decoration:underline;">📎 Fiche produit</a></div>`
        : '';

      html += `
        <tr>
          <td style="white-space:nowrap;font-weight:600;color:#cbd5e1;">${escapeHtml(date)}</td>
          <td>
            <div style="font-weight:700;color:#34d399;font-size:14px;">${escapeHtml(p.product_name)}</div>
            <div style="font-size:12px;color:#94a3b8;display:flex;align-items:center;gap:4px;">
              <span>🏭 ${escapeHtml(p.lab_name)}</span>
            </div>
            ${p.description ? `<div style="font-size:11px;color:#cbd5e1;margin-top:2px;">${escapeHtml(p.description)}</div>` : ''}
            ${safeDocLink}
          </td>
          <td><span class="badge-status badge-status--info">${escapeHtml(p.product_type || 'Médicament')}</span></td>
          <td style="min-width:180px;">
            <div style="max-height:120px;overflow-y:auto;">
              ${pharmaPills || '<span style="color:#94a3b8;font-style:italic;">Aucune cible</span>'}
            </div>
          </td>
          <td style="white-space:nowrap;">
            <div style="font-size:12px;font-weight:700;color:#34d399;">${interested} / ${totalTargets} favorables</div>
            <div style="font-size:11px;color:#94a3b8;">${read} lues</div>
          </td>
        </tr>
      `;
    });

    html += '</tbody></table></div>';
    container.innerHTML = html;
  }

  async function handleSavePromotion(targetType) {
    if (isSavingPromo || !currentDelegate) return;
    if (!pharmaciesInRadius || pharmaciesInRadius.length === 0) {
      return showToast('❌ Aucune pharmacie dans le rayon. Élargissez le rayon ou activez votre GPS.', 'error');
    }

    const lab = ($('promo-lab') || {}).value;
    const name = ($('promo-name') || {}).value?.trim();
    const type = ($('promo-type') || {}).value;
    const desc = ($('promo-desc') || {}).value?.trim();
    const doc = ($('promo-doc') || {}).value?.trim();

    if (!name) return showToast('Veuillez saisir le nom du produit.', 'error');
    if (!lab) return showToast('Veuillez sélectionner un laboratoire.', 'error');
    if (doc && !isValidHttpUrl(doc)) {
      return showToast('Le lien document doit commencer par https:// ou http://.', 'error');
    }

    let specificPharmacyId = null;
    if (targetType === 'specific') {
      specificPharmacyId = ($('promo-specific-pharmacy') || {}).value;
      if (!specificPharmacyId) return showToast('Veuillez sélectionner une pharmacie.', 'error');
    }

    const btn = targetType === 'all' ? $('btn-save-promo-all') : $('btn-save-promo-specific-confirm');
    const oldText = btn ? btn.textContent : '';
    isSavingPromo = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Traitement...'; }

    try {
      const { data: newPromo, error } = await supabase.from('delegate_promotions').insert([{
        delegate_id: currentDelegate.id,
        lab_name: lab,
        product_name: name,
        product_type: type,
        description: desc || null,
        document_url: doc || null
      }]).select().single();
      if (error) throw error;

      if (targetType === 'all') {
        const targetsToInsert = pharmaciesInRadius.map(p => ({
          promotion_id: newPromo.id,
          pharmacy_id: p.id
        }));
        const { error: targetErr } = await supabase.from('promotion_targets').insert(targetsToInsert);
        if (targetErr) throw targetErr;
        showToast('✅ Diffusée à toutes les pharmacies dans le rayon !', 'success');
      } else if (targetType === 'specific') {
        const { error: targetErr } = await supabase.from('promotion_targets').insert([{
          promotion_id: newPromo.id,
          pharmacy_id: specificPharmacyId
        }]);
        if (targetErr) throw targetErr;
        showToast('✅ Envoyée à la pharmacie sélectionnée !', 'success');
      }

      closeNewPromoModal();
      ['promo-name', 'promo-desc', 'promo-doc', 'promo-specific-pharmacy'].forEach((id) => {
        const el = $(id);
        if (el) el.value = '';
      });

      await loadStats();
    } catch (err) {
      showToast('❌ Erreur : ' + (err.message || ''), 'error');
    } finally {
      isSavingPromo = false;
      if (btn) { btn.disabled = false; btn.textContent = oldText; }
    }
  }

  // ── Send Promotion to a Pharmacy ───────────────────────
  function openSendPromo(pharmacyId, pharmacyName) {
    if ($('send-promo-pharmacy-id')) $('send-promo-pharmacy-id').value = pharmacyId;
    if ($('send-promo-pharmacy-name')) $('send-promo-pharmacy-name').value = pharmacyName;

    const select = $('send-promo-select');
    if (select) {
      select.innerHTML = '<option value="">— Choisir —</option>';
      myPromotions.forEach((p) => {
        select.innerHTML += `<option value="${escapeHtml(p.id)}">${escapeHtml(p.product_name)} (${escapeHtml(p.lab_name)})</option>`;
      });
    }
    const modal = $('send-promo-modal');
    if (modal) modal.classList.add('active');
  }

  async function handleConfirmSendPromo() {
    const pharmacyId = ($('send-promo-pharmacy-id') || {}).value;
    const promoId = ($('send-promo-select') || {}).value;

    if (!promoId) return showToast('Veuillez sélectionner une promotion.', 'error');

    const btn = $('btn-confirm-send-promo');
    if (btn) { btn.disabled = true; btn.textContent = 'Envoi...'; }

    try {
      const { error } = await supabase.from('promotion_targets').insert([{
        promotion_id: promoId,
        pharmacy_id: pharmacyId
      }]);
      if (error) {
        if (error.code === '23505') {
          showToast('⚠️ Cette promotion a déjà été envoyée à cette pharmacie.', 'error');
          return;
        }
        throw error;
      }
      showToast('✅ Promotion envoyée !', 'success');
      const modal = $('send-promo-modal');
      if (modal) modal.classList.remove('active');
      await loadStats();
    } catch (err) {
      showToast('❌ Erreur : ' + (err.message || ''), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer'; }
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
      let opts = '';
      for (let h = 7; h <= 21; h++) {
        const val = h.toString().padStart(2, '0');
        opts += `<option value="${val}">${val}h</option>`;
      }
      hourSel.innerHTML = opts;
    }

    if (minSel.options.length === 0) {
      let opts = '';
      for (let m = 0; m < 60; m += 5) {
        const val = m.toString().padStart(2, '0');
        opts += `<option value="${val}">${val} min</option>`;
      }
      minSel.innerHTML = opts;
    }
  }

  function openVisitRequest(pharmacyId, pharmacyName) {
    if ($('visit-pharmacy-id')) $('visit-pharmacy-id').value = pharmacyId;
    if ($('visit-pharmacy-name')) $('visit-pharmacy-name').value = pharmacyName;

    populateVisitTimePickers();

    const now = new Date();
    const tomorrow = new Date(now.getTime() + 86400000);
    const localYmd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

    const dateInput = $('visit-date-only');
    if (dateInput) {
      dateInput.min = localYmd(now);
      dateInput.value = localYmd(tomorrow);
    }

    if ($('visit-hour')) $('visit-hour').value = '10';
    if ($('visit-minute')) $('visit-minute').value = '00';
    if ($('visit-purpose')) $('visit-purpose').value = '';

    const modal = $('visit-modal');
    if (modal) modal.classList.add('active');
  }

  async function handleSendVisit() {
    if (isSendingVisit || !currentDelegate) return;
    const pharmacyId = ($('visit-pharmacy-id') || {}).value;
    const dateOnly = ($('visit-date-only') || {}).value;
    const hour = ($('visit-hour') || {}).value || '10';
    const minute = ($('visit-minute') || {}).value || '00';
    const purpose = ($('visit-purpose') || {}).value?.trim();

    if (!pharmacyId) return showToast('Pharmacie cible invalide.', 'error');
    if (!dateOnly) return showToast('Veuillez choisir une date dans le calendrier.', 'error');

    const proposedDate = new Date(`${dateOnly}T${hour}:${minute}:00`);
    if (isNaN(proposedDate.getTime())) {
      return showToast('Format de date ou heure invalide.', 'error');
    }

    const btn = $('btn-send-visit');
    isSendingVisit = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Envoi...'; }

    try {
      const { error } = await supabase.from('visit_requests').insert([{
        delegate_id: currentDelegate.id,
        pharmacy_id: pharmacyId,
        proposed_date: proposedDate.toISOString(),
        purpose: purpose || 'Visite médicale et présentation de gamme',
        status: 'pending'
      }]);
      if (error) throw error;

      showToast('✅ Demande de visite envoyée avec succès !', 'success');
      const modal = $('visit-modal');
      if (modal) modal.classList.remove('active');

      await loadStats();
      openKpiModal('visits');
    } catch (err) {
      showToast('❌ Erreur : ' + (err.message || ''), 'error');
    } finally {
      isSendingVisit = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer la demande'; }
    }
  }

  // ═══════════════════════════════════════════════════════
  //  VISITES (Historique)
  // ═══════════════════════════════════════════════════════
  async function loadVisits() {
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
      container.innerHTML = '<div style="text-align:center;padding:24px;color:#94a3b8;font-size:13px;background:rgba(15,23,42,0.65);border-radius:12px;">Aucune visite enregistrée pour cette période.</div>';
      return;
    }

    const statusLabels = { pending: 'En attente', confirmed: 'Confirmée', rescheduled: 'Reportée', cancelled: 'Refusée', completed: 'Réalisée' };
    const statusBadges = {
      pending: 'badge-status--pending',
      confirmed: 'badge-status--confirmed',
      rescheduled: 'badge-status--info',
      cancelled: 'badge-status--cancelled',
      completed: 'badge-status--ignored'
    };

    let html = `
      <div class="pro-table-wrapper">
      <table class="pro-table">
        <thead>
          <tr>
            <th>Date &amp; Heure</th>
            <th>Pharmacie</th>
            <th>Objet</th>
            <th>Statut</th>
          </tr>
        </thead>
        <tbody>
    `;

    filtered.forEach((v) => {
      const d = new Date(v.proposed_date || v.created_at);
      const dateFormatted = isNaN(d.getTime()) ? '—' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const timeFormatted = isNaN(d.getTime()) ? '' : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const pharmaName = v.pharmacy?.name || 'Pharmacie';
      const statusLabel = statusLabels[v.status] || String(v.status || 'En attente');
      const badgeClass = statusBadges[v.status] || 'badge-status--ignored';

      html += `
        <tr>
          <td style="white-space:nowrap;">
            <div style="font-weight:700;color:#f1f5f9;">${escapeHtml(dateFormatted)}</div>
            <div style="font-size:12px;color:#34d399;">${escapeHtml(timeFormatted)}</div>
          </td>
          <td>
            <div style="font-weight:700;color:#f1f5f9;">${escapeHtml(pharmaName)}</div>
            ${v.pharmacy?.phone ? `<div style="font-size:11px;color:#94a3b8;">📞 ${escapeHtml(v.pharmacy.phone)}</div>` : ''}
          </td>
          <td style="color:#cbd5e1;">${escapeHtml(v.purpose || 'Présentation de gamme')}</td>
          <td><span class="badge-status ${badgeClass}">${escapeHtml(statusLabel)}</span></td>
        </tr>
      `;
    });

    html += '</tbody></table></div>';
    container.innerHTML = html;
  }

  // ═══════════════════════════════════════════════════════
  //  MODALS KPI DÉTAILLÉS
  // ═══════════════════════════════════════════════════════
  function openKpiModal(type) {
    if (type === 'promos') {
      renderKpiPromosModal();
      const m = $('modal-kpi-promos'); if (m) m.classList.add('active');
    } else if (type === 'visits') {
      renderKpiVisitsModal();
      const m = $('modal-kpi-visits'); if (m) m.classList.add('active');
    } else if (type === 'response') {
      renderKpiResponseModal();
      const m = $('modal-kpi-response'); if (m) m.classList.add('active');
    } else if (type === 'pending') {
      renderKpiPendingModal();
      const m = $('modal-kpi-pending'); if (m) m.classList.add('active');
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
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:#94a3b8;">Aucune promotion diffusée pour le moment.</td></tr>';
      return;
    }

    let rows = '';
    myPromotions.forEach((p) => {
      const date = new Date(p.created_at).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const targets = p.promotion_targets || [];
      const pharmaLines = targets.length > 0
        ? targets.map((t) => {
            const statusLabel = t.status === 'interested' ? '✅ Intéressée' : t.status === 'already_stocked' ? '📦 En stock' : t.status === 'ignored' ? '❌ Ignorée' : '⏳ En attente';
            return `<div style="padding: 3px 0; border-bottom: 1px dashed rgba(255,255,255,0.08); display: flex; justify-content: space-between; gap: 8px;">
              <span>${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</span>
              <span style="font-size: 11px; opacity: 0.9;">${statusLabel}</span>
            </div>`;
          }).join('')
        : '<span style="color:#94a3b8;font-style:italic;">Aucune pharmacie ciblée</span>';

      rows += `
        <tr>
          <td style="font-weight:600;white-space:nowrap;">${escapeHtml(date)}</td>
          <td><strong style="color:#34d399;">${escapeHtml(p.product_name)}</strong></td>
          <td>${escapeHtml(p.lab_name)}</td>
          <td style="min-width:220px;">${pharmaLines}</td>
          <td><span class="badge-status badge-status--confirmed">Diffusée (${targets.length})</span></td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  function renderKpiVisitsModal() {
    const tbody = $('table-body-kpi-visits');
    if (!tbody) return;

    if (allVisits.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:#94a3b8;">Aucune visite planifiée pour le moment.</td></tr>';
      return;
    }

    const statusLabels = { pending: 'En attente', confirmed: 'Confirmée', rescheduled: 'Reportée', cancelled: 'Refusée', completed: 'Réalisée' };
    const statusBadges = {
      pending: 'badge-status--pending',
      confirmed: 'badge-status--confirmed',
      rescheduled: 'badge-status--info',
      cancelled: 'badge-status--cancelled',
      completed: 'badge-status--ignored'
    };

    let rows = '';
    allVisits.forEach((v) => {
      const d = new Date(v.proposed_date || v.created_at);
      const dateStr = isNaN(d.getTime()) ? '—' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' });
      const timeStr = isNaN(d.getTime()) ? '' : d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const pharmaName = v.pharmacy?.name || 'Pharmacie';
      const statusLabel = statusLabels[v.status] || String(v.status || 'En attente');
      const badge = statusBadges[v.status] || 'badge-status--ignored';

      rows += `
        <tr>
          <td style="white-space:nowrap;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span>📅 ${escapeHtml(dateStr)}</span>
              ${v.status === 'confirmed' ? '<span title="Date confirmée par la pharmacie" style="color:#34d399;font-weight:bold;">✓</span>' : ''}
            </div>
          </td>
          <td style="white-space:nowrap;">
            <div style="display:flex;align-items:center;gap:6px;">
              <span>⏰ ${escapeHtml(timeStr)}</span>
              ${v.status === 'confirmed' ? '<span title="Heure confirmée par la pharmacie" style="color:#34d399;font-weight:bold;">✓</span>' : ''}
            </div>
          </td>
          <td>
            <strong>${escapeHtml(pharmaName)}</strong>
            ${v.pharmacy?.phone ? `<div style="font-size:11px;color:#94a3b8;">📞 ${escapeHtml(v.pharmacy.phone)}</div>` : ''}
          </td>
          <td style="color:#cbd5e1;">${escapeHtml(v.purpose || 'Visite médicale')}</td>
          <td><span class="badge-status ${badge}">${escapeHtml(statusLabel)}</span></td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  function renderKpiResponseModal() {
    const tbody = $('table-body-kpi-response');
    if (!tbody) return;

    if (myPromotions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;padding:24px;color:#94a3b8;">Aucune promotion enregistrée.</td></tr>';
      return;
    }

    let rows = '';
    myPromotions.forEach((p) => {
      const targets = p.promotion_targets || [];
      const total = targets.length;
      const favorable = targets.filter(t => t.status === 'interested' || t.status === 'already_stocked');
      const defavorable = targets.filter(t => t.status === 'ignored');
      const sansAvis = targets.filter(t => t.status === 'sent' || t.status === 'read');

      const favNames = favorable.length > 0
        ? favorable.map(t => `<div style="color:#34d399;padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('')
        : '<span style="color:#94a3b8;font-style:italic;">Aucun</span>';

      const defavNames = defavorable.length > 0
        ? defavorable.map(t => `<div style="color:#f87171;padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('')
        : '<span style="color:#94a3b8;font-style:italic;">Aucun</span>';

      const sansAvisNames = sansAvis.length > 0
        ? sansAvis.map(t => `<div style="color:#fbbf24;padding:2px 0;">• ${escapeHtml(t.pharmacy?.name || 'Pharmacie')}</div>`).join('')
        : '<span style="color:#94a3b8;font-style:italic;">Tous ont répondu</span>';

      rows += `
        <tr>
          <td>
            <strong style="color:#34d399;font-size:14px;">${escapeHtml(p.product_name)}</strong>
            <div style="font-size:11px;color:#94a3b8;">🏭 ${escapeHtml(p.lab_name)}</div>
          </td>
          <td style="font-weight:800;font-size:15px;color:#f1f5f9;text-align:center;">${total}</td>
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

    allVisits.filter(v => v.status === 'pending').forEach((v) => {
      const d = new Date(v.proposed_date || v.created_at);
      pendingItems.push({
        pharmaName: v.pharmacy?.name || 'Pharmacie',
        structure: `Rendez-vous visite prévu le ${d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' })} à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`,
        date: new Date(v.created_at || v.proposed_date).toLocaleDateString('fr-FR'),
        phone: v.pharmacy?.phone
      });
    });

    myPromotions.forEach((p) => {
      (p.promotion_targets || []).filter(t => t.status === 'sent' || t.status === 'read').forEach((t) => {
        pendingItems.push({
          pharmaName: t.pharmacy?.name || 'Pharmacie',
          structure: `Retour sur promotion : ${p.product_name} (${p.lab_name})`,
          date: new Date(t.sent_at || p.created_at).toLocaleDateString('fr-FR'),
          phone: t.pharmacy?.phone
        });
      });
    });

    if (pendingItems.length === 0) {
      tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:24px;color:#94a3b8;">Aucune pharmacie en attente actuellement.</td></tr>';
      return;
    }

    let rows = '';
    pendingItems.forEach((item) => {
      const cleanTel = sanitizeTelHref(item.phone);
      rows += `
        <tr>
          <td><strong style="color:#f1f5f9;">${escapeHtml(item.pharmaName)}</strong></td>
          <td><span style="color:#fbbf24;">${escapeHtml(item.structure)}</span></td>
          <td style="white-space:nowrap;color:#cbd5e1;">${escapeHtml(item.date)}</td>
          <td>
            ${cleanTel ? `<a href="tel:${escapeHtml(cleanTel)}" class="btn btn--sm btn--primary" style="padding:4px 10px;font-size:11px;text-decoration:none;">📞 Relancer</a>` : '<span style="color:#94a3b8;font-size:11px;">En attente</span>'}
          </td>
        </tr>
      `;
    });
    tbody.innerHTML = rows;
  }

  // ═══════════════════════════════════════════════════════
  //  STATISTICS (100% Real Data + Fixed promotion_id Select)
  // ═══════════════════════════════════════════════════════
  async function loadStats() {
    if (!currentDelegate) return;

    try {
      const [promosRes, visitsRes] = await Promise.all([
        supabase
          .from('delegate_promotions')
          .select(`
            *,
            promotion_targets (
              id,
              promotion_id,
              pharmacy_id,
              status,
              sent_at,
              read_at,
              responded_at,
              pharmacy:pharmacies ( id, name, city, phone )
            )
          `)
          .eq('delegate_id', currentDelegate.id)
          .order('created_at', { ascending: false }),
        supabase
          .from('visit_requests')
          .select('*, pharmacy:pharmacies(id, name, city, phone)')
          .eq('delegate_id', currentDelegate.id)
          .order('proposed_date', { ascending: false })
      ]);

      if (promosRes.error) throw promosRes.error;
      if (visitsRes.error) throw visitsRes.error;

      myPromotions = promosRes.data || [];
      allVisits = visitsRes.data || [];

      const targets = [];
      myPromotions.forEach((p) => {
        (p.promotion_targets || []).forEach((t) => {
          targets.push(Object.assign({ promotion_id: p.id }, t));
        });
      });
      allTargets = targets;

      const setVal = (id, val) => { const el = $(id); if (el) el.textContent = val; };
      setVal('stat-total-promos', myPromotions.length);
      setVal('stat-total-visits', allVisits.length);

      const pendingVisitsCount = allVisits.filter(v => v.status === 'pending').length;
      const pendingPromosCount = targets.filter(t => t.status === 'sent' || t.status === 'read').length;
      setVal('stat-pending-count', pendingVisitsCount + pendingPromosCount);

      const favorableCount = targets.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
      const ratePct = targets.length > 0 ? Math.round((favorableCount / targets.length) * 100) : 0;
      setVal('stat-response-rate', `${ratePct}%`);

      renderPromotionsList();
      renderVisitHistory();
      renderPromoTracking(myPromotions, targets);

      if (activePanel === 'stats' || chartRenderRequested) {
        await renderStatsChart(targets);
      }
    } catch (err) {
      console.error('Load stats error:', err);
      showToast('❌ Impossible de charger vos statistiques.', 'error');
    }
  }

  function renderPromoTracking(promos, targets) {
    const container = $('promo-tracking-list');
    if (!container || !promos) return;

    if (promos.length === 0) {
      container.innerHTML = '<div style="text-align:center;padding:24px;color:#94a3b8;font-size:13px;background:rgba(15,23,42,0.65);border-radius:12px;">Aucune promotion envoyée pour le moment.</div>';
      return;
    }

    let html = '';
    promos.forEach((p) => {
      const myTargets = targets.filter(t => String(t.promotion_id) === String(p.id));
      const sent = myTargets.length;
      const read = myTargets.filter(t => t.status !== 'sent').length;
      const interested = myTargets.filter(t => t.status === 'interested').length;
      const stocked = myTargets.filter(t => t.status === 'already_stocked').length;
      const pct = sent > 0 ? Math.round((interested / sent) * 100) : 0;
      const barWidth = sent > 0 ? Math.round((read / sent) * 100) : 0;

      html += '<div style="background:rgba(15,23,42,0.75);border:1px solid var(--border-default);border-radius:14px;padding:14px;margin-bottom:10px;">';
      html += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">';
      html += '<strong style="color:#34d399;font-size:14.5px;">' + escapeHtml(p.product_name) + '</strong>';
      html += '<span style="color:#94a3b8;font-size:12px;">' + escapeHtml(p.lab_name) + '</span>';
      html += '</div>';

      html += '<div style="background:rgba(255,255,255,0.08);border-radius:8px;height:8px;margin-bottom:10px;overflow:hidden;">';
      html += '<div style="background:linear-gradient(90deg,#059669,#10b981);height:100%;width:' + barWidth + '%;border-radius:8px;transition:width 0.5s ease;"></div>';
      html += '</div>';

      html += '<div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;">';
      html += '<span style="color:#cbd5e1;">Envoyées : <strong style="color:#60a5fa;">' + sent + '</strong></span>';
      html += '<span style="color:#cbd5e1;">Lues : <strong style="color:#c084fc;">' + read + '</strong></span>';
      html += '<span style="color:#cbd5e1;">Intéressées : <strong style="color:#34d399;">' + interested + '</strong></span>';
      html += '<span style="color:#cbd5e1;">En stock : <strong style="color:#fbbf24;">' + stocked + '</strong></span>';
      html += '<span style="color:#cbd5e1;">Taux d\'intérêt : <strong style="color:#34d399;">' + pct + '%</strong></span>';
      html += '</div></div>';
    });
    container.innerHTML = html;
  }

  function setChartEmptyState(canvasId, emptyMessage) {
    const canvas = $(canvasId);
    if (!canvas || !canvas.parentElement) return;
    const parent = canvas.parentElement;
    let msgEl = parent.querySelector('.chart-empty-msg');
    if (emptyMessage) {
      if (window.PGCharts && typeof window.PGCharts.destroyChart === 'function') {
        window.PGCharts.destroyChart(canvasId);
      }
      canvas.style.display = 'none';
      if (!msgEl) {
        msgEl = document.createElement('div');
        msgEl.className = 'chart-empty-msg';
        msgEl.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:16px;color:#94a3b8;font-size:12.5px;line-height:1.5;';
        parent.appendChild(msgEl);
      }
      msgEl.textContent = emptyMessage;
      msgEl.style.display = 'flex';
    } else {
      canvas.style.display = 'block';
      if (msgEl) msgEl.style.display = 'none';
    }
  }

  async function renderStatsChart(targets) {
    chartRenderRequested = true;
    const realTargets = Array.isArray(targets) ? targets : [];
    const counts = { sent: 0, read: 0, interested: 0, already_stocked: 0, ignored: 0 };
    realTargets.forEach((t) => {
      if (counts[t.status] !== undefined) counts[t.status]++;
    });

    // Build genuine 7-day rolling window from actual Supabase timestamps
    const dayKeys = [];
    const dayLabels = [];
    const dayNames = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
    const now = new Date();
    for (let offset = 6; offset >= 0; offset--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      dayKeys.push(key);
      dayLabels.push(`${dayNames[d.getDay()]} ${String(d.getDate()).padStart(2, '0')}`);
    }

    const promoByDay = new Array(7).fill(0);
    const visitsFavByDay = new Array(7).fill(0);

    const toKey = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    realTargets.forEach((t) => {
      const k = toKey(t.sent_at || t.created_at);
      const idx = dayKeys.indexOf(k);
      if (idx >= 0) promoByDay[idx]++;
      if (t.status === 'interested' || t.status === 'already_stocked') {
        const rk = toKey(t.responded_at || t.sent_at);
        const rIdx = dayKeys.indexOf(rk);
        if (rIdx >= 0) visitsFavByDay[rIdx]++;
      }
    });

    allVisits.forEach((v) => {
      const k = toKey(v.proposed_date || v.created_at);
      const idx = dayKeys.indexOf(k);
      if (idx >= 0) visitsFavByDay[idx]++;
    });

    const hasTrendData = promoByDay.some(v => v > 0) || visitsFavByDay.some(v => v > 0);
    const hasDistData = realTargets.length > 0;

    const prodCounts = {};
    (myPromotions || []).forEach((p) => {
      const k = p.product_name || 'Spécialité';
      const cnt = (p.promotion_targets && p.promotion_targets.length) || 0;
      if (cnt > 0) prodCounts[k] = (prodCounts[k] || 0) + cnt;
    });
    const topEntries = Object.entries(prodCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);

    if (!hasTrendData && !hasDistData && topEntries.length === 0) {
      setChartEmptyState('delegate-chart-trend', 'Aucune activité enregistrée sur les 7 derniers jours.');
      setChartEmptyState('delegate-chart', 'Aucun retour d\'officine enregistré pour le moment.');
      setChartEmptyState('delegate-chart-top', 'Diffusez votre première promotion pour suivre le top des spécialités.');
      return;
    }

    try {
      await window.PGLoadChartJs();
    } catch (e) {
      console.warn('Chart.js lazy-load failed:', e);
      return;
    }

    if (!window.PGCharts) return;

    if (hasTrendData) {
      setChartEmptyState('delegate-chart-trend', null);
      window.PGCharts.renderTrendChart('delegate-chart-trend', {
        type: 'bar',
        labels: dayLabels,
        datasets: [
          {
            label: 'Officines Ciblées (Promos)',
            data: promoByDay,
            color: '#10b981',
            bgColor: 'rgba(16, 185, 129, 0.55)'
          },
          {
            label: 'Visites & Retours Favorables',
            data: visitsFavByDay,
            color: '#fbbf24',
            bgColor: 'rgba(251, 191, 36, 0.45)'
          }
        ]
      });
    } else {
      setChartEmptyState('delegate-chart-trend', 'Aucune activité enregistrée sur les 7 derniers jours.');
    }

    if (hasDistData) {
      setChartEmptyState('delegate-chart', null);
      window.PGCharts.renderDistributionChart('delegate-chart', {
        labels: ['Envoyées', 'Lues', 'Intéressées', 'Déjà en stock', 'Ignorées'],
        data: [counts.sent, counts.read, counts.interested, counts.already_stocked, counts.ignored],
        colors: ['#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#6b7280']
      });
    } else {
      setChartEmptyState('delegate-chart', 'Aucun retour d\'officine enregistré pour le moment.');
    }

    if (topEntries.length > 0) {
      setChartEmptyState('delegate-chart-top', null);
      window.PGCharts.renderHorizontalBarChart('delegate-chart-top', {
        label: 'Officines atteintes',
        labels: topEntries.map(e => e[0]),
        data: topEntries.map(e => e[1])
      });
    } else {
      setChartEmptyState('delegate-chart-top', 'Aucune spécialité promue ciblant des officines.');
    }
  }

  // ═══════════════════════════════════════════════════════
  //  REPORTS (PDF & CSV via Lazy-Loaded PGReports + Paywall)
  // ═══════════════════════════════════════════════════════
  function exportDelegateStatsPDF() {
    const runExport = async () => {
      try {
        await window.PGLoadHtml2Pdf();
        await window.PGLoadReports();
      } catch (e) {
        showToast('❌ Impossible de charger le module PDF.', 'error');
        return;
      }
      if (!window.PGReports) return;
      const delName = currentDelegate ? `${currentDelegate.first_name || ''} ${currentDelegate.last_name || ''}`.trim() : 'Délégué Médical';
      const favorableCount = allTargets.filter(t => t.status === 'interested' || t.status === 'already_stocked').length;
      const ratePct = allTargets.length > 0 ? Math.round((favorableCount / allTargets.length) * 100) : 0;

      window.PGReports.exportPDF({
        filename: `Rapport_Delegue_${(currentDelegate && currentDelegate.last_name) || 'Pro'}_${new Date().toISOString().slice(0, 10)}.pdf`,
        title: 'RAPPORT D\'ACTIVITÉ DÉLÉGUÉ MÉDICAL & LABORATOIRES',
        subtitle: `Laboratoires représentés : ${sessionLabs.join(', ') || 'Non renseigné'}`,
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
            rows: myPromotions.map((p) => {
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
            rows: allVisits.map((v) => [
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
    const runCsv = async () => {
      try {
        await window.PGLoadReports();
      } catch (e) {
        showToast('❌ Impossible de charger le module CSV.', 'error');
        return;
      }
      if (!window.PGReports) return;
      const rows = [];
      myPromotions.forEach((p) => {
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
      allVisits.forEach((v) => {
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
  //  GROSSISTES-RÉPARTITEURS (Réels via RPC Supabase)
  // ═══════════════════════════════════════════════════════
  async function loadDelegateWholesalers() {
    const container = $('delegate-wholesalers-list');
    if (!container || !currentDelegate) return;

    try {
      const { data, error } = await supabase.rpc('get_public_wholesalers_directory');
      if (error) throw error;
      loadedWholesalers = Array.isArray(data) ? data : [];

      if (loadedWholesalers.length > 0) {
        const wsIds = loadedWholesalers.map(w => w.id).filter(Boolean);
        const [catRes, campRes] = await Promise.all([
          supabase.from('wholesaler_catalog').select('wholesaler_id, stock_quantity').in('wholesaler_id', wsIds).gt('stock_quantity', 0).limit(1000),
          supabase.from('wholesaler_campaigns').select('id, wholesaler_id, title, product_name, lab_name, offer_details, target_audience').in('wholesaler_id', wsIds).eq('is_active', true).limit(200)
        ]);
        loadedWholesalerCatalog = (!catRes.error && Array.isArray(catRes.data)) ? catRes.data : [];
        loadedWholesalerCampaigns = (!campRes.error && Array.isArray(campRes.data)) ? campRes.data : [];
      } else {
        loadedWholesalerCatalog = [];
        loadedWholesalerCampaigns = [];
      }

      renderDelegateWholesalers();
    } catch (err) {
      console.error('Load wholesalers error:', err);
      container.innerHTML = '<div style="text-align:center;padding:24px;color:#fca5a5;font-size:13px;">Impossible de charger l\'annuaire des grossistes pour le moment.</div>';
    }
  }

  function renderDelegateWholesalers() {
    const container = $('delegate-wholesalers-list');
    if (!container) return;

    if (!loadedWholesalers || loadedWholesalers.length === 0) {
      container.innerHTML = `
        <div style="text-align:center;padding:32px 16px;background:rgba(15,23,42,0.7);border:1px dashed var(--border-default);border-radius:14px;color:#94a3b8;">
          <div style="font-size:28px;margin-bottom:8px;">🏭</div>
          <div style="font-weight:700;color:#e2e8f0;margin-bottom:4px;">Aucun grossiste-répartiteur vérifié enregistré</div>
          <div style="font-size:12px;">Dès qu'un grossiste agréé DPML active son compte Pharma-Garde, son catalogue et ses arrivages B2B apparaîtront ici en temps réel.</div>
        </div>`;
      return;
    }

    container.innerHTML = loadedWholesalers.map((ws) => {
      const wsId = escapeHtml(ws.id);
      const inStockCount = loadedWholesalerCatalog.filter(c => String(c.wholesaler_id) === String(ws.id) && Number(c.stock_quantity) > 0).length;
      const wsCamps = loadedWholesalerCampaigns.filter(c => String(c.wholesaler_id) === String(ws.id) && (c.target_audience === 'both' || c.target_audience === 'delegates'));
      const cleanWa = sanitizePhoneDigits(ws.whatsapp || ws.phone);
      const delLabsStr = sessionLabs.length > 0 ? sessionLabs.join(', ') : 'nos gammes laboratoires';
      const waText = encodeURIComponent(`Bonjour ${ws.company_name || ''}, je suis Délégué Médical (${delLabsStr}) sur Pharma-Garde. Je souhaite faire le point sur la disponibilité stock de nos références.`);
      const zones = Array.isArray(ws.delivery_zones) && ws.delivery_zones.length > 0 ? ws.delivery_zones.join(', ') : (ws.city || 'Non renseigné');

      return `
        <div style="background:rgba(15,23,42,0.9);border:1px solid rgba(251,191,36,0.28);border-radius:14px;padding:16px;">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:15px;color:#fbbf24;">🏭 ${escapeHtml(ws.company_name)}</strong>
                ${ws.wholesaler_code ? `<span style="font-size:10.5px;padding:2px 8px;border-radius:999px;background:rgba(6,182,212,0.18);color:#22d3ee;font-weight:800;">${escapeHtml(ws.wholesaler_code)}</span>` : ''}
              </div>
              <div style="font-size:12px;color:#cbd5e1;margin-top:3px;">
                📍 ${escapeHtml(ws.address || ws.city || '')} · 🚚 Zones : ${escapeHtml(zones)}
              </div>
            </div>
            <span style="font-size:11px;font-weight:800;padding:4px 10px;border-radius:999px;background:${inStockCount > 0 ? 'rgba(16,185,129,0.18)' : 'rgba(148,163,184,0.14)'};color:${inStockCount > 0 ? '#34d399' : '#cbd5e1'};border:1px solid ${inStockCount > 0 ? 'rgba(16,185,129,0.4)' : 'rgba(148,163,184,0.3)'};">
              ${inStockCount > 0 ? '🟢 ' + inStockCount + ' réf. en stock' : 'Catalogue en cours'}
            </span>
          </div>

          ${wsCamps.length > 0 ? `
            <div style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.25);border-radius:10px;padding:10px 12px;margin-bottom:10px;">
              <div style="font-size:11px;font-weight:800;color:#34d399;text-transform:uppercase;margin-bottom:4px;">📢 Arrivages &amp; Campagnes B2B en cours :</div>
              ${wsCamps.map((c) => `
                <div style="font-size:12px;color:#e2e8f0;padding:3px 0;">
                  • <strong>${escapeHtml(c.product_name || c.title)}</strong>${c.lab_name ? ` (${escapeHtml(c.lab_name)})` : ''}${c.offer_details ? ` — <span style="color:#fbbf24;">${escapeHtml(c.offer_details)}</span>` : ''}
                </div>
              `).join('')}
            </div>
          ` : ''}

          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn--secondary btn--sm" style="color:#93c5fd;border-color:rgba(96,165,250,0.4);font-weight:800;" data-del-action="open-actor-wholesaler" data-id="${wsId}">
              🪪 Identité &amp; Position GPS
            </button>
            ${cleanWa ? `
              <a href="https://wa.me/237${cleanWa}?text=${waText}" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm" style="flex:1;min-width:160px;background:linear-gradient(135deg,#10b981,#059669);text-decoration:none;text-align:center;font-weight:800;">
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
  //  STOCK ALERTS FROM PHARMACIES (100% Real, Zero Demo Data)
  // ═══════════════════════════════════════════════════════
  async function loadStockAlerts() {
    const container = $('stock-alerts-list');
    if (!container || !userLat || !userLng) return;

    try {
      const { data: alerts, error } = await supabase
        .from('stock_alerts')
        .select('id, product_name, urgency, message, pharmacy_id, pharmacy_lat, pharmacy_lng, radius, created_at, pharmacy:pharmacy_id(id, name, phone, address, city, quarter, lat, lng)')
        .eq('is_resolved', false)
        .order('created_at', { ascending: false })
        .limit(30);

      if (error) throw error;

      const nearbyAlerts = (alerts || []).filter((a) => {
        const lat = Number(a.pharmacy_lat || (a.pharmacy && a.pharmacy.lat));
        const lng = Number(a.pharmacy_lng || (a.pharmacy && a.pharmacy.lng));
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true;
        return haversine(userLat, userLng, lat, lng) <= (Number(a.radius) || 20);
      });

      loadedStockAlerts = nearbyAlerts;

      const badge = $('alerts-badge');
      if (badge) {
        badge.textContent = String(nearbyAlerts.length);
        badge.style.display = nearbyAlerts.length > 0 ? 'flex' : 'none';
      }

      if (nearbyAlerts.length === 0) {
        container.innerHTML = `
          <div style="text-align:center;padding:32px 16px;background:rgba(15,23,42,0.7);border:1px dashed var(--border-default);border-radius:14px;color:#94a3b8;">
            <div style="font-size:28px;margin-bottom:8px;">✅</div>
            <div style="font-weight:700;color:#e2e8f0;margin-bottom:4px;">Aucune rupture de stock signalée dans votre secteur</div>
            <div style="font-size:12px;">Les alertes émises par les officines partenaires apparaîtront automatiquement ici.</div>
          </div>`;
        return;
      }

      const urgencyColors = { normal: '#3b82f6', urgent: '#f59e0b', critical: '#ef4444' };
      const urgencyLabels = { normal: 'Normale', urgent: 'Urgente', critical: 'Critique' };

      container.innerHTML = nearbyAlerts.map((a, idx) => {
        const pharma = a.pharmacy || {};
        const pName = pharma.name || a.pharmacy_name || 'Pharmacie';
        const color = urgencyColors[a.urgency] || '#f59e0b';
        const label = urgencyLabels[a.urgency] || String(a.urgency || 'Urgente');
        const timeAgo = getTimeAgo(a.created_at);
        const lat = Number(a.pharmacy_lat || pharma.lat);
        const lng = Number(a.pharmacy_lng || pharma.lng);
        const distText = (Number.isFinite(lat) && Number.isFinite(lng))
          ? haversine(userLat, userLng, lat, lng).toFixed(1) + ' km'
          : 'Secteur local';
        const cleanTel = sanitizeTelHref(pharma.phone || '');
        const hasPharmacyId = Boolean(pharma.id || a.pharmacy_id);

        return '<div style="background:rgba(15,23,42,0.85);border:1px solid ' + color + '44;border-radius:14px;padding:16px;margin-bottom:10px;border-left:4px solid ' + color + ';">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">' +
            '<strong style="color:#f8fafc;font-size:15px;">💊 ' + escapeHtml(a.product_name) + '</strong>' +
            '<span style="background:' + color + '22;color:' + color + ';padding:3px 10px;border-radius:10px;font-size:11px;font-weight:700;white-space:nowrap;">' + escapeHtml(label) + '</span>' +
          '</div>' +
          '<div style="font-size:13px;color:#34d399;font-weight:700;margin-bottom:6px;">✚ ' + escapeHtml(pName) + ' — 📏 ' + escapeHtml(distText) + '</div>' +
          (a.message ? '<div style="font-size:13px;color:#cbd5e1;margin-bottom:10px;font-style:italic;">' + escapeHtml(a.message) + '</div>' : '') +
          '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">' +
            '<span style="font-size:11px;color:#94a3b8;">' + escapeHtml(timeAgo) + '</span>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              '<button type="button" class="btn btn--secondary btn--sm" style="font-size:11px;color:#93c5fd;border-color:rgba(96,165,250,0.4);" data-del-action="open-alert-actor" data-alert-idx="' + idx + '">🪪 Identité &amp; GPS</button>' +
              (hasPharmacyId ? '<button type="button" class="btn btn--primary btn--sm" style="font-size:11px;background:linear-gradient(135deg,#10b981,#059669);" data-del-action="open-alert-visit" data-alert-idx="' + idx + '">📅 Planifier Visite</button>' : '') +
              (cleanTel ? '<a href="tel:' + escapeHtml(cleanTel) + '" class="btn btn--secondary btn--sm" style="font-size:11px;text-decoration:none;">📞 Appeler</a>' : '') +
            '</div>' +
          '</div>' +
        '</div>';
      }).join('');
    } catch (err) {
      console.error('Stock alerts error:', err);
      container.innerHTML = '<div style="text-align:center;padding:24px;color:#fca5a5;font-size:13px;">Impossible de charger les alertes de rupture pour le moment.</div>';
    }
  }

  function getTimeAgo(dateStr) {
    const t = new Date(dateStr).getTime();
    if (isNaN(t)) return '';
    const diff = Math.max(0, Date.now() - t);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'À l\'instant';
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
    ['pharmacies', 'promotions', 'wholesalers', 'stats', 'alerts'].forEach((p) => {
      const el = $('panel-' + p);
      if (el) el.style.display = (p === panel) ? 'block' : 'none';
    });

    const btnMap = {
      pharmacies: 'btn-pharmacies',
      promotions: 'btn-promotions',
      wholesalers: 'btn-wholesalers',
      stats: 'btn-stats',
      alerts: 'btn-alerts'
    };
    Object.entries(btnMap).forEach(([key, id]) => {
      const el = $(id);
      if (el) {
        const isActive = key === panel;
        el.classList.toggle('active', isActive);
        el.classList.toggle('action-btn-active', isActive);
        el.setAttribute('aria-selected', isActive ? 'true' : 'false');
      }
    });

    if (panel === 'alerts') loadStockAlerts();
    if (panel === 'wholesalers') loadDelegateWholesalers();
    if (panel === 'stats') loadStats();

    const sheet = $('bottom-sheet');
    if (sheet) {
      sheet.classList.toggle('stats-fullscreen', panel === 'stats');
    }
  }

  // ═══════════════════════════════════════════════════════
  //  BOTTOM SHEET DRAG
  // ═══════════════════════════════════════════════════════
  function initBottomSheetDrag() {
    const sheet = $('bottom-sheet');
    const handle = $('sheet-handle');
    if (!sheet || !handle) return;

    let startY = 0;
    let startHeight = 0;
    const minHeight = 180;

    handle.addEventListener('touchstart', (e) => {
      if (!e.touches || !e.touches[0]) return;
      startY = e.touches[0].clientY;
      startHeight = sheet.offsetHeight;
      sheet.style.transition = 'none';
    }, { passive: true });

    handle.addEventListener('touchmove', (e) => {
      if (!e.touches || !e.touches[0]) return;
      const maxHeight = window.innerHeight * 0.85;
      const diff = startY - e.touches[0].clientY;
      const newHeight = Math.max(minHeight, Math.min(maxHeight, startHeight + diff));
      sheet.style.height = newHeight + 'px';
    }, { passive: true });

    handle.addEventListener('touchend', () => {
      const maxHeight = window.innerHeight * 0.85;
      sheet.style.transition = 'height 0.3s ease';
      const height = sheet.offsetHeight;
      if (height > maxHeight * 0.6) sheet.style.height = maxHeight + 'px';
      else if (height < minHeight * 1.5) sheet.style.height = minHeight + 'px';
    }, { passive: true });
  }

  async function handleSaveSettings() {
    if (isSavingSettings || !currentDelegate) return;
    const firstName = ($('settings-firstname') || {}).value?.trim();
    const lastName = ($('settings-lastname') || {}).value?.trim();
    const rawPhone = ($('settings-phone') || {}).value?.trim() || '';
    const phone = rawPhone ? sanitizePhoneDigits(rawPhone) : '';

    if (!firstName || !lastName) return showToast('Nom et prénom obligatoires.', 'error');
    if (phone && !/^[26]\d{8}$/.test(phone)) {
      return showToast('Numéro de téléphone camerounais invalide (9 chiffres).', 'error');
    }

    const btn = $('settings-save');
    isSavingSettings = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Enregistrement...'; }

    try {
      const { error } = await supabase.from('delegates').update({
        first_name: firstName,
        last_name: lastName,
        phone: phone || null
      }).eq('id', currentDelegate.id);
      if (error) throw error;

      currentDelegate.first_name = firstName;
      currentDelegate.last_name = lastName;
      currentDelegate.phone = phone;
      saveSession(currentDelegate, sessionLabs);
      updateDelegateProfileUI();

      showToast('✅ Profil mis à jour !', 'success');
      closeSettingsPanel();
    } catch (err) {
      showToast('❌ Erreur : ' + (err.message || ''), 'error');
    } finally {
      isSavingSettings = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Enregistrer'; }
    }
  }

  // ═══════════════════════════════════════════════════════
  //  ROUTING ON MAP
  // ═══════════════════════════════════════════════════════
  async function getRoute(lat, lng, pharmName) {
    if (!userLat || !userLng) {
      const pos = (typeof Geolocation !== 'undefined' && typeof Geolocation.getPosition === 'function')
        ? Geolocation.getPosition()
        : null;
      if (pos && pos.lat && pos.lng) {
        userLat = pos.lat;
        userLng = pos.lng;
      } else {
        return showToast('Veuillez d\'abord détecter votre position.', 'error');
      }
    }

    if (!delegateMap) {
      const url = 'https://www.google.com/maps/dir/?api=1&origin=' + encodeURIComponent(userLat + ',' + userLng) + '&destination=' + encodeURIComponent(lat + ',' + lng) + '&travelmode=driving';
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }

    if (!pharmName) {
      const found = (allPharmacies && allPharmacies.length > 0)
        ? allPharmacies.find(p => Math.abs(Number(p.lat) - lat) < 0.0001 && Math.abs(Number(p.lng) - lng) < 0.0001)
        : null;
      pharmName = found ? found.name : 'Pharmacie';
    }

    clearRoute();
    showToast('Calcul de l\'itinéraire...', 'info');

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
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.routes && data.routes.length > 0) {
          const route = data.routes[0];
          routeCoords = route.geometry.coordinates.map(c => [c[1], c[0]]);
          distKm = (route.distance / 1000).toFixed(1);
          durationMin = Math.round(route.duration / 60) || 1;
        }
      }
    } catch (e) {
      console.warn('OSRM routing fetch failed, falling back to direct line', e);
    }

    if (!routeCoords || routeCoords.length === 0) {
      routeCoords = [[userLat, userLng], [lat, lng]];
      distKm = haversine(userLat, userLng, lat, lng).toFixed(1);
      durationMin = Math.max(1, Math.round((parseFloat(distKm) / 30) * 60));
    }

    const routeOutline = L.polyline(routeCoords, {
      color: '#1e3a8a',
      weight: 9,
      opacity: 0.55,
      lineCap: 'round',
      lineJoin: 'round'
    });
    const routeLine = L.polyline(routeCoords, {
      color: '#3b82f6',
      weight: 5,
      opacity: 0.95,
      lineCap: 'round',
      lineJoin: 'round',
      dashArray: (routeCoords.length === 2) ? '8, 8' : undefined
    });
    const destIcon = L.divIcon({
      className: 'dest-marker-pulse',
      html: '<div style="width:32px;height:32px;background:#10b981;border:3px solid #ffffff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;box-shadow:0 0 16px rgba(16,185,129,0.85);">🎯</div>',
      iconSize: [32, 32],
      iconAnchor: [16, 16]
    });
    const destMarker = L.marker([lat, lng], { icon: destIcon });

    routeLayer = L.featureGroup([routeOutline, routeLine, destMarker]).addTo(delegateMap);
    delegateMap.fitBounds(routeLayer.getBounds(), { padding: [60, 60], maxZoom: 16 });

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
    const bottomSheet = $('bottom-sheet');
    if (bottomSheet) bottomSheet.classList.remove('collapsed');
  }

  function showRouteBanner(pharmName, distKm, durationMin, lat, lng) {
    let banner = $('delegate-route-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'delegate-route-banner';
      banner.className = 'delegate-route-card';
      document.body.appendChild(banner);
    }

    const gmapsUrl = 'https://www.google.com/maps/dir/?api=1&origin=' + encodeURIComponent(userLat + ',' + userLng) + '&destination=' + encodeURIComponent(lat + ',' + lng) + '&travelmode=driving';

    banner.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px;">
        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
          <span style="font-size: 22px; flex-shrink: 0;">🗺️</span>
          <div style="min-width: 0;">
            <div style="font-weight: 800; font-size: 14px; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(pharmName)}</div>
            <div style="font-size: 12px; color: var(--emerald-400); font-weight: 700;">
              <span>📍 ${escapeHtml(distKm)} km</span> • <span>⏱️ ~${escapeHtml(durationMin)} min</span>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn--icon" data-del-action="clear-route" title="Fermer l'itinéraire" aria-label="Fermer l'itinéraire" style="width: 28px; height: 28px; padding: 0; flex-shrink: 0;">✕</button>
      </div>
      <div style="display: flex; gap: 8px;">
        <a href="${gmapsUrl}" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm" style="flex: 1; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; padding: 8px 12px; font-weight: 700;">
          <span>🧭</span> <span>Guidage GPS (Google Maps)</span>
        </a>
        <button type="button" class="btn btn--secondary btn--sm" data-del-action="clear-route" style="font-size: 12px; padding: 8px 12px;">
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
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function showToast(message, type) {
    type = type || 'success';
    const toast = document.getElementById('toast');
    const msgEl = document.getElementById('toast-message');
    if (!toast || !msgEl) return;
    toast.className = 'toast toast--' + type;
    msgEl.textContent = (window.I18n && typeof I18n.translateText === 'function')
      ? I18n.translateText(String(message || ''))
      : message;
    toast.classList.add('show');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('show'), 3500);
  }

  function populateLabSelect(selectId) {
    const select = $(selectId);
    if (!select) return;
    const currentVal = select.value;
    select.innerHTML = '<option value="">— Sélectionner un laboratoire —</option>';
    sessionLabs.forEach((lab) => {
      select.innerHTML += `<option value="${escapeHtml(lab)}">${escapeHtml(lab)}</option>`;
    });
    if (currentVal) select.value = currentVal;
  }

  // ── Open Pharmacy Interaction Profile (mutual history) ──
  function openPharmacyDetail(pharmacyId) {
    if (!pharmacyId || typeof PGConnect === 'undefined' || !currentDelegate) return;
    const p = findPharmacyById(pharmacyId);
    if (!p) return;

    const pharmacyPromos = myPromotions.filter((promo) => {
      const targets = promo.promotion_targets || [];
      return targets.some(t => String(t.pharmacy_id) === String(pharmacyId) || (t.pharmacy && String(t.pharmacy.id) === String(pharmacyId)));
    });

    const pharmacyVisits = allVisits.filter(v => String(v.pharmacy_id) === String(pharmacyId) || (v.pharmacy && String(v.pharmacy.id) === String(pharmacyId)));

    const events = [];
    pharmacyPromos.forEach((pr) => {
      const tgt = (pr.promotion_targets || []).find(t => String(t.pharmacy_id) === String(pharmacyId) || (t.pharmacy && String(t.pharmacy.id) === String(pharmacyId))) || {};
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

    pharmacyVisits.forEach((v) => {
      const statusLabel = v.status === 'confirmed' ? 'Confirmée' : v.status === 'rescheduled' ? 'Reportée' : v.status === 'cancelled' ? 'Refusée' : 'En attente';
      const tone = v.status === 'confirmed' ? 'green' : v.status === 'cancelled' ? 'red' : 'gold';
      events.push({
        at: v.proposed_date || v.created_at,
        icon: '📅',
        title: 'Rendez-vous visite médicale',
        text: `Motif : ${v.purpose || 'Présentation de gamme'}. Date : ${new Date(v.proposed_date).toLocaleString('fr-FR')}`,
        status: statusLabel,
        tone: tone,
        side: 'mine'
      });
    });

    const st = resolvePharmacyState(p);
    PGConnect.openConversation({
      myRole: 'delegate',
      pharmacyId: p.id,
      delegateId: currentDelegate.id,
      contact: {
        name: p.name,
        subtitle: p.address || [p.quarter, p.city].filter(Boolean).join(', '),
        avatarUrl: '',
        variant: 'pharmacy',
        chips: st.isGuard ? ['De Garde 🌙'] : (st.isOpen ? ['Ouverte'] : ['Fermée']),
        phone: p.phone,
        whatsapp: p.whatsapp || p.phone,
        details: [
          { label: 'Adresse', value: p.address || p.quarter || 'Non renseignée' },
          { label: 'Ville', value: p.city || 'Non renseignée' },
          { label: 'Horaires', value: p.hours || 'Non précisés' },
          { label: 'Téléphone', value: p.phone || 'Non renseigné' },
          { label: 'WhatsApp', value: p.whatsapp || p.phone || 'Non renseigné' }
        ]
      },
      events: events,
      stats: [
        { label: 'Promos envoyées', value: pharmacyPromos.length },
        { label: 'Visites', value: pharmacyVisits.length },
        { label: 'Distance', value: (userLat && userLng ? haversine(userLat, userLng, Number(p.lat), Number(p.lng)).toFixed(1) + ' km' : '-') }
      ]
    });
  }

  // ═══════════════════════════════════════════════════════
  //  PUBLIC API (No backdoors, no fake automations)
  // ═══════════════════════════════════════════════════════
  window.DelegateApp = {
    clearSession,
    handleLogout,
    openSendPromo,
    openVisitRequest,
    getRoute,
    clearRoute,
    openDetail: openPharmacyDetail,
    updateProfile: updateDelegateProfileUI,
    pickAvatarCamera: handleAvatarCamera,
    pickAvatarGallery: handleAvatarGallery,
    getLoadedPharmacies: () => allPharmacies.slice(),
    getCurrentCoords: () => ({ lat: userLat, lng: userLng })
  };

  // ── Real-time subscription (single tracked channel, cleaned on logout) ──
  function subscribeToDelegateUpdates() {
    if (!currentDelegate || typeof supabase === 'undefined' || typeof supabase.channel !== 'function') return;
    unsubscribeRealtime();

    delegateRealtimeChannel = supabase
      .channel('delegate_updates_' + currentDelegate.id)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'promotion_targets'
      }, (payload) => {
        if (!payload || !payload.new) return;
        const belongsToMe = myPromotions.some(p => String(p.id) === String(payload.new.promotion_id));
        if (!belongsToMe) return;
        loadStats();
        const status = payload.new.status;
        if (status === 'interested') {
          showToast('✅ Une pharmacie est intéressée par votre promotion !', 'success');
          if (window.PGNotify && PGNotify.alert) PGNotify.alert('🎁 Officine intéressée !', { body: 'Une pharmacie a marqué son intérêt pour votre offre.', tag: 'pg_del_promo_' + payload.new.id, url: '/delegue.html' });
        } else if (status === 'read') {
          showToast('Une pharmacie a consulté votre promotion.', 'info');
        }
      })
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'visit_requests',
        filter: 'delegate_id=eq.' + currentDelegate.id
      }, (payload) => {
        loadStats();
        const status = payload && payload.new ? payload.new.status : '';
        if (status === 'confirmed') {
          showToast('✅ Votre demande de visite a été confirmée !', 'success');
          if (window.PGNotify && PGNotify.alert) PGNotify.alert('✅ Visite confirmée', { body: 'Une officine a validé votre rendez-vous de visite.', tag: 'pg_del_visit_' + (payload.new.id || Date.now()), url: '/delegue.html' });
        } else if (status === 'rescheduled') {
          showToast('🔄 Une pharmacie a proposé une nouvelle date pour votre visite.', 'info');
          if (window.PGNotify && PGNotify.alert) PGNotify.alert('🔄 Nouvelle date proposée', { body: 'Consultez votre agenda de visites officines.', tag: 'pg_del_visit_' + (payload.new.id || Date.now()), url: '/delegue.html' });
        } else if (status === 'cancelled') {
          showToast('❌ Votre demande de visite a été refusée.', 'error');
        }
      })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'stock_alerts'
      }, (payload) => {
        loadStockAlerts();
        if (payload && payload.eventType === 'INSERT' && payload.new && !payload.new.is_resolved) {
          const a = payload.new;
          const isCrit = a.urgency === 'critical';
          const title = isCrit ? `🚨 Rupture CRITIQUE : ${a.product_name || 'Produit'}` : `⚠️ Alerte Rupture : ${a.product_name || 'Produit'}`;
          showToast(title, isCrit ? 'error' : 'warning');
          if (window.PGNotify && PGNotify.alert) {
            PGNotify.alert(title, {
              body: a.message || 'Une officine de votre secteur signale une rupture de stock.',
              tag: 'pg_del_alert_' + (a.id || Date.now()),
              url: '/delegue.html',
              critical: isCrit
            });
          }
        }
      })
      .on('postgres_changes', {
        event: 'INSERT', schema: 'public', table: 'wholesaler_campaigns'
      }, (payload) => {
        const c = (payload && payload.new) || {};
        const aud = String(c.target_audience || 'both').toLowerCase();
        if (aud !== 'delegates' && aud !== 'both') return;
        loadDelegateWholesalers();
        const isUrg = c.offer_type === 'urgence' || c.campaign_type === 'rupture';
        const title = isUrg ? `🚨 Urgence dotation grossiste : ${c.title || 'Stock bas'}` : `🏭 Nouvelle offre grossiste : ${c.title || 'Campagne B2B'}`;
        showToast(title, isUrg ? 'warning' : 'info');
        if (window.PGNotify && PGNotify.alert) {
          PGNotify.alert(title, {
            body: String(c.description || '').slice(0, 110),
            tag: 'pg_del_camp_' + (c.id || Date.now()),
            url: '/delegue.html',
            critical: isUrg
          });
        }
      })
      .subscribe();

    // Messagerie directe temps réel Pharmacie -> Délégué (PGConnect)
    if (window.PGConnect && PGConnect.chat && typeof PGConnect.chat.listen === 'function') {
      PGConnect.chat.listen('delegate', currentDelegate.id, (payload) => {
        if (typeof PGConnect.handleIncoming === 'function') PGConnect.handleIncoming(payload);
        if (payload && payload.eventType === 'INSERT' && payload.new && payload.new.sender_role !== 'delegate') {
          showToast('💬 Nouveau message d\'une officine partenaire !', 'info');
          if (window.PGNotify && PGNotify.alert) {
            PGNotify.alert('💬 Nouveau message officine', {
              body: String(payload.new.body || 'Message direct reçu.').slice(0, 110),
              tag: 'pg_del_dm_' + (payload.new.id || Date.now()),
              url: '/delegue.html'
            });
          }
        }
      });
    }
  }

  // ── Boot ───────────────────────────────────────────────
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
