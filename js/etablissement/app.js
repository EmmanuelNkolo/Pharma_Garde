/**
 * Pharma-Garde v25.0 — Contrôleur Principal Espace Laboratoires, Hôpitaux & Cliniques
 * Durcissement complet v25.0 :
 *   • Vérification JWT Supabase au démarrage (`FacilityStore.verifyAuthSession`)
 *   • Suppression `adminEnter()` & boutons démo 1-clic en production
 *   • 100 % délégation d'événements `data-fac-action` (zéro `onclick` inline / zéro XSS)
 *   • Persistance serveur Supabase (profil complet, services, promos, réservations réelles)
 *   • Chargement différé `html2pdf` (SRI SHA-384) et `patient-dmp.js`
 *   • Déconnexion sécurisée avec purge PHI/DOM + `signOut()`
 * Expose : window.FacilityApp
 */
(function (window) {
  'use strict';

  let currentFacility = null;
  let activeTab = 'analyses';
  let delegatedBound = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function toast(msg, type) {
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (!t || !m) return;
    t.className = 'toast toast--' + (type || 'success');
    m.textContent = (window.I18n && I18n.translateText) ? I18n.translateText(String(msg || '')) : msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove('show'), 4000);
  }

  function loadScriptOnce(src, integrity) {
    return new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === '1') return resolve();
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error('Échec chargement ' + src)), { once: true });
        return;
      }
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      if (integrity) {
        s.integrity = integrity;
        s.crossOrigin = 'anonymous';
      }
      s.onload = () => { s.dataset.loaded = '1'; resolve(); };
      s.onerror = () => reject(new Error('Échec chargement ' + src));
      document.head.appendChild(s);
    });
  }

  window.PGLoadHtml2Pdf = () => (typeof window.html2pdf === 'function'
    ? Promise.resolve()
    : loadScriptOnce(
        'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js',
        'sha384-Yv5O+t3uE3hunW8uyrbpPW3iw6/5/Y7HitWJBLgqfMoA36NogMmy+8wWZMpn3HWc'
      ));

  async function ensureDmpLoaded() {
    if (window.PGPatientDMP) return window.PGPatientDMP;
    await loadScriptOnce('js/shared/patient-dmp.js?v=31.0');
    return window.PGPatientDMP || null;
  }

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
      loadAdminPortalOnDemand().then(() => {
        if (!window.PGAdmin) return;
        if (PGAdmin.isAdmin && PGAdmin.isAdmin() && PGAdmin.openConsoleModal) PGAdmin.openConsoleModal();
        else if (PGAdmin.openUnlockModal) PGAdmin.openUnlockModal(PGAdmin.openConsoleModal);
      }).catch(() => {});
    }
  });

  function openLegalModal() {
    let modal = document.getElementById('fac-legal-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'fac-legal-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'fac-legal-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3 id="fac-legal-title" style="margin:0; font-size:16px; font-weight:900; color:#c4b5fd;">⚖️ CGU Établissement de Santé &amp; Agrément MINSANTE</h3>
            <button type="button" class="btn btn--icon" data-fac-action="close-modal" data-modal="fac-legal-modal" aria-label="Fermer">✕</button>
          </div>
          <div class="modal-body" style="padding:16px 20px; font-size:12.5px; color:#cbd5e1; line-height:1.6; max-height:70vh; overflow-y:auto;">
            <p><strong>1. Agrément MINSANTE</strong> — L'établissement certifie détenir une autorisation d'exploitation valide délivrée par le Ministère de la Santé Publique du Cameroun. La publication sur l'annuaire patient et l'envoi de résultats dans les Carnets Médicaux (DMP) sont activés après validation de l'agrément.</p>
            <p><strong>2. Secret médical &amp; SIL/SIH</strong> — Les comptes-rendus d'analyses et d'imagerie sont des données de santé sensibles. La clé API SIL/SIH est strictement confidentielle et doit être révoquée immédiatement en cas de compromission.</p>
            <p><strong>3. Urgences vitales</strong> — Pharma-Garde ne se substitue pas aux services d'urgence. Pour toute urgence vitale, orienter vers les urgences hospitalières ou le <strong>SAMU 119 / Pompiers 118</strong>.</p>
            <button type="button" class="btn btn--primary btn--block" data-fac-action="close-modal" data-modal="fac-legal-modal" style="margin-top:12px;">J'ai compris</button>
          </div>
        </div>
      `;
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
      document.body.appendChild(modal);
    }
    modal.classList.add('active');
  }

  function showAuthView(view) {
    const allowed = ['login', 'register', 'reset', 'new-password'];
    const targetView = allowed.includes(view) ? view : 'login';
    const loginScreen = document.getElementById('fac-login-screen');
    const dash = document.getElementById('fac-dashboard');
    if (loginScreen) {
      loginScreen.classList.remove('hidden');
      loginScreen.style.display = '';
    }
    if (dash) {
      dash.classList.add('hidden');
      dash.style.display = 'none';
    }
    allowed.forEach((k) => {
      const el = document.getElementById('fac-' + k + '-form');
      if (el) {
        el.classList.toggle('hidden', k !== targetView);
        el.style.display = (k === targetView) ? '' : 'none';
      }
    });
    document.querySelectorAll('[data-fac-tab]').forEach((tabBtn) => {
      const isAct = tabBtn.getAttribute('data-fac-tab') === targetView;
      tabBtn.classList.toggle('active', isAct);
      tabBtn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    if (loginScreen) try { loginScreen.scrollTop = 0; } catch (e) {}
  }

  async function init() {
    bindAuthEvents();
    bindDelegatedEvents();

    if (window.supabase && window.supabase.auth && typeof window.supabase.auth.onAuthStateChange === 'function') {
      window.supabase.auth.onAuthStateChange((event) => {
        if (event === 'PASSWORD_RECOVERY') {
          showAuthView('new-password');
        }
      });
    }
    if (/[?&]reset=true/.test(window.location.search) || /type=recovery/.test(window.location.hash)) {
      showAuthView('new-password');
      return;
    }

    // C4 : Vérifier la session JWT Supabase réelle au démarrage
    if (window.FacilityStore && typeof FacilityStore.verifyAuthSession === 'function') {
      const verified = await FacilityStore.verifyAuthSession();
      if (verified) {
        currentFacility = verified;
        showDashboard();
        return;
      }
    }
    showAuthView('login');
  }

  function bindAuthEvents() {
    document.querySelectorAll('[data-fac-view]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        showAuthView(b.getAttribute('data-fac-view'));
      });
    });

    const doLogin = async () => {
      const btn = document.getElementById('btn-fac-login');
      if (btn) btn.disabled = true;
      try {
        currentFacility = await FacilityStore.loginFacility(
          document.getElementById('fac-login-email')?.value || '',
          document.getElementById('fac-login-password')?.value || ''
        );
        showDashboard();
        toast(`✅ Bienvenue, ${currentFacility.name}`, 'success');
      } catch (err) {
        toast('❌ ' + err.message, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    document.getElementById('btn-fac-login')?.addEventListener('click', doLogin);
    document.getElementById('fac-login-password')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doLogin(); }
    });

    document.getElementById('btn-fac-reset')?.addEventListener('click', async () => {
      const email = (document.getElementById('fac-reset-email')?.value || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        toast('⚠️ Veuillez saisir une adresse email valide.', 'error');
        return;
      }
      if (!window.supabase || !window.supabase.auth) {
        toast('❌ Service indisponible. Vérifiez votre connexion.', 'error');
        return;
      }
      const btn = document.getElementById('btn-fac-reset');
      if (btn) btn.disabled = true;
      try {
        const { error } = await window.supabase.auth.resetPasswordForEmail(email, {
          redirectTo: window.location.origin + '/etablissement.html?reset=true'
        });
        if (error) throw error;
        toast('📧 Lien de réinitialisation envoyé à ' + email + '. Vérifiez votre boîte de réception.', 'success');
        showAuthView('login');
      } catch (err) {
        toast('❌ ' + (err && err.message ? err.message : 'Impossible d\'envoyer le lien.'), 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-fac-save-new-pwd')?.addEventListener('click', async () => {
      const p1 = document.getElementById('fac-new-pwd-1')?.value || '';
      const p2 = document.getElementById('fac-new-pwd-2')?.value || '';
      if (p1.length < 8) { toast('⚠️ Le mot de passe doit contenir au moins 8 caractères.', 'error'); return; }
      if (p1 !== p2) { toast('⚠️ Les deux mots de passe ne correspondent pas.', 'error'); return; }
      if (!window.supabase || !window.supabase.auth) { toast('❌ Service indisponible.', 'error'); return; }
      const btn = document.getElementById('btn-fac-save-new-pwd');
      if (btn) btn.disabled = true;
      try {
        const { error } = await window.supabase.auth.updateUser({ password: p1 });
        if (error) throw error;
        toast('✅ Mot de passe mis à jour ! Vous pouvez vous connecter.', 'success');
        try { window.history.replaceState({}, document.title, window.location.pathname); } catch (e) {}
        await window.supabase.auth.signOut().catch(() => {});
        showAuthView('login');
      } catch (err) {
        toast('❌ ' + (err && err.message ? err.message : 'Lien expiré ou invalide.'), 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-fac-gps')?.addEventListener('click', async () => {
      if (!window.PG || !PG.locate) {
        toast('⚠️ Module GPS non disponible sur ce navigateur.', 'warning');
        return;
      }
      toast('📡 Capture GPS haute précision...', 'info');
      try {
        const fix = await PG.locate({ desired: 30, maxWait: 15000 });
        document.getElementById('fac-reg-lat').value = fix.lat.toFixed(6);
        document.getElementById('fac-reg-lng').value = fix.lng.toFixed(6);
        toast(`📍 Position GPS capturée (±${fix.accuracy} m)`, 'success');
      } catch (e) {
        toast('⚠️ GPS indisponible : les coordonnées de la ville seront utilisées.', 'info');
      }
    });

    document.getElementById('btn-fac-register')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-fac-register');
      if (btn) btn.disabled = true;
      try {
        currentFacility = await FacilityStore.registerFacility({
          facility_type: document.getElementById('fac-reg-type').value,
          name: document.getElementById('fac-reg-name').value,
          director_name: document.getElementById('fac-reg-director').value,
          license_number: document.getElementById('fac-reg-license').value,
          city: document.getElementById('fac-reg-city').value,
          quarter: document.getElementById('fac-reg-quarter').value,
          lat: document.getElementById('fac-reg-lat').value,
          lng: document.getElementById('fac-reg-lng').value,
          phone: document.getElementById('fac-reg-phone').value,
          email: document.getElementById('fac-reg-email').value,
          password: document.getElementById('fac-reg-password').value,
          opening_hours: document.getElementById('fac-reg-hours').value,
          emergency_24_7: document.getElementById('fac-reg-emerg').checked,
          home_sampling: document.getElementById('fac-reg-home').checked,
          cgu_accepted: !!document.getElementById('fac-reg-cgu')?.checked
        });
        showDashboard();
        toast('🎉 Dossier établissement soumis (14j d\'essai · Vérification MINSANTE en cours) !', 'success');
      } catch (err) {
        toast('❌ ' + err.message, 'error');
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('btn-fac-logout')?.addEventListener('click', () => {
      unsubscribeFacilityRealtime();
      currentFacility = null;
      if (window.PGLabManager && typeof PGLabManager.resetState === 'function') {
        PGLabManager.resetState();
      }
      if (window.PGLabSIL && typeof PGLabSIL.cleanup === 'function') {
        PGLabSIL.cleanup();
      }
      if (window.PGHospitalSIH && typeof PGHospitalSIH.cleanup === 'function') {
        PGHospitalSIH.cleanup();
      }
      if (window.PGMessaging && typeof PGMessaging.cleanup === 'function') {
        PGMessaging.cleanup();
      }
      FacilityStore.clearSession();
      // C4 : Purger immédiatement tous les panneaux PHI & clés API du DOM
      ['analyses', 'sil', 'billing', 'sih', 'connector', 'services', 'promos', 'bookings', 'profile'].forEach((t) => {
        const p = document.getElementById('fpanel-' + t);
        if (p) p.innerHTML = '';
      });
      showAuthView('login');
      toast('Déconnexion sécurisée effectuée.', 'info');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
      }
    });
  }

  function bindDelegatedEvents() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fac-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-fac-action');
      if (action === 'switch-tab') {
        switchTab(btn.getAttribute('data-tab'));
      } else if (action === 'open-dmp') {
        openPatientDmp();
      } else if (action === 'open-legal') {
        e.preventDefault();
        openLegalModal();
      } else if (action === 'close-modal') {
        const mid = btn.getAttribute('data-modal');
        if (mid) document.getElementById(mid)?.classList.remove('active');
      } else if (action === 'add-service') {
        addService();
      } else if (action === 'remove-service') {
        removeService(btn.getAttribute('data-id'));
      } else if (action === 'add-promo') {
        addPromo();
      } else if (action === 'remove-promo') {
        removePromo(btn.getAttribute('data-id'));
      } else if (action === 'set-booking-status') {
        setBookingStatus(btn.getAttribute('data-id'), btn.getAttribute('data-status'));
      } else if (action === 'prefill-booking') {
        if (window.PGLabManager && typeof PGLabManager.prefillFromBooking === 'function') {
          PGLabManager.prefillFromBooking(
            btn.getAttribute('data-patient-name') || '',
            btn.getAttribute('data-patient-phone') || '',
            btn.getAttribute('data-service-name') || '',
            btn.getAttribute('data-exam-order-id') || ''
          );
        }
      } else if (action === 'chat-doctor') {
        if (window.PGMessaging) {
          PGMessaging.openThread({
            contextType: 'lab_result',
            contextRef: btn.getAttribute('data-ref') || 'EXAMEN',
            title: 'Médecin — ' + (btn.getAttribute('data-doc-name') || 'Prescripteur'),
            myRole: 'facility',
            peerRole: 'doctor',
            peerActorId: btn.getAttribute('data-doc-id') || '',
            peerName: btn.getAttribute('data-doc-name') || 'Médecin Prescripteur',
            quickReplies: ['Le prélèvement est réalisé, résultats prévus aujourd\'hui.', 'Alerte valeur critique à vérifier ensemble.']
          });
        }
      } else if (action === 'refresh-bookings') {
        if (currentFacility) {
          FacilityStore.syncBookings(currentFacility.id).then(() => renderBookingsPanel()).catch(() => {});
        }
      } else if (action === 'save-profile') {
        saveProfile();
      } else if (action === 'profile-gps') {
        captureProfileGps();
      } else if (action === 'open-subscription') {
        if (window.PGSubscription && currentFacility) PGSubscription.openPaywallModal(currentFacility, 'facility');
      }
    });
  }

  function updateHeader() {
    if (!currentFacility) return;
    const nm = document.getElementById('fac-header-name');
    if (nm) nm.textContent = currentFacility.name;
    const typeLabels = { laboratory: '🔬 Laboratoire d\'Analyses', hospital: '🏥 Hôpital', clinic: '🏨 Clinique', imaging: '🩻 Imagerie' };
    const meta = document.getElementById('fac-header-meta');
    if (meta) meta.textContent = `${typeLabels[currentFacility.facility_type] || 'Établissement'} · ${currentFacility.city || ''}`;
    const isVer = currentFacility.verification_status === 'verified';
    const banner = document.getElementById('fac-minsante-pending-banner');
    if (banner) banner.classList.toggle('hidden', isVer);
    if (window.PGSubscription) {
      PGSubscription.renderHeaderBadge('fac-sub-badge-slot', currentFacility, 'facility');
      PGSubscription.checkAndShowReminders(currentFacility, 'facility', 'fac-reminder-banner');
    }
  }

  let facilityRealtimeChannel = null;

  function unsubscribeFacilityRealtime() {
    if (facilityRealtimeChannel) {
      try {
        if (window.supabase && typeof window.supabase.removeChannel === 'function') {
          window.supabase.removeChannel(facilityRealtimeChannel);
        }
      } catch (e) {}
      facilityRealtimeChannel = null;
    }
    if (window.PGSubscription && typeof window.PGSubscription.unsubscribeReminders === 'function') {
      window.PGSubscription.unsubscribeReminders();
    }
  }

  function subscribeFacilityRealtime() {
    if (!currentFacility || !currentFacility.id || !window.supabase || typeof window.supabase.channel !== 'function') return;
    unsubscribeFacilityRealtime();
    if (window.PGSubscription && typeof window.PGSubscription.subscribeToReminders === 'function') {
      window.PGSubscription.subscribeToReminders(currentFacility, 'facility', 'fac-reminder-banner');
    }
    try {
      facilityRealtimeChannel = window.supabase
        .channel('facility_live_' + currentFacility.id)
        .on('postgres_changes', {
          event: '*',
          schema: 'public',
          table: 'facility_bookings',
          filter: 'facility_id=eq.' + currentFacility.id
        }, async (payload) => {
          if (typeof FacilityStore.syncBookings === 'function') {
            await FacilityStore.syncBookings(currentFacility.id).catch(() => {});
          }
          if (activeTab === 'bookings') renderBookingsPanel();
          if (payload && payload.eventType === 'INSERT' && payload.new) {
            const b = payload.new;
            const title = '🧪 Nouvelle réservation patient reçue';
            const body = b.home_sampling
              ? 'Demande de prélèvement à domicile — ouvrez Pharma-Garde pour confirmer.'
              : 'Nouvelle demande de rendez-vous — ouvrez Pharma-Garde pour confirmer.';
            toast(title, 'success');
            if (window.PGNotify && PGNotify.alert) {
              PGNotify.alert(title, {
                body,
                tag: 'pg_fac_bk_' + (b.id || Date.now()),
                url: '/etablissement.html',
                critical: Boolean(b.home_sampling)
              });
            }
          }
        })
        .on('postgres_changes', {
          event: '*',
          schema: 'public',
          table: 'lab_analysis_orders',
          filter: 'facility_id=eq.' + currentFacility.id
        }, async (payload) => {
          if (window.PGLabManager && typeof PGLabManager.syncOrdersFromCloud === 'function') {
            await PGLabManager.syncOrdersFromCloud(currentFacility).catch(() => {});
            if (activeTab === 'analyses') PGLabManager.renderAnalysesPanel(document.getElementById('fpanel-analyses'), currentFacility);
          }
          if (payload && payload.eventType === 'INSERT' && payload.new && payload.new.source_system && payload.new.source_system !== 'web_portal') {
            const o = payload.new;
            const title = `🔬 Résultat SIL/SIH reçu (${o.order_code || 'SIL'})`;
            toast(title, 'info');
            if (window.PGNotify && PGNotify.alert) {
              PGNotify.alert(title, {
                body: 'Un nouveau compte-rendu SIL/SIH est disponible dans votre portail sécurisé.',
                tag: 'pg_lab_sil_' + (o.id || Date.now()),
                url: '/etablissement.html'
              });
            }
          }
        })
        .subscribe();
    } catch (e) {}
  }

  function showDashboard() {
    const loginScreen = document.getElementById('fac-login-screen');
    const dash = document.getElementById('fac-dashboard');
    if (loginScreen) {
      loginScreen.classList.add('hidden');
      loginScreen.style.display = 'none';
    }
    if (dash) {
      dash.classList.remove('hidden');
      dash.style.display = '';
    }
    try { window.scrollTo(0, 0); } catch (e) {}
    updateHeader();
    if (window.PGSubscription && currentFacility) {
      PGSubscription.syncWithSupabase(currentFacility, 'facility').then(() => updateHeader()).catch(() => {});
    }
    if (currentFacility && typeof FacilityStore.syncBookings === 'function') {
      FacilityStore.syncBookings(currentFacility.id).then(() => {
        if (activeTab === 'bookings') renderBookingsPanel();
      }).catch(() => {});
    }
    subscribeFacilityRealtime();
    if (window.PGMessaging && typeof PGMessaging.startInboxWatch === 'function') {
      PGMessaging.startInboxWatch({ myRole: 'facility' }).catch(() => {});
    }
    switchTab('analyses');
  }

  function switchTab(tab) {
    activeTab = tab;
    ['analyses', 'sil', 'billing', 'sih', 'connector', 'services', 'promos', 'bookings', 'profile'].forEach((t) => {
      const btn = document.getElementById('ftab-' + t);
      if (btn) {
        btn.classList.toggle('active', t === tab);
        btn.setAttribute('aria-selected', t === tab ? 'true' : 'false');
      }
      const p = document.getElementById('fpanel-' + t);
      if (p) p.style.display = (t === tab) ? 'block' : 'none';
    });
    if (tab === 'analyses' && window.PGLabManager) PGLabManager.renderAnalysesPanel(document.getElementById('fpanel-analyses'), currentFacility);
    else if (tab === 'sil' && window.PGLabSIL) PGLabSIL.mountSilTab(document.getElementById('fpanel-sil'), currentFacility);
    else if (tab === 'billing' && window.PGLabSIL) PGLabSIL.mountBillingTab(document.getElementById('fpanel-billing'), currentFacility);
    else if (tab === 'sih' && window.PGHospitalSIH) PGHospitalSIH.mountSihTab(document.getElementById('fpanel-sih'), currentFacility);
    else if (tab === 'connector' && window.PGLabManager) PGLabManager.renderConnectorPanel(document.getElementById('fpanel-connector'), currentFacility);
    else if (tab === 'services') renderServicesPanel();
    else if (tab === 'promos') renderPromosPanel();
    else if (tab === 'bookings') renderBookingsPanel();
    else renderProfilePanel();
  }

  async function openPatientDmp() {
    if (!currentFacility) return;
    try {
      const dmp = await ensureDmpLoaded();
      if (dmp && typeof dmp.openProfessionalDmpViewer === 'function') {
        dmp.openProfessionalDmpViewer(currentFacility.facility_type || 'laboratory', currentFacility.name);
      }
    } catch (err) {
      toast('❌ Impossible de charger le module Carnet Médical DMP.', 'error');
    }
  }

  async function persistFacility(updates) {
    if (!currentFacility) return;
    currentFacility = await FacilityStore.updateFacilityProfile(currentFacility, updates);
    updateHeader();
  }

  function renderServicesPanel() {
    const host = document.getElementById('fpanel-services');
    if (!host || !currentFacility) return;
    const list = currentFacility.services || [];
    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:14px;">
        <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#c4b5fd;">➕ Ajouter un Examen / Service Médical</h3>
        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:8px; margin-bottom:10px;">
          <input type="text" id="fsvc-name" class="form-input" placeholder="Nom examen / service * (ex: NFS, Écho)" aria-label="Nom examen ou service">
          <input type="text" id="fsvc-cat" class="form-input" placeholder="Catégorie (ex: Biochimie, Urgences)" aria-label="Catégorie">
          <input type="number" id="fsvc-price" class="form-input" placeholder="Tarif (FCFA)" value="5000" min="0" aria-label="Tarif en FCFA">
          <input type="text" id="fsvc-delay" class="form-input" placeholder="Délai résultat (ex: 2h, Immédiat)" aria-label="Délai de résultat">
        </div>
        <button type="button" class="btn btn--primary btn--sm" data-fac-action="add-service">+ Publier ce Service</button>
      </div>
      <div class="pharm-card">
        <h3 style="margin:0 0 12px; font-size:15px; font-weight:800; color:#34d399;">🔬 Catalogue de vos Services &amp; Examens (${list.length})</h3>
        <div class="pharm-table-wrap">
          <table class="pharm-table">
            <thead><tr><th>Service / Examen</th><th>Catégorie</th><th>Tarif</th><th>Délai</th><th>Action</th></tr></thead>
            <tbody>
              ${list.length === 0 ? '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">Ajoutez vos examens et spécialités ci-dessus.</td></tr>' : list.map((s) => `
                <tr>
                  <td><strong>${esc(s.name)}</strong></td>
                  <td>${esc(s.category || 'Général')}</td>
                  <td><strong style="color:#fbbf24;">${Number(s.price || 0).toLocaleString('fr-FR')} FCFA</strong></td>
                  <td>${esc(s.delay || '—')}</td>
                  <td><button type="button" class="btn btn--sm" data-fac-action="remove-service" data-id="${esc(s.id)}" style="background:rgba(239,68,68,0.14);color:#f87171;border:1px solid rgba(239,68,68,0.3);">Supprimer</button></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  async function addService() {
    const name = (document.getElementById('fsvc-name')?.value || '').trim();
    const price = Number(document.getElementById('fsvc-price')?.value);
    if (!name) { toast('⚠️ Nom du service ou examen requis.', 'error'); return; }
    if (isNaN(price) || price < 0) { toast('⚠️ Le tarif doit être positif ou nul.', 'error'); return; }
    const nextServices = [{
      id: 'svc_' + Date.now(),
      name,
      category: (document.getElementById('fsvc-cat')?.value || '').trim() || 'Analyses / Soins',
      price: Math.round(price),
      delay: (document.getElementById('fsvc-delay')?.value || '').trim() || '2h'
    }].concat(currentFacility.services || []);
    try {
      await persistFacility({ services: nextServices });
      toast('✅ Service enregistré sur le serveur !', 'success');
      renderServicesPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function removeService(id) {
    const nextServices = (currentFacility.services || []).filter((s) => s.id !== id);
    try {
      await persistFacility({ services: nextServices });
      toast('Service supprimé.', 'info');
      renderServicesPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  function renderPromosPanel() {
    const host = document.getElementById('fpanel-promos');
    if (!host || !currentFacility) return;
    const promos = currentFacility.promotions || [];
    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:14px;">
        <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#fbbf24;">📢 Promouvoir un Bilan de Santé ou Service Spécial</h3>
        <div class="pa-grid-2" style="margin-bottom:8px;">
          <input type="text" id="fpro-title" class="form-input" placeholder="Titre (ex: Bilan Santé Complet -20%) *" aria-label="Titre de la promotion">
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <input type="number" id="fpro-price" class="form-input" placeholder="Tarif Promo (FCFA)" value="20000" min="0" style="flex:1; min-width:120px;" aria-label="Tarif promo en FCFA">
            <input type="text" id="fpro-badge" class="form-input" placeholder="Badge (-20%)" value="-20%" style="max-width:110px;" aria-label="Badge promotion">
          </div>
        </div>
        <textarea id="fpro-desc" class="form-input" rows="2" placeholder="Détails de l'offre (examens inclus, horaires, prélèvement à domicile...) *" aria-label="Description de la promotion" style="margin-bottom:10px;"></textarea>
        <button type="button" class="btn btn--primary btn--sm" data-fac-action="add-promo">📢 Diffuser la Promotion</button>
      </div>
      <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:12px;">
        ${promos.length === 0 ? '<div class="pharm-card" style="color:#94a3b8;">Aucune promotion active.</div>' : promos.map((p) => `
          <div class="pharm-card" style="border-color:rgba(251,191,36,0.45);">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <span style="padding:3px 9px; border-radius:999px; background:rgba(251,191,36,0.18); color:#fbbf24; font-size:11px; font-weight:900;">${esc(p.badge || 'PROMO')}</span>
              <strong style="color:#34d399;">${Number(p.price || 0).toLocaleString('fr-FR')} FCFA</strong>
            </div>
            <div style="font-weight:800; color:#fff; font-size:14.5px; margin-bottom:4px;">${esc(p.title)}</div>
            <div style="font-size:12px; color:#cbd5e1; margin-bottom:10px;">${esc(p.desc)}</div>
            <button type="button" class="btn btn--sm" data-fac-action="remove-promo" data-id="${esc(p.id)}" style="background:rgba(239,68,68,0.14);color:#f87171;border:1px solid rgba(239,68,68,0.3);">Supprimer</button>
          </div>
        `).join('')}
      </div>
    `;
  }

  async function addPromo() {
    const title = (document.getElementById('fpro-title')?.value || '').trim();
    const desc = (document.getElementById('fpro-desc')?.value || '').trim();
    const price = Number(document.getElementById('fpro-price')?.value);
    if (!title || !desc) { toast('⚠️ Titre et description de la promotion requis.', 'error'); return; }
    if (isNaN(price) || price < 0) { toast('⚠️ Le tarif promo doit être positif ou nul.', 'error'); return; }
    const nextPromos = [{
      id: 'fp_' + Date.now(),
      title,
      desc,
      price: Math.round(price),
      badge: (document.getElementById('fpro-badge')?.value || '').trim() || 'PROMO'
    }].concat(currentFacility.promotions || []);
    try {
      await persistFacility({ promotions: nextPromos });
      toast('📢 Promotion enregistrée sur le serveur !', 'success');
      renderPromosPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function removePromo(id) {
    const nextPromos = (currentFacility.promotions || []).filter((p) => p.id !== id);
    try {
      await persistFacility({ promotions: nextPromos });
      toast('Promotion supprimée.', 'info');
      renderPromosPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  function renderBookingStatusBadge(status) {
    const map = {
      pending: { label: '⏳ En attente', color: '#fbbf24' },
      confirmed: { label: '✅ Confirmé', color: '#34d399' },
      completed: { label: '🏁 Réalisé', color: '#38bdf8' },
      cancelled: { label: '❌ Annulé', color: '#f87171' }
    };
    const info = map[String(status || 'pending').toLowerCase()] || map.pending;
    return `<span style="font-size:11px; font-weight:800; color:${info.color};">${info.label}</span>`;
  }

  function renderBookingsPanel() {
    const host = document.getElementById('fpanel-bookings');
    if (!host || !currentFacility) return;
    const all = FacilityStore.getBookings().filter((b) => b.facility_id === currentFacility.id);
    host.innerHTML = `
      <div class="pharm-card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <h3 style="margin:0; font-size:15px; font-weight:800; color:#38bdf8;">📅 Demandes de Rendez-Vous Examens &amp; Prélèvements (${all.length})</h3>
          <button type="button" class="btn btn--secondary btn--sm" data-fac-action="refresh-bookings">🔄 Actualiser</button>
        </div>
        ${all.length === 0 ? '<div style="text-align:center; padding:26px; color:#94a3b8;">Aucune demande de rendez-vous reçue pour le moment.</div>' : all.map((b) => `
          <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.65); border:1px solid rgba(148,163,184,0.2); margin-bottom:8px; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
            <div>
              <div style="font-weight:800; color:#fff; display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span>👤 ${esc(b.patient_name)} · 📞 ${esc(b.patient_phone || '—')}</span>
                ${renderBookingStatusBadge(b.status)}
              </div>
              <div style="font-size:12px; color:#2dd4bf;">🔬 ${esc(b.service_name)} · 📅 ${esc(b.preferred_date ? new Date(b.preferred_date).toLocaleString('fr-FR') : '—')} ${b.home_sampling ? '· 🏠 Prélèvement à domicile' : ''}</div>
              ${b.prescribing_doctor_name ? `<div style="font-size:11.5px; color:#fbbf24; margin-top:2px;">🩺 Prescrit par <strong>${esc(b.prescribing_doctor_name)}</strong> (retour résultat auto)</div>` : ''}
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn--primary btn--sm" data-fac-action="set-booking-status" data-id="${esc(b.id)}" data-status="confirmed">✅ Confirmer</button>
              <button type="button" class="btn btn--secondary btn--sm" data-fac-action="prefill-booking" data-patient-name="${esc(b.patient_name)}" data-patient-phone="${esc(b.patient_phone || '')}" data-service-name="${esc(b.service_name)}" data-exam-order-id="${esc(b.exam_order_id || '')}" style="color:#c4b5fd; border-color:rgba(167,139,250,0.45);">🧪 Créer Analyse</button>
              ${b.prescribing_doctor_id ? `<button type="button" class="btn btn--secondary btn--sm" data-fac-action="chat-doctor" data-doc-id="${esc(b.prescribing_doctor_id)}" data-doc-name="${esc(b.prescribing_doctor_name || 'Médecin')}" data-ref="${esc(b.id)}" style="color:#7dd3fc;">💬 Médecin</button>` : ''}
              <button type="button" class="btn btn--secondary btn--sm" data-fac-action="set-booking-status" data-id="${esc(b.id)}" data-status="completed">🏁 Réalisé</button>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  }

  async function setBookingStatus(id, status) {
    try {
      await FacilityStore.updateBookingStatus(id, status);
      toast('✅ Statut du rendez-vous mis à jour sur le serveur.', 'success');
      renderBookingsPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function captureProfileGps() {
    if (!window.PG || !PG.locate) {
      toast('⚠️ Module GPS non disponible.', 'warning');
      return;
    }
    toast('📡 Capture GPS haute précision...', 'info');
    try {
      const fix = await PG.locate({ desired: 30, maxWait: 15000 });
      const latEl = document.getElementById('fprof-lat');
      const lngEl = document.getElementById('fprof-lng');
      if (latEl) latEl.value = fix.lat.toFixed(6);
      if (lngEl) lngEl.value = fix.lng.toFixed(6);
      toast(`📍 GPS capturé (±${fix.accuracy} m)`, 'success');
    } catch (e) {
      toast('⚠️ Impossible de capter le GPS.', 'error');
    }
  }

  function renderProfilePanel() {
    const host = document.getElementById('fpanel-profile');
    if (!host || !currentFacility) return;
    host.innerHTML = `
      <div class="pharm-card" style="max-width:680px; margin:0 auto;">
        <h3 style="margin:0 0 12px; font-size:15px; font-weight:800; color:#fbbf24;">🗺️ Profil Établissement, GPS, Services Clés &amp; Abonnement</h3>
        <p style="font-size:12px; color:#94a3b8; margin-bottom:12px;">
          🪪 Agrément MINSANTE : <strong style="color:#fff;">${esc(currentFacility.license_number)}</strong>
        </p>
        <div class="pa-grid-2" style="margin-bottom:10px;">
          <div class="form-group"><label class="form-label" for="fprof-name">Nom officiel</label><input type="text" id="fprof-name" class="form-input" value="${esc(currentFacility.name || '')}"></div>
          <div class="form-group"><label class="form-label" for="fprof-director">Directeur / Médecin-Chef</label><input type="text" id="fprof-director" class="form-input" value="${esc(currentFacility.director_name || '')}"></div>
        </div>
        <div class="pa-grid-2" style="margin-bottom:10px;">
          <div class="form-group"><label class="form-label" for="fprof-phone">Téléphone</label><input type="tel" id="fprof-phone" class="form-input" value="${esc(currentFacility.phone || '')}"></div>
          <div class="form-group"><label class="form-label" for="fprof-whatsapp">WhatsApp</label><input type="tel" id="fprof-whatsapp" class="form-input" value="${esc(currentFacility.whatsapp || currentFacility.phone || '')}"></div>
        </div>
        <div class="pa-grid-2" style="margin-bottom:10px;">
          <div class="form-group"><label class="form-label" for="fprof-address">Adresse / Quartier</label><input type="text" id="fprof-address" class="form-input" value="${esc(currentFacility.address || '')}"></div>
          <div class="form-group"><label class="form-label" for="fprof-hours">Horaires d'ouverture</label><input type="text" id="fprof-hours" class="form-input" value="${esc(currentFacility.opening_hours || '')}"></div>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end; margin-bottom:12px;">
          <div class="form-group" style="flex:1; min-width:120px; margin:0;"><label class="form-label" for="fprof-lat">Latitude GPS</label><input type="number" step="any" id="fprof-lat" class="form-input" value="${Number(currentFacility.lat || 0).toFixed(6)}"></div>
          <div class="form-group" style="flex:1; min-width:120px; margin:0;"><label class="form-label" for="fprof-lng">Longitude GPS</label><input type="number" step="any" id="fprof-lng" class="form-input" value="${Number(currentFacility.lng || 0).toFixed(6)}"></div>
          <button type="button" class="btn btn--secondary btn--sm" data-fac-action="profile-gps" style="height:40px;">📡 Capturer GPS</button>
        </div>
        <div style="display:flex; gap:14px; flex-wrap:wrap; margin-bottom:14px;">
          <label for="fprof-emerg" style="display:flex; align-items:center; gap:6px; font-size:13px;"><input type="checkbox" id="fprof-emerg" ${currentFacility.emergency_24_7 ? 'checked' : ''}> 🚨 Urgences 24h/24</label>
          <label for="fprof-home" style="display:flex; align-items:center; gap:6px; font-size:13px;"><input type="checkbox" id="fprof-home" ${currentFacility.home_sampling ? 'checked' : ''}> 🏠 Prélèvement à domicile</label>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn--primary btn--sm" data-fac-action="save-profile">💾 Sauvegarder sur le serveur</button>
          <button type="button" class="btn btn--secondary btn--sm" data-fac-action="open-subscription">💳 Gérer l'Abonnement Pro</button>
        </div>
      </div>
    `;
  }

  async function saveProfile() {
    if (!currentFacility) return;
    const updates = {
      name: (document.getElementById('fprof-name')?.value || '').trim() || currentFacility.name,
      director_name: (document.getElementById('fprof-director')?.value || '').trim(),
      phone: String(document.getElementById('fprof-phone')?.value || '').replace(/\D/g, '').replace(/^(00)?237/, '') || currentFacility.phone,
      whatsapp: String(document.getElementById('fprof-whatsapp')?.value || '').replace(/\D/g, '').replace(/^(00)?237/, ''),
      address: (document.getElementById('fprof-address')?.value || '').trim(),
      opening_hours: (document.getElementById('fprof-hours')?.value || '').trim() || currentFacility.opening_hours,
      emergency_24_7: !!document.getElementById('fprof-emerg')?.checked,
      home_sampling: !!document.getElementById('fprof-home')?.checked
    };
    const lat = Number(document.getElementById('fprof-lat')?.value);
    const lng = Number(document.getElementById('fprof-lng')?.value);
    if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
      updates.lat = lat;
      updates.lng = lng;
    }
    try {
      await persistFacility(updates);
      toast('✅ Profil établissement enregistré sur le serveur !', 'success');
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  window.FacilityApp = {
    switchTab,
    addService,
    removeService,
    addPromo,
    removePromo,
    setBookingStatus,
    saveProfile,
    openPatientDmp,
    openLegalModal,
    getCurrentFacility: () => currentFacility
  };
})(window);
