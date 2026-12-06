/**
 * Pharma-Garde v26.0 — Contrôleur Principal Espace Grossiste-Répartiteur (Durci)
 * • Auth JWT Supabase obligatoire (`verifyAuthSession`), `PASSWORD_RECOVERY`
 * • Zéro backdoor `adminEnter`, zéro compte démo 1-clic, zéro `onclick` inline
 * • Lazy-loading Leaflet, Chart.js, html2pdf, PGReports & admin-portal avec SRI SHA-384
 * • Déconnexion complète (Realtime, DOM, état, `signOut()`), anti-double-clic & accessibilité
 * Expose : window.GrossisteApp
 */
(function (window) {
  'use strict';

  let currentWholesaler = null;
  let activeTab = 'catalog';
  let wholesalerRealtimeChannel = null;
  let isSubmittingLogin = false;
  let isSubmittingRegister = false;
  let isSavingSettings = false;

  // ── Lazy script & style loader (Leaflet, Chart.js, html2pdf, PGReports, admin-portal) ──
  const loadedAssets = Object.create(null);
  function loadScriptOnce(src, integrity) {
    if (loadedAssets[src]) return loadedAssets[src];
    loadedAssets[src] = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      if (integrity) {
        s.integrity = integrity;
        s.crossOrigin = 'anonymous';
      }
      s.onload = () => resolve(true);
      s.onerror = (e) => { delete loadedAssets[src]; reject(e); };
      document.head.appendChild(s);
    });
    return loadedAssets[src];
  }

  function loadCssOnce(href, integrity) {
    if (document.querySelector('link[href="' + href + '"]')) return Promise.resolve(true);
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = href;
    if (integrity) {
      l.integrity = integrity;
      l.crossOrigin = 'anonymous';
    }
    document.head.appendChild(l);
    return Promise.resolve(true);
  }

  window.PGLoadLeaflet = () => (window.L
    ? Promise.resolve(true)
    : loadCssOnce(
        'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
        'sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H'
      ).then(() => loadScriptOnce(
        'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
        'sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH'
      )));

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
      ).then(() => loadScriptOnce('js/shared/charts.js?v=30.0')));

  window.PGLoadReports = () => (window.PGReports
    ? Promise.resolve(true)
    : loadScriptOnce('js/shared/reports.js?v=30.0'));

  function loadAdminPortalOnDemand() {
    if (window.PGAdmin) return Promise.resolve(true);
    loadCssOnce('css/admin-portal.css?v=30.0');
    return loadScriptOnce('js/shared/admin-portal.js?v=30.0');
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
    } else if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
      const panel = document.getElementById('g-settings-panel');
      if (panel) panel.style.display = 'none';
    }
  });

  function toast(msg, type) {
    const t = document.getElementById('toast');
    const m = document.getElementById('toast-message');
    if (!t || !m) return;
    t.className = 'toast toast--' + (type || 'success');
    m.textContent = (window.I18n && typeof I18n.translateText === 'function')
      ? I18n.translateText(String(msg || ''))
      : msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove('show'), 3600);
  }

  async function init() {
    bindAuthEvents();
    bindDashboardEvents();
    bindDelegatedUiEvents();

    // Détection flux de réinitialisation mot de passe (?reset=true ou PASSWORD_RECOVERY)
    let isRecoveryFlow = false;
    try {
      const searchStr = String(window.location.search || '');
      const hashStr = String(window.location.hash || '');
      if (/[?&]reset=true\b/i.test(searchStr) || /type=recovery/i.test(hashStr)) {
        isRecoveryFlow = true;
      }
      if (window.supabase && window.supabase.auth && typeof window.supabase.auth.onAuthStateChange === 'function') {
        window.supabase.auth.onAuthStateChange((event) => {
          if (event === 'PASSWORD_RECOVERY') {
            showAuthView('new-password');
          }
        });
      }
    } catch (e) {}

    if (isRecoveryFlow) {
      showAuthView('new-password');
      return;
    }

    showAuthView('login');

    // Vérification JWT Supabase obligatoire (zéro restauration localStorage aveugle)
    if (window.GrossisteAuth && typeof window.GrossisteAuth.verifyAuthSession === 'function') {
      const verified = await window.GrossisteAuth.verifyAuthSession();
      if (verified) {
        currentWholesaler = verified;
        await showDashboard();
      }
    }
  }

  function showAuthView(view) {
    const validViews = ['login', 'register', 'reset', 'new-password'];
    const targetView = validViews.includes(view) ? view : 'login';
    const loginScreen = document.getElementById('g-login-screen');
    const dash = document.getElementById('g-dashboard');
    if (loginScreen) {
      loginScreen.classList.remove('hidden');
      loginScreen.style.display = '';
    }
    if (dash) {
      dash.classList.add('hidden');
      dash.style.display = 'none';
    }
    validViews.forEach((v) => {
      const el = document.getElementById('g-' + v + '-form');
      if (el) {
        el.classList.toggle('hidden', v !== targetView);
        el.style.display = (v === targetView) ? '' : 'none';
      }
    });
    const tabKey = targetView === 'register' ? 'register' : 'login';
    document.querySelectorAll('[data-g-tab]').forEach((tabBtn) => {
      const active = tabBtn.getAttribute('data-g-tab') === tabKey;
      tabBtn.classList.toggle('active', active);
      tabBtn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    if (loginScreen) try { loginScreen.scrollTop = 0; } catch (e) {}
  }

  async function submitLogin() {
    if (isSubmittingLogin) return;
    const email = (document.getElementById('g-login-email') || {}).value || '';
    const pwd = (document.getElementById('g-login-password') || {}).value || '';
    const btn = document.getElementById('btn-g-login');
    isSubmittingLogin = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Connexion...'; }
    try {
      currentWholesaler = await window.GrossisteAuth.login(email, pwd);
      const pwdEl = document.getElementById('g-login-password');
      if (pwdEl) pwdEl.value = '';
      await showDashboard();
      toast(`✅ Bienvenue, ${currentWholesaler.company_name}`, 'success');
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur de connexion'), 'error');
    } finally {
      isSubmittingLogin = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Se connecter à l\'Espace Grossiste'; }
    }
  }

  async function submitRegister() {
    if (isSubmittingRegister) return;
    const zones = [];
    document.querySelectorAll('.g-reg-zone:checked').forEach((cb) => zones.push(cb.value));
    const btn = document.getElementById('btn-g-register');
    isSubmittingRegister = true;
    if (btn) { btn.disabled = true; btn.textContent = 'Création du compte B2B...'; }
    try {
      currentWholesaler = await window.GrossisteAuth.register({
        company_name: (document.getElementById('g-reg-company') || {}).value || '',
        manager_name: (document.getElementById('g-reg-manager') || {}).value || '',
        license_number: (document.getElementById('g-reg-license') || {}).value || '',
        rccm_number: (document.getElementById('g-reg-rccm') || {}).value || '',
        city: (document.getElementById('g-reg-city') || {}).value || 'Douala',
        quarter: (document.getElementById('g-reg-quarter') || {}).value || '',
        phone: (document.getElementById('g-reg-phone') || {}).value || '',
        whatsapp: (document.getElementById('g-reg-whatsapp') || {}).value || '',
        email: (document.getElementById('g-reg-email') || {}).value || '',
        password: (document.getElementById('g-reg-password') || {}).value || '',
        password_confirm: (document.getElementById('g-reg-password-confirm') || {}).value || '',
        min_order_amount: (document.getElementById('g-reg-min-order') || {}).value || '50000',
        delivery_delay_hours: (document.getElementById('g-reg-delay') || {}).value || '6',
        delivery_zones: zones,
        cgu_accepted: Boolean((document.getElementById('g-reg-cgu') || {}).checked)
      });
      await showDashboard();
      toast('🎉 Compte Grossiste-Répartiteur créé avec 14 jours d\'essai Pro inclus !', 'success');
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur d\'inscription'), 'error');
    } finally {
      isSubmittingRegister = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Créer mon Espace Grossiste B2B'; }
    }
  }

  async function submitReset() {
    const email = (document.getElementById('g-reset-email') || {}).value || '';
    const btn = document.getElementById('btn-g-reset');
    if (btn) { btn.disabled = true; btn.textContent = 'Envoi en cours...'; }
    try {
      await window.GrossisteAuth.resetPassword(email);
      toast('✅ Lien de réinitialisation envoyé ! Vérifiez votre boîte mail.', 'success');
      setTimeout(() => showAuthView('login'), 2000);
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur lors de l\'envoi'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer le lien'; }
    }
  }

  async function submitNewPassword() {
    const p1 = (document.getElementById('g-new-pwd-1') || {}).value || '';
    const p2 = (document.getElementById('g-new-pwd-2') || {}).value || '';
    const btn = document.getElementById('btn-g-save-new-pwd');
    if (btn) { btn.disabled = true; btn.textContent = 'Enregistrement...'; }
    try {
      await window.GrossisteAuth.updatePassword(p1, p2);
      if (document.getElementById('g-new-pwd-1')) document.getElementById('g-new-pwd-1').value = '';
      if (document.getElementById('g-new-pwd-2')) document.getElementById('g-new-pwd-2').value = '';
      try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
      toast('✅ Mot de passe mis à jour ! Connectez-vous avec votre nouveau mot de passe.', 'success');
      showAuthView('login');
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Lien expiré ou invalide.'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Enregistrer le nouveau mot de passe'; }
    }
  }

  function bindAuthEvents() {
    document.querySelectorAll('[data-g-view]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        showAuthView(btn.getAttribute('data-g-view'));
      });
    });

    const loginForm = document.getElementById('g-login-form');
    if (loginForm) loginForm.addEventListener('submit', (e) => { e.preventDefault(); submitLogin(); });
    const regForm = document.getElementById('g-register-form');
    if (regForm) regForm.addEventListener('submit', (e) => { e.preventDefault(); submitRegister(); });
    const resetForm = document.getElementById('g-reset-form');
    if (resetForm) resetForm.addEventListener('submit', (e) => { e.preventDefault(); submitReset(); });
    const newPwdForm = document.getElementById('g-new-password-form');
    if (newPwdForm) newPwdForm.addEventListener('submit', (e) => { e.preventDefault(); submitNewPassword(); });

    const btnLogin = document.getElementById('btn-g-login');
    if (btnLogin) btnLogin.addEventListener('click', (e) => { if (e && e.target.type !== 'submit') submitLogin(); });
    const btnReg = document.getElementById('btn-g-register');
    if (btnReg) btnReg.addEventListener('click', (e) => { if (e && e.target.type !== 'submit') submitRegister(); });
    const btnReset = document.getElementById('btn-g-reset');
    if (btnReset) btnReset.addEventListener('click', (e) => { if (e && e.target.type !== 'submit') submitReset(); });
    const btnSaveNewPwd = document.getElementById('btn-g-save-new-pwd');
    if (btnSaveNewPwd) btnSaveNewPwd.addEventListener('click', (e) => { if (e && e.target.type !== 'submit') submitNewPassword(); });
  }

  function bindDashboardEvents() {
    document.querySelectorAll('.modal-overlay').forEach((modal) => {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.remove('active');
      });
    });

    const fsBtn = document.getElementById('btn-g-fullscreen');
    if (fsBtn) {
      fsBtn.addEventListener('click', () => {
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(() => {});
        } else {
          document.exitFullscreen().catch(() => {});
        }
      });
    }

    const openSet = document.getElementById('g-settings-open');
    const closeSet = document.getElementById('g-settings-close');
    const panelSet = document.getElementById('g-settings-panel');
    if (openSet && panelSet) {
      openSet.addEventListener('click', () => {
        if (currentWholesaler) {
          const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
          setVal('g-set-company', currentWholesaler.company_name || '');
          setVal('g-set-manager', currentWholesaler.manager_name || '');
          setVal('g-set-phone', currentWholesaler.phone || '');
          setVal('g-set-minorder', currentWholesaler.min_order_amount ?? 50000);
        }
        panelSet.style.display = 'block';
      });
    }
    if (closeSet && panelSet) {
      closeSet.addEventListener('click', () => { panelSet.style.display = 'none'; });
    }

    const saveSet = document.getElementById('g-settings-save');
    if (saveSet && panelSet) {
      saveSet.addEventListener('click', async () => {
        if (!currentWholesaler || isSavingSettings) return;
        const companyName = (document.getElementById('g-set-company') || {}).value?.trim() || '';
        const managerName = (document.getElementById('g-set-manager') || {}).value?.trim() || '';
        const rawPhone = (document.getElementById('g-set-phone') || {}).value?.trim() || '';
        const phone = window.GrossisteAuth ? window.GrossisteAuth.sanitizePhone(rawPhone) : rawPhone;
        const minOrder = Math.max(0, Number((document.getElementById('g-set-minorder') || {}).value) || 0);

        if (!companyName || !managerName) {
          toast('❌ Raison sociale et Pharmacien Responsable obligatoires.', 'error');
          return;
        }
        if (phone && !/^[26]\d{8}$/.test(phone)) {
          toast('❌ Numéro de téléphone camerounais invalide (9 chiffres).', 'error');
          return;
        }

        isSavingSettings = true;
        saveSet.disabled = true;
        saveSet.textContent = 'Enregistrement...';
        try {
          if (!window.supabase) throw new Error('Connexion serveur indisponible.');
          const { error } = await window.supabase.from('wholesalers').update({
            company_name: companyName,
            manager_name: managerName,
            phone: phone || currentWholesaler.phone,
            min_order_amount: minOrder,
            updated_at: new Date().toISOString()
          }).eq('id', currentWholesaler.id);
          if (error) throw error;

          currentWholesaler.company_name = companyName;
          currentWholesaler.manager_name = managerName;
          currentWholesaler.phone = phone || currentWholesaler.phone;
          currentWholesaler.min_order_amount = minOrder;
          window.GrossisteAuth.saveSession(currentWholesaler);
          updateHeaderIdentity();
          panelSet.style.display = 'none';
          toast('✅ Paramètres du grossiste sauvegardés sur le serveur.', 'success');
        } catch (err) {
          toast('❌ Erreur de sauvegarde : ' + (err && err.message ? err.message : 'réessayez'), 'error');
        } finally {
          isSavingSettings = false;
          saveSet.disabled = false;
          saveSet.textContent = '💾 Enregistrer';
        }
      });
    }

    const logoutBtn = document.getElementById('btn-g-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', handleLogout);
    }

    // Inputs de recherche/filtre (remplacent oninput/onchange inline dans grossiste.html)
    const csvInput = document.getElementById('g-catalog-csv-input');
    if (csvInput) {
      csvInput.addEventListener('change', () => {
        if (window.GrossisteCatalog) window.GrossisteCatalog.importCatalogCsv(csvInput, currentWholesaler);
      });
    }
    const catSearch = document.getElementById('g-catalog-search');
    if (catSearch) {
      catSearch.addEventListener('input', () => {
        if (window.GrossisteCatalog) window.GrossisteCatalog.setFilter('query', catSearch.value);
      });
    }
    const catStatus = document.getElementById('g-catalog-status-filter');
    if (catStatus) {
      catStatus.addEventListener('change', () => {
        if (window.GrossisteCatalog) window.GrossisteCatalog.setFilter('stockStatus', catStatus.value);
      });
    }
    const netHub = document.getElementById('grossiste-net-city-hub');
    if (netHub) {
      netHub.addEventListener('change', () => {
        if (window.GrossisteStats) window.GrossisteStats.setHubCity(netHub.value);
      });
    }
    const netSt = document.getElementById('grossiste-net-status-filter');
    if (netSt) {
      netSt.addEventListener('change', () => {
        if (window.GrossisteStats) window.GrossisteStats.setStatusFilter(netSt.value);
      });
    }
    const netSearch = document.getElementById('grossiste-net-search');
    if (netSearch) {
      netSearch.addEventListener('input', () => {
        if (window.GrossisteStats) window.GrossisteStats.setSearchQuery(netSearch.value);
      });
    }
  }

  function bindDelegatedUiEvents() {
    document.addEventListener('click', (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[data-g-action]') : null;
      if (!el) return;
      const act = el.getAttribute('data-g-action');

      if (act === 'switch-tab') {
        switchTab(el.getAttribute('data-tab') || 'catalog');
      } else if (act === 'toggle-status') {
        toggleStatus(el.getAttribute('data-status') || 'open');
      } else if (act === 'open-support') {
        if (window.PGConnect && typeof window.PGConnect.openSupport === 'function') {
          window.PGConnect.openSupport('Espace Grossiste');
        }
      } else if (act === 'open-sub') {
        if (window.PGSubscription && currentWholesaler) {
          window.PGSubscription.openPaywallModal(currentWholesaler, 'wholesaler');
        }
      } else if (act === 'open-share') {
        if (window.PharmaShare && typeof window.PharmaShare.openModal === 'function') {
          window.PharmaShare.openModal('share');
        }
      } else if (act === 'open-legal') {
        e.preventDefault();
        const m = document.getElementById('g-legal-modal');
        if (m) m.classList.add('active');
      } else if (act === 'close-modal') {
        const targetId = el.getAttribute('data-target');
        const m = targetId ? document.getElementById(targetId) : el.closest('.modal-overlay');
        if (m) m.classList.remove('active');
      } else if (act === 'cat-import') {
        const inp = document.getElementById('g-catalog-csv-input');
        if (inp) inp.click();
      } else if (act === 'cat-export-csv') {
        if (window.GrossisteCatalog) window.GrossisteCatalog.exportCatalogCSV(currentWholesaler);
      } else if (act === 'cat-export-pdf') {
        if (window.GrossisteCatalog) window.GrossisteCatalog.exportCatalogPDF(currentWholesaler);
      } else if (act === 'cat-add') {
        if (window.GrossisteCatalog) window.GrossisteCatalog.openEditModal(null);
      } else if (act === 'cat-save-modal') {
        if (window.GrossisteCatalog) window.GrossisteCatalog.saveFromModal(currentWholesaler);
      } else if (act === 'ord-filter') {
        if (window.GrossisteOrders) window.GrossisteOrders.setStatusFilter(el.getAttribute('data-status') || 'all');
      } else if (act === 'camp-notify-low') {
        if (window.GrossisteCampaigns) window.GrossisteCampaigns.notifyDelegatesLowStock(currentWholesaler);
      } else if (act === 'camp-new') {
        if (window.GrossisteCampaigns) window.GrossisteCampaigns.openNewCampaignModal(currentWholesaler);
      } else if (act === 'camp-save-modal') {
        if (window.GrossisteCampaigns) window.GrossisteCampaigns.saveCampaignFromModal(currentWholesaler);
      } else if (act === 'net-gps') {
        if (window.GrossisteStats) window.GrossisteStats.centerOnMyGPS();
      } else if (act === 'net-radius') {
        if (window.GrossisteStats) window.GrossisteStats.setRadiusKm(Number(el.getAttribute('data-radius') || 0));
      } else if (act === 'stats-export-csv') {
        if (window.GrossisteStats) window.GrossisteStats.exportOrdersCSV(currentWholesaler);
      } else if (act === 'stats-export-pdf') {
        if (window.GrossisteStats) window.GrossisteStats.exportFullReportPDF(currentWholesaler);
      }
    });
  }

  function unsubscribeRealtime() {
    if (wholesalerRealtimeChannel) {
      try {
        if (window.supabase && typeof window.supabase.removeChannel === 'function') {
          window.supabase.removeChannel(wholesalerRealtimeChannel);
        }
      } catch (e) {}
      wholesalerRealtimeChannel = null;
    }
    if (window.PGSubscription && typeof window.PGSubscription.unsubscribeReminders === 'function') {
      window.PGSubscription.unsubscribeReminders();
    }
    if (window.PGMessaging && typeof window.PGMessaging.cleanup === 'function') {
      window.PGMessaging.cleanup();
    }
  }

  function subscribeToWholesalerUpdates() {
    if (!currentWholesaler || !currentWholesaler.id || !window.supabase || typeof window.supabase.channel !== 'function') return;
    unsubscribeRealtime();
    if (window.PGSubscription && typeof window.PGSubscription.subscribeToReminders === 'function') {
      window.PGSubscription.subscribeToReminders(currentWholesaler, 'wholesaler', 'grossiste-reminder-banner');
    }
    wholesalerRealtimeChannel = window.supabase
      .channel('wholesaler_live_' + currentWholesaler.id)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'wholesaler_orders',
        filter: 'wholesaler_id=eq.' + currentWholesaler.id
      }, async (payload) => {
        if (window.GrossisteOrders) {
          await window.GrossisteOrders.syncWithSupabase(currentWholesaler.id);
          window.GrossisteOrders.renderOrdersList();
          refreshAllKpis();
          if (payload && payload.eventType === 'INSERT') {
            const ord = payload.new || {};
            const isCrit = ord.delivery_urgency === 'critical' || ord.urgency === 'critical';
            const title = isCrit ? '🚨 Commande B2B URGENTE reçue !' : '🛒 Nouvelle commande B2B reçue d\'une officine !';
            toast(title, isCrit ? 'error' : 'success');
            if (window.PGNotify && PGNotify.alert) {
              PGNotify.alert(title, {
                body: `${ord.pharmacy_name || 'Officine'} · ${Number(ord.total_amount || 0).toLocaleString('fr-FR')} FCFA HT`,
                tag: 'pg_ws_ord_' + (ord.id || Date.now()),
                url: '/grossiste.html',
                critical: isCrit
              });
            }
          }
        }
      })
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'stock_alerts'
      }, async (payload) => {
        if (window.GrossisteCampaigns) {
          await window.GrossisteCampaigns.syncWithSupabase(currentWholesaler.id);
          window.GrossisteCampaigns.renderCampaignsAndAlerts();
          refreshAllKpis();
        }
        if (payload && payload.eventType === 'INSERT' && payload.new && !payload.new.is_resolved) {
          const a = payload.new;
          const isCrit = a.urgency === 'critical';
          const title = isCrit ? `🚨 Rupture CRITIQUE officine : ${a.product_name || 'Produit'}` : `⚠️ Alerte Rupture officine : ${a.product_name || 'Produit'}`;
          toast(title, isCrit ? 'error' : 'warning');
          if (window.PGNotify && PGNotify.alert) {
            PGNotify.alert(title, {
              body: a.message || 'Une pharmacie signale une rupture de stock — réapprovisionnement demandé.',
              tag: 'pg_ws_alert_' + (a.id || Date.now()),
              url: '/grossiste.html',
              critical: isCrit
            });
          }
        }
      })
      .subscribe();
  }

  async function handleLogout() {
    unsubscribeRealtime();
    currentWholesaler = null;

    if (window.GrossisteCatalog && typeof window.GrossisteCatalog.resetState === 'function') window.GrossisteCatalog.resetState();
    if (window.GrossisteOrders && typeof window.GrossisteOrders.resetState === 'function') window.GrossisteOrders.resetState();
    if (window.GrossisteCampaigns && typeof window.GrossisteCampaigns.resetState === 'function') window.GrossisteCampaigns.resetState();
    if (window.GrossisteStats && typeof window.GrossisteStats.resetState === 'function') window.GrossisteStats.resetState();
    if (window.PGWholesalerPro && typeof window.PGWholesalerPro.resetState === 'function') window.PGWholesalerPro.resetState();

    document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
    const panelSet = document.getElementById('g-settings-panel');
    if (panelSet) panelSet.style.display = 'none';

    const clearText = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    clearText('grossiste-header-name', 'GROSSISTE B2B');
    clearText('grossiste-header-code', 'GR-PRO');
    clearText('tab-badge-catalog', '0');
    clearText('tab-badge-orders', '0');
    clearText('tab-badge-campaigns', '0');
    const subSlot = document.getElementById('grossiste-sub-badge-slot');
    if (subSlot) subSlot.innerHTML = '';
    const remBanner = document.getElementById('grossiste-reminder-banner');
    if (remBanner) remBanner.innerHTML = '';

    if (window.GrossisteAuth && typeof window.GrossisteAuth.signOut === 'function') {
      await window.GrossisteAuth.signOut();
    }
    showAuthView('login');
    toast('Déconnexion réussie.', 'info');
  }

  function updateHeaderIdentity() {
    if (!currentWholesaler) return;
    const nameEl = document.getElementById('grossiste-header-name');
    if (nameEl) nameEl.textContent = currentWholesaler.company_name || 'GROSSISTE';
    const codeEl = document.getElementById('grossiste-header-code');
    if (codeEl) codeEl.textContent = currentWholesaler.wholesaler_code || 'GR-PRO';

    const curSt = currentWholesaler.status || 'open';
    ['open', 'urgent_service', 'closed'].forEach((st) => {
      const b = document.getElementById('g-status-' + st);
      if (b) b.classList.toggle('active', st === curSt);
    });

    const pendingBanner = document.getElementById('g-dpml-pending-banner');
    if (pendingBanner) {
      const isVerified = Boolean(currentWholesaler.is_verified === true || currentWholesaler.verification_status === 'verified');
      pendingBanner.style.display = isVerified ? 'none' : 'block';
    }

    if (window.PGSubscription) {
      window.PGSubscription.renderHeaderBadge('grossiste-sub-badge-slot', currentWholesaler, 'wholesaler');
      window.PGSubscription.checkAndShowReminders(currentWholesaler, 'wholesaler', 'grossiste-reminder-banner');
    }
  }

  async function showDashboard() {
    const loginScreen = document.getElementById('g-login-screen');
    const dash = document.getElementById('g-dashboard');
    if (loginScreen) {
      loginScreen.classList.add('hidden');
      loginScreen.style.display = 'none';
    }
    if (dash) {
      dash.classList.remove('hidden');
      dash.style.display = '';
    }
    try { window.scrollTo(0, 0); } catch (e) {}

    updateHeaderIdentity();
    subscribeToWholesalerUpdates();
    if (window.PGMessaging && typeof window.PGMessaging.startInboxWatch === 'function') {
      window.PGMessaging.startInboxWatch({ myRole: 'wholesaler' });
    }

    if (window.PGSubscription && currentWholesaler) {
      window.PGSubscription.syncWithSupabase(currentWholesaler, 'wholesaler')
        .then(() => updateHeaderIdentity())
        .catch(() => {});
    }

    const wid = currentWholesaler && currentWholesaler.id;
    await Promise.allSettled([
      window.GrossisteCatalog ? window.GrossisteCatalog.syncWithSupabase(wid) : Promise.resolve(),
      window.GrossisteOrders ? window.GrossisteOrders.syncWithSupabase(wid) : Promise.resolve(),
      window.GrossisteCampaigns ? window.GrossisteCampaigns.syncWithSupabase(wid) : Promise.resolve()
    ]);

    if (window.GrossisteCatalog) window.GrossisteCatalog.renderTable();
    if (window.GrossisteOrders) window.GrossisteOrders.renderOrdersList();
    if (window.GrossisteCampaigns) window.GrossisteCampaigns.renderCampaignsAndAlerts();

    refreshAllKpis();
    switchTab('catalog');
  }

  function switchTab(tabName) {
    activeTab = tabName;
    const tabs = ['catalog', 'orders', 'campaigns', 'network', 'stats', 'finance'];
    tabs.forEach((t) => {
      const btn = document.getElementById('gtab-' + t);
      const panel = document.getElementById('gpanel-' + t);
      const isAct = t === tabName;
      if (btn) {
        btn.classList.toggle('active', isAct);
        btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
      }
      if (panel) panel.style.display = isAct ? 'block' : 'none';
    });

    if (tabName === 'stats' && window.GrossisteStats) {
      window.GrossisteStats.renderAnalytics();
    } else if (tabName === 'network' && window.GrossisteStats) {
      window.GrossisteStats.renderNetworkAndMap(currentWholesaler);
    } else if (tabName === 'finance' && window.PGWholesalerPro) {
      window.PGWholesalerPro.renderFinancePanel();
      window.PGWholesalerPro.syncFromSupabase().then(() => window.PGWholesalerPro.renderFinancePanel()).catch(() => {});
    }
  }

  function refreshAllKpis() {
    const catalog = window.GrossisteCatalog ? window.GrossisteCatalog.getCatalog() : [];
    const orders = window.GrossisteOrders ? window.GrossisteOrders.getOrders() : [];
    const campaigns = window.GrossisteCampaigns ? window.GrossisteCampaigns.getCampaigns() : [];

    const setEl = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setEl('tab-badge-catalog', String(catalog.length));
    setEl('tab-badge-orders', String(orders.filter(o => o.status === 'pending').length));
    setEl('tab-badge-campaigns', String(campaigns.length));
  }

  async function toggleStatus(newStatus) {
    if (!currentWholesaler || !['open', 'urgent_service', 'closed'].includes(newStatus)) return;
    try {
      if (!window.supabase) throw new Error('Connexion serveur indisponible.');
      const { error } = await window.supabase.from('wholesalers').update({
        status: newStatus,
        updated_at: new Date().toISOString()
      }).eq('id', currentWholesaler.id);
      if (error) throw error;

      currentWholesaler.status = newStatus;
      window.GrossisteAuth.saveSession(currentWholesaler);
      ['open', 'urgent_service', 'closed'].forEach((st) => {
        const b = document.getElementById('g-status-' + st);
        if (b) b.classList.toggle('active', st === newStatus);
      });
      const labels = {
        open: '🟢 Grossiste Ouvert — Livraisons Actives',
        urgent_service: '🟠 Service Garde & Urgences Officines',
        closed: '🔴 Grossiste Fermé'
      };
      toast(labels[newStatus] || 'Statut mis à jour', 'info');
    } catch (err) {
      toast('❌ Impossible de mettre à jour le statut : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  window.GrossisteApp = {
    init,
    switchTab,
    refreshAllKpis,
    toggleStatus,
    toast,
    handleLogout,
    getCurrentWholesaler: () => currentWholesaler
  };
})(window);
