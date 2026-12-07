/**
 * Pharma-Garde v24.0 — Contrôleur Principal Espace Médecins & Téléconsultation
 * Durcissement complet v24.0 :
 *   • Vérification JWT Supabase au démarrage (`MedecinStore.verifyAuthSession`)
 *   • Suppression `adminEnter()`, comptes démo 1-clic et fallback DMP `PG-PAT-237890`
 *   • 100 % délégation d'événements `data-action` (zéro `onclick` inline)
 *   • Persistance serveur Supabase pour profil, horaires, spécialités & justificatif ONMC
 *   • Conservation du brouillon chat lors des rafraîchissements, touche Entrée & clôture 48h
 *   • Affichage réel des reversements NotchPay + bouton de relance si `transfer_queued`
 *   • Export HL7 FHIR R4 conforme + lazy-load DMP / html2pdf / admin
 * Expose : window.MedecinApp
 */
(function (window) {
  'use strict';

  let currentDoctor = null;
  let activeTab = 'consults';
  let selectedConsultId = null;
  let regSigPad = null;
  let profSigPad = null;
  let autoAvailTimer = null;
  let selectedRegSpecs = ['Médecine Générale'];
  let delegatedBound = false;

  const PAID_PAYOUT_STATES = new Set(['transferred', 'transferred_direct', 'complete', 'completed', 'successful', 'paid']);

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function toast(msg, type) {
    const t = document.getElementById('toast');
    const m = document.getElementById('toast-message');
    if (!t || !m) return;
    t.className = 'toast toast--' + (type || 'success');
    m.textContent = (window.I18n && I18n.translateText) ? I18n.translateText(String(msg || '')) : msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove('show'), 4200);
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
    await loadScriptOnce('js/shared/patient-dmp.js?v=32.0');
    return window.PGPatientDMP || null;
  }

  function loadAdminPortalOnDemand() {
    if (window.PGAdmin) return Promise.resolve(true);
    if (!document.querySelector('link[href*="admin-portal.css"]')) {
      const l = document.createElement('link');
      l.rel = 'stylesheet';
      l.href = 'css/admin-portal.css?v=32.0';
      document.head.appendChild(l);
    }
    return loadScriptOnce('js/shared/admin-portal.js?v=32.0');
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

  // ── Pad de Signature Manuscrite Tactile & Souris (avec `.destroy()` anti-fuite M4) ──
  function createSignaturePad(canvasId) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return null;
    const ctx = canvas.getContext('2d');
    let drawing = false;
    let hasInk = false;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(280, Math.round(rect.width || 420));
      const h = 150;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
    };
    resize();

    const getPos = (e) => {
      const rect = canvas.getBoundingClientRect();
      const pt = e.touches && e.touches[0] ? e.touches[0] : e;
      return {
        x: ((pt.clientX - rect.left) / rect.width) * canvas.width,
        y: ((pt.clientY - rect.top) / rect.height) * canvas.height
      };
    };

    const start = (e) => {
      e.preventDefault();
      resize();
      drawing = true;
      hasInk = true;
      const p = getPos(e);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
    };
    const move = (e) => {
      if (!drawing) return;
      e.preventDefault();
      const p = getPos(e);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    };
    const end = () => { drawing = false; };

    canvas.addEventListener('mousedown', start);
    canvas.addEventListener('mousemove', move);
    window.addEventListener('mouseup', end);
    canvas.addEventListener('touchstart', start, { passive: false });
    canvas.addEventListener('touchmove', move, { passive: false });
    window.addEventListener('touchend', end);

    return {
      clear() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        hasInk = false;
      },
      hasSignature() { return hasInk; },
      toDataURL() { return hasInk ? canvas.toDataURL('image/png') : ''; },
      loadImage(dataUrl) {
        const safe = window.MedecinStore ? MedecinStore.sanitizeSignatureDataUrl(dataUrl) : '';
        if (!safe) return;
        const img = new Image();
        img.onload = () => {
          resize();
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          hasInk = true;
        };
        img.src = safe;
      },
      destroy() {
        canvas.removeEventListener('mousedown', start);
        canvas.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', end);
        canvas.removeEventListener('touchstart', start);
        canvas.removeEventListener('touchmove', move);
        window.removeEventListener('touchend', end);
      }
    };
  }

  async function init() {
    bindAuthEvents();
    bindDashboardEvents();
    bindDelegatedEvents();

    // Écoute PASSWORD_RECOVERY pour réinitialisation mot de passe sécurisée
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

    // C6 : Vérifier la session JWT Supabase réelle au démarrage (ne jamais faire confiance à localStorage seul)
    if (window.MedecinStore && typeof MedecinStore.verifyAuthSession === 'function') {
      const verified = await MedecinStore.verifyAuthSession();
      if (verified) {
        currentDoctor = verified;
        showDashboard();
        return;
      }
    }
    showAuthView('login');
  }

  function showAuthView(view) {
    const allowed = ['login', 'register', 'reset', 'new-password'];
    const targetView = allowed.includes(view) ? view : 'login';
    const loginScreen = document.getElementById('doc-login-screen');
    const dash = document.getElementById('doc-dashboard');
    if (loginScreen) {
      loginScreen.classList.remove('hidden');
      loginScreen.style.display = '';
    }
    if (dash) {
      dash.classList.add('hidden');
      dash.style.display = 'none';
    }
    allowed.forEach((v) => {
      const el = document.getElementById('doc-' + v + '-form');
      if (el) {
        el.classList.toggle('hidden', v !== targetView);
        el.style.display = (v === targetView) ? '' : 'none';
      }
    });
    document.querySelectorAll('[data-doc-tab]').forEach((tabBtn) => {
      tabBtn.classList.toggle('active', tabBtn.getAttribute('data-doc-tab') === targetView);
    });
    if (loginScreen) try { loginScreen.scrollTop = 0; } catch (e) {}
    if (targetView === 'register' && !regSigPad) {
      setTimeout(() => { regSigPad = createSignaturePad('doc-reg-sig-canvas'); }, 60);
    }
  }

  function renderRegSpecTags() {
    const box = document.getElementById('doc-reg-spec-tags');
    if (!box) return;
    box.innerHTML = selectedRegSpecs.map((sp) => `
      <span style="display:inline-flex; align-items:center; gap:5px; padding:4px 10px; border-radius:999px; background:rgba(56,189,248,0.16); border:1px solid rgba(56,189,248,0.45); color:#7dd3fc; font-size:11.5px; font-weight:800;">
        🩺 ${esc(sp)}
        ${selectedRegSpecs.length > 1 ? `<button type="button" data-action="remove-reg-spec" data-spec="${esc(sp)}" aria-label="Retirer ${esc(sp)}" style="background:none;border:none;color:#fda4af;cursor:pointer;font-weight:900;padding:0 2px;">×</button>` : ''}
      </span>
    `).join('');
  }

  function addRegSpecialty(val) {
    const sp = String(val || document.getElementById('doc-reg-specialty')?.value || '').trim();
    if (!sp) return;
    if (!selectedRegSpecs.includes(sp)) selectedRegSpecs.push(sp);
    renderRegSpecTags();
  }

  function removeRegSpecialty(sp) {
    if (selectedRegSpecs.length <= 1) return;
    selectedRegSpecs = selectedRegSpecs.filter((x) => x !== sp);
    renderRegSpecTags();
  }

  function openLegalModal() {
    let modal = document.getElementById('doc-legal-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'doc-legal-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'doc-legal-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <h3 id="doc-legal-title" style="margin:0; font-size:16px; font-weight:900; color:#2dd4bf;">⚖️ CGU Praticien &amp; Charte ONMC</h3>
            <button type="button" class="btn btn--icon" data-action="close-modal" data-modal="doc-legal-modal" aria-label="Fermer">✕</button>
          </div>
          <div class="modal-body" style="padding:16px 20px; font-size:12.5px; color:#cbd5e1; line-height:1.6; max-height:70vh; overflow-y:auto;">
            <p><strong>1. Exercice légal (ONMC)</strong> — Le praticien certifie être docteur en médecine inscrit au Tableau de l'Ordre National des Médecins du Cameroun (ONMC). L'accès aux téléconsultations payantes et à la prescription signée est activé après vérification du dossier par Pharma-Garde.</p>
            <p><strong>2. Secret médical &amp; Confidentialité</strong> — Toutes les données échangées (symptômes, antécédents, ordonnances, Carnet Médical DMP) sont couvertes par le secret médical. Le praticien s'engage à se déconnecter après chaque session sur poste partagé.</p>
            <p><strong>3. Urgences vitales</strong> — La téléconsultation 48h ne remplace pas une prise en charge d'urgence. En cas de détresse vitale, orienter immédiatement le patient vers les urgences hospitalières ou le <strong>SAMU 119 / Pompiers 118</strong>.</p>
            <p><strong>4. Honoraires &amp; Reversements</strong> — Chaque téléconsultation patient est facturée 2 600 FCFA (2 500 FCFA reversés directement sur le compte Mobile Money MTN/Orange vérifié du praticien via NotchPay + 100 FCFA de frais techniques plateforme).</p>
            <button type="button" class="btn btn--primary btn--block" data-action="close-modal" data-modal="doc-legal-modal" style="margin-top:12px;">J'ai compris</button>
          </div>
        </div>
      `;
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
      document.body.appendChild(modal);
    }
    modal.classList.add('active');
  }

  function bindAuthEvents() {
    const specSel = document.getElementById('doc-reg-specialty');
    if (specSel && window.MedecinStore) {
      specSel.innerHTML = MedecinStore.SPECIALTIES.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
      specSel.addEventListener('change', () => addRegSpecialty(specSel.value));
    }
    document.getElementById('btn-doc-add-spec')?.addEventListener('click', () => addRegSpecialty());
    renderRegSpecTags();

    const regSel = document.getElementById('doc-reg-region');
    if (regSel && window.MedecinStore) {
      regSel.addEventListener('change', () => {
        const found = MedecinStore.CAMEROON_REGIONS.find((r) => r.region === regSel.value);
        const cityInp = document.getElementById('doc-reg-city');
        if (found && cityInp) cityInp.value = found.capital;
      });
    }

    document.querySelectorAll('[data-doc-view]').forEach((b) => {
      b.addEventListener('click', (e) => { e.preventDefault(); showAuthView(b.getAttribute('data-doc-view')); });
    });

    const doLogin = async () => {
      const btnLogin = document.getElementById('btn-doc-login');
      if (btnLogin) btnLogin.disabled = true;
      try {
        currentDoctor = await MedecinStore.loginDoctor(
          document.getElementById('doc-login-email')?.value || '',
          document.getElementById('doc-login-password')?.value || ''
        );
        showDashboard();
        toast(`✅ Bienvenue, ${currentDoctor.title} ${currentDoctor.full_name}`, 'success');
      } catch (err) {
        toast('❌ ' + err.message, 'error');
      } finally {
        if (btnLogin) btnLogin.disabled = false;
      }
    };

    document.getElementById('btn-doc-login')?.addEventListener('click', doLogin);
    document.getElementById('doc-login-password')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doLogin(); }
    });

    document.getElementById('btn-doc-reset')?.addEventListener('click', async () => {
      const email = (document.getElementById('doc-reset-email')?.value || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        toast('⚠️ Veuillez saisir une adresse email valide.', 'error');
        return;
      }
      if (!window.supabase || !window.supabase.auth) {
        toast('❌ Service indisponible. Vérifiez votre connexion.', 'error');
        return;
      }
      const btn = document.getElementById('btn-doc-reset');
      if (btn) btn.disabled = true;
      try {
        const { error } = await window.supabase.auth.resetPasswordForEmail(email, {
          redirectTo: window.location.origin + '/medecin.html?reset=true'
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

    document.getElementById('btn-doc-save-new-pwd')?.addEventListener('click', async () => {
      const p1 = document.getElementById('doc-new-pwd-1')?.value || '';
      const p2 = document.getElementById('doc-new-pwd-2')?.value || '';
      if (p1.length < 8) { toast('⚠️ Le mot de passe doit contenir au moins 8 caractères.', 'error'); return; }
      if (p1 !== p2) { toast('⚠️ Les deux mots de passe ne correspondent pas.', 'error'); return; }
      if (!window.supabase || !window.supabase.auth) { toast('❌ Service indisponible.', 'error'); return; }
      const btn = document.getElementById('btn-doc-save-new-pwd');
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

    document.getElementById('btn-doc-sig-clear')?.addEventListener('click', () => { if (regSigPad) regSigPad.clear(); });

    const btnUploadSig = document.getElementById('doc-sig-file');
    if (btnUploadSig) {
      btnUploadSig.addEventListener('change', (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
          toast('❌ Format d\'image non supporté (PNG, JPEG ou WebP uniquement).', 'error');
          return;
        }
        const r = new FileReader();
        r.onload = () => { if (regSigPad) regSigPad.loadImage(r.result); };
        r.readAsDataURL(file);
      });
    }

    const btnRegister = document.getElementById('btn-doc-register');
    if (btnRegister) {
      btnRegister.addEventListener('click', async () => {
        btnRegister.disabled = true;
        try {
          const sigUrl = regSigPad ? regSigPad.toDataURL() : '';
          const docFileInp = document.getElementById('doc-reg-license-file');
          const licenseFile = (docFileInp && docFileInp.files && docFileInp.files[0]) ? docFileInp.files[0] : null;
          const cguAccepted = !!document.getElementById('doc-reg-cgu')?.checked;
          currentDoctor = await MedecinStore.registerDoctor({
            title: document.getElementById('doc-reg-title').value,
            full_name: document.getElementById('doc-reg-name').value,
            specialty: selectedRegSpecs[0] || document.getElementById('doc-reg-specialty').value,
            specialties: selectedRegSpecs.slice(),
            onmc_number: document.getElementById('doc-reg-onmc').value,
            cni_number: document.getElementById('doc-reg-cni').value,
            diploma_title: document.getElementById('doc-reg-diploma').value,
            university: document.getElementById('doc-reg-univ').value,
            graduation_year: document.getElementById('doc-reg-year').value,
            clinic_name: document.getElementById('doc-reg-clinic').value,
            region: document.getElementById('doc-reg-region')?.value || 'Littoral',
            city: document.getElementById('doc-reg-city').value,
            quarter: document.getElementById('doc-reg-quarter').value,
            phone: document.getElementById('doc-reg-phone').value,
            payout_phone: document.getElementById('doc-reg-payout-phone').value,
            payout_operator: document.getElementById('doc-reg-payout-op').value,
            email: document.getElementById('doc-reg-email').value,
            password: document.getElementById('doc-reg-password').value,
            signature_data_url: sigUrl,
            license_file: licenseFile,
            license_doc_name: licenseFile ? licenseFile.name : 'justificatif_onmc',
            cgu_accepted: cguAccepted
          });
          showDashboard();
          toast('🎉 Dossier ONMC soumis avec succès (14 jours d\'essai · Vérification en cours).', 'success');
        } catch (err) {
          toast('❌ ' + err.message, 'error');
        } finally {
          btnRegister.disabled = false;
        }
      });
    }
  }

  function bindDashboardEvents() {
    document.getElementById('btn-doc-logout')?.addEventListener('click', () => {
      if (autoAvailTimer) { clearInterval(autoAvailTimer); autoAvailTimer = null; }
      if (profSigPad && profSigPad.destroy) { profSigPad.destroy(); profSigPad = null; }
      if (window.PGMessaging && typeof window.PGMessaging.cleanup === 'function') {
        window.PGMessaging.cleanup();
      }
      if (window.PGDoctorDPI && typeof window.PGDoctorDPI.cleanup === 'function') {
        window.PGDoctorDPI.cleanup();
      }
      if (window.PGTeleconsultRTC && typeof window.PGTeleconsultRTC.hangup === 'function') {
        window.PGTeleconsultRTC.hangup(true);
      }
      currentDoctor = null;
      selectedConsultId = null;
      MedecinStore.clearSession();
      // C6 : Purger immédiatement les panneaux PHI du DOM
      ['consults', 'prescriptions', 'dpi', 'schedule', 'finance', 'profile'].forEach((t) => {
        const p = document.getElementById('dpanel-' + t);
        if (p) p.innerHTML = '';
      });
      showAuthView('login');
      toast('Déconnexion sécurisée effectuée.', 'info');
    });

    document.getElementById('btn-doc-fullscreen')?.addEventListener('click', () => {
      if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
      else document.exitFullscreen().catch(() => {});
    });

    // Touche Escape ferme les modales ouvertes (M5)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-overlay.active').forEach((m) => m.classList.remove('active'));
      }
    });
  }

  // Délégation globale `data-action` (C8 : zéro `onclick` inline)
  function bindDelegatedEvents() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'switch-tab') {
        switchTab(btn.getAttribute('data-tab'));
      } else if (action === 'toggle-status') {
        toggleStatus(btn.getAttribute('data-status'));
      } else if (action === 'open-availability') {
        openAvailabilityModal(btn.getAttribute('data-status') || undefined);
      } else if (action === 'apply-availability') {
        applyTimedAvailability();
      } else if (action === 'close-modal') {
        const mid = btn.getAttribute('data-modal');
        if (mid) document.getElementById(mid)?.classList.remove('active');
      } else if (action === 'open-legal') {
        e.preventDefault();
        openLegalModal();
      } else if (action === 'open-dmp') {
        openPatientDmp();
      } else if (action === 'remove-reg-spec') {
        removeRegSpecialty(btn.getAttribute('data-spec'));
      } else if (action === 'accept-consult') {
        acceptRequest(btn.getAttribute('data-id'));
      } else if (action === 'select-consult') {
        selectConsult(btn.getAttribute('data-id'));
      } else if (action === 'close-consult') {
        closeActiveConsult(btn.getAttribute('data-id'));
      } else if (action === 'retry-payout') {
        retryPayoutAction(btn.getAttribute('data-id'), btn.getAttribute('data-ref'));
      } else if (action === 'send-chat') {
        sendChatMessage();
      } else if (action === 'open-rx-consult') {
        openRxForConsult(btn.getAttribute('data-id'));
      } else if (action === 'add-rx-row') {
        addRxMedRow();
      } else if (action === 'remove-rx-row') {
        const row = btn.closest('.rx-med-row');
        if (row && document.querySelectorAll('.rx-med-row').length > 1) row.remove();
      } else if (action === 'submit-rx') {
        submitPrescription();
      } else if (action === 'download-rx') {
        MedecinStore.downloadPrescriptionPDF(btn.getAttribute('data-id'));
      } else if (action === 'save-schedule') {
        saveSchedule();
      } else if (action === 'set-appt-status') {
        setApptStatus(btn.getAttribute('data-id'), btn.getAttribute('data-status'));
      } else if (action === 'open-subscription') {
        if (window.PGSubscription && currentDoctor) PGSubscription.openPaywallModal(currentDoctor, 'doctor');
      } else if (action === 'add-prof-spec') {
        addProfileSpecialty();
      } else if (action === 'remove-prof-spec') {
        removeProfileSpecialty(btn.getAttribute('data-spec'));
      } else if (action === 'save-profile') {
        saveProfileAndSignature();
      } else if (action === 'export-fhir') {
        exportFhirCabinetBundle();
      } else if (action === 'submit-exam-order') {
        submitExamOrder();
      } else if (action === 'chat-lab-exam') {
        if (window.PGMessaging) {
          PGMessaging.openThread({
            contextType: 'lab_result',
            contextRef: btn.getAttribute('data-ref') || '',
            title: 'Labo — ' + (btn.getAttribute('data-ref') || 'Examen'),
            myRole: 'doctor',
            peerRole: 'facility',
            peerActorId: btn.getAttribute('data-fac-id') || '',
            peerName: btn.getAttribute('data-fac-name') || 'Laboratoire',
            quickReplies: ['Pouvez-vous confirmer cette valeur critique ?', 'Merci de préciser la méthode analytique utilisée.']
          });
        }
      } else if (action === 'start-webrtc') {
        if (window.PGTeleconsultRTC && typeof window.PGTeleconsultRTC.openRoom === 'function') {
          window.PGTeleconsultRTC.openRoom({
            consultId: btn.getAttribute('data-id') || '',
            role: 'doctor',
            peerName: btn.getAttribute('data-peer') || 'Patient',
            video: btn.getAttribute('data-video') !== '0'
          });
        } else {
          toast('Module Audio/Vidéo indisponible.', 'error');
        }
      } else if (action === 'refresh-consults') {
        if (currentDoctor) {
          MedecinStore.syncConsultations(currentDoctor.id).then(() => renderConsultsPanel()).catch(() => {});
        }
      }
    });

    document.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'rx-consult-select') {
        const cid = e.target.value;
        const c = MedecinStore.getConsultations().find((x) => x.id === cid);
        const nameInp = document.getElementById('rx-patient-name');
        if (nameInp) nameInp.value = c ? (c.patient_alias || '') : '';
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.target && e.target.id === 'doc-chat-input' && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendChatMessage();
      }
    });
  }

  function updateHeader() {
    if (!currentDoctor) return;
    const nm = document.getElementById('doc-header-name');
    if (nm) nm.textContent = `${currentDoctor.title || 'Dr'} ${currentDoctor.full_name}`;
    const specs = MedecinStore.getDoctorSpecialties(currentDoctor);
    const eff = MedecinStore.getEffectiveAvailability(currentDoctor);
    const meta = document.getElementById('doc-header-meta');
    if (meta) meta.textContent = `${specs.join(' · ')} · ${currentDoctor.city || ''} (${currentDoctor.region || 'Cameroun'})`;
    const verBadge = document.getElementById('doc-verif-pill');
    const isVer = currentDoctor.verification_status === 'verified';
    if (verBadge) {
      verBadge.innerHTML =
        (isVer
          ? '<span style="background:rgba(16,185,129,0.2);border:1px solid #10b981;color:#34d399;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;">✓ ONMC Vérifié</span> '
          : '<span style="background:rgba(245,158,11,0.18);border:1px solid #f59e0b;color:#fbbf24;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;">⏳ Vérification ONMC en cours</span> ') +
        `<button type="button" data-action="open-availability" style="cursor:pointer;background:${eff.bg};border:1px solid ${eff.badgeColor};color:${eff.badgeColor};padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;" title="Cliquer pour régler la durée de disponibilité">${esc(eff.shortLabel)}</button>`;
    }
    const verBanner = document.getElementById('doc-onmc-pending-banner');
    if (verBanner) {
      verBanner.classList.toggle('hidden', isVer);
    }
    ['available', 'busy', 'offline'].forEach((st) => {
      const b = document.getElementById('doc-st-' + st);
      if (b) b.classList.toggle('active', eff.status === st);
    });
    if (window.PGSubscription) {
      PGSubscription.renderHeaderBadge('doc-sub-badge-slot', currentDoctor, 'doctor');
      PGSubscription.checkAndShowReminders(currentDoctor, 'doctor', 'doc-reminder-banner');
    }
  }

  function openAvailabilityModal(presetStatus) {
    if (!currentDoctor) return;
    let modal = document.getElementById('doc-availability-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'doc-availability-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'doc-av-modal-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:460px;">
          <div class="modal-header">
            <h3 id="doc-av-modal-title" style="margin:0; font-size:16px; font-weight:900; color:#2dd4bf;">⏱️ Régler ma Disponibilité / Indisponibilité</h3>
            <button type="button" class="btn btn--icon" data-action="close-modal" data-modal="doc-availability-modal" aria-label="Fermer">✕</button>
          </div>
          <div class="modal-body" style="padding:16px 20px;">
            <p style="font-size:12px; color:#94a3b8; margin:0 0 12px;">
              Définissez votre statut et sa <strong>durée exacte</strong> : à expiration, la plateforme rebascule <strong>automatiquement</strong> selon votre planning hebdomadaire.
            </p>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="doc-av-status">Statut souhaité *</label>
              <select id="doc-av-status" class="form-input form-select">
                <option value="available">🟢 Disponible pour téléconsultations &amp; patients</option>
                <option value="busy">🟡 En consultation / Occupé temporairement</option>
                <option value="offline">🔴 Indisponible / Absent / Congé</option>
              </select>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="doc-av-duration">Durée automatique *</label>
              <select id="doc-av-duration" class="form-input form-select">
                ${MedecinStore.AVAILABILITY_DURATIONS.map((d) => `<option value="${d.minutes}">${esc(d.label)}</option>`).join('')}
                <option value="custom">🗓️ Date &amp; heure de fin personnalisées...</option>
              </select>
            </div>
            <div class="form-group hidden" id="doc-av-custom-wrap" style="margin-bottom:10px;">
              <label class="form-label" for="doc-av-custom-dt">Jusqu'au (Date &amp; Heure exacte)</label>
              <input type="datetime-local" id="doc-av-custom-dt" class="form-input">
            </div>
            <div class="form-group" style="margin-bottom:14px;">
              <label class="form-label" for="doc-av-note">Note visible par les patients (optionnel)</label>
              <input type="text" id="doc-av-note" class="form-input" placeholder="Ex : Garde hôpital, libre après 16h...">
            </div>
            <button type="button" class="btn btn--primary btn--block" data-action="apply-availability">✅ Appliquer &amp; Enregistrer</button>
          </div>
        </div>
      `;
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
      document.body.appendChild(modal);
      document.getElementById('doc-av-duration')?.addEventListener('change', (e) => {
        document.getElementById('doc-av-custom-wrap')?.classList.toggle('hidden', e.target.value !== 'custom');
      });
    }
    const eff = MedecinStore.getEffectiveAvailability(currentDoctor);
    document.getElementById('doc-av-status').value = presetStatus || eff.status || 'available';
    document.getElementById('doc-av-note').value = currentDoctor.availability_note || '';
    document.getElementById('doc-av-duration').value = presetStatus && presetStatus !== 'available' ? '60' : '240';
    document.getElementById('doc-av-custom-wrap')?.classList.add('hidden');
    modal.classList.add('active');
  }

  async function applyTimedAvailability() {
    if (!currentDoctor) return;
    const status = document.getElementById('doc-av-status')?.value || 'available';
    const durVal = document.getElementById('doc-av-duration')?.value || '0';
    const customDt = durVal === 'custom' ? (document.getElementById('doc-av-custom-dt')?.value || '') : '';
    const minutes = durVal === 'custom' ? 0 : Number(durVal);
    const note = document.getElementById('doc-av-note')?.value || '';

    try {
      await MedecinStore.setDoctorTimedAvailability(currentDoctor, status, minutes, customDt, note);
      document.getElementById('doc-availability-modal')?.classList.remove('active');
      updateHeader();
      if (activeTab === 'schedule') renderSchedulePanel();
      const eff = MedecinStore.getEffectiveAvailability(currentDoctor);
      toast(`✅ Statut enregistré sur le serveur : ${eff.fullLabel}`, 'success');
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  function toggleStatus(st) {
    openAvailabilityModal(st);
  }

  function showDashboard() {
    const loginScreen = document.getElementById('doc-login-screen');
    const dash = document.getElementById('doc-dashboard');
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
    if (window.PGSubscription && currentDoctor) {
      PGSubscription.syncWithSupabase(currentDoctor, 'doctor').then(() => updateHeader()).catch(() => {});
      if (typeof PGSubscription.subscribeToReminders === 'function') {
        PGSubscription.subscribeToReminders(currentDoctor, 'doctor', 'doc-reminder-banner');
      }
    }
    if (currentDoctor && typeof MedecinStore.syncConsultations === 'function') {
      if (window.PGMessaging && typeof PGMessaging.startInboxWatch === 'function') {
        PGMessaging.startInboxWatch({ myRole: 'doctor' }).catch(() => {});
      }
      Promise.allSettled([
        MedecinStore.syncConsultations(currentDoctor.id),
        MedecinStore.syncPrescriptions(currentDoctor.id),
        MedecinStore.syncAppointments(currentDoctor.id),
        typeof MedecinStore.syncExamOrders === 'function' ? MedecinStore.syncExamOrders(currentDoctor.id) : Promise.resolve()
      ]).then(() => {
        if (activeTab === 'consults') renderConsultsPanel();
        else if (activeTab === 'prescriptions') renderPrescriptionsPanel();
        else if (activeTab === 'schedule') renderSchedulePanel();
        else if (activeTab === 'finance') renderFinancePanel();
      });

      if (typeof MedecinStore.subscribeRealtime === 'function') {
        MedecinStore.subscribeRealtime({
          doctorId: currentDoctor.id,
          getActiveConsultId: () => selectedConsultId,
          onUpdate: (evt) => {
            if (activeTab === 'consults') {
              if (evt && evt.type === 'message' && evt.consultationId === selectedConsultId) {
                refreshChatMessagesOnly(selectedConsultId);
              } else {
                renderConsultsPanelPreserveDraft();
              }
            } else if (activeTab === 'prescriptions') {
              renderPrescriptionsPanel();
            } else if (activeTab === 'schedule' && evt && evt.type === 'appointment') {
              renderSchedulePanel();
            }
            if (evt && evt.type === 'consultation' && evt.eventType === 'INSERT') {
              toast('🔔 Nouvelle requête de téléconsultation payée reçue !', 'success');
            } else if (evt && evt.type === 'appointment' && evt.eventType === 'INSERT') {
              toast('📅 Nouvelle demande de rendez-vous patient reçue !', 'info');
            } else if (evt && evt.type === 'message' && evt.senderRole === 'patient' && activeTab !== 'consults') {
              toast('💬 Nouveau message d\'un patient en téléconsultation !', 'info');
            } else if (evt && evt.type === 'exam_order' && evt.examOrder && evt.examOrder.status === 'completed') {
              toast(evt.examOrder.has_critical_flag
                ? `🚨 RÉSULTAT LABO CRITIQUE reçu (${evt.examOrder.order_code}) !`
                : `🔬 Résultat d'examen reçu (${evt.examOrder.order_code}) !`,
                evt.examOrder.has_critical_flag ? 'error' : 'success');
              if (activeTab === 'prescriptions') renderPrescriptionsPanel();
            }
          }
        });
      }
    }
    switchTab('consults');
    if (!autoAvailTimer) {
      autoAvailTimer = setInterval(() => {
        updateHeader();
        if (activeTab === 'consults') renderConsultsPanelPreserveDraft();
      }, 30000);
    }
  }

  function switchTab(tab) {
    if (profSigPad && profSigPad.destroy && tab !== 'profile') {
      profSigPad.destroy();
      profSigPad = null;
    }
    activeTab = tab;
    ['consults', 'prescriptions', 'dpi', 'schedule', 'finance', 'profile'].forEach((t) => {
      document.getElementById('dtab-' + t)?.classList.toggle('active', t === tab);
      const p = document.getElementById('dpanel-' + t);
      if (p) p.style.display = (t === tab) ? 'block' : 'none';
    });
    if (tab === 'consults') renderConsultsPanel();
    else if (tab === 'prescriptions') renderPrescriptionsPanel();
    else if (tab === 'dpi' && window.PGDoctorDPI) PGDoctorDPI.mountDpiTab(document.getElementById('dpanel-dpi'));
    else if (tab === 'schedule') renderSchedulePanel();
    else if (tab === 'finance') renderFinancePanel();
    else if (tab === 'profile') renderProfilePanel();
  }

  function renderPayoutBadgeHtml(c) {
    const st = String(c.doctor_payout_status || 'pending').toLowerCase();
    if (PAID_PAYOUT_STATES.has(st)) {
      return `<span style="color:#34d399; font-weight:800;">✅ 2 500 FCFA virés (${esc(c.doctor_payout_ref || 'NotchPay')})</span>`;
    }
    if (st === 'processing') {
      return '<span style="color:#38bdf8; font-weight:800;">⏳ Virement 2 500 FCFA en cours...</span>';
    }
    if (st === 'transfer_queued' || st === 'failed') {
      return `<span style="color:#fbbf24; font-weight:800;">⚠️ Virement en attente NotchPay</span> <button type="button" class="btn btn--secondary btn--sm" data-action="retry-payout" data-id="${esc(c.id)}" data-ref="${esc(c.payment_ref || '')}" style="padding:2px 8px; font-size:10.5px; margin-left:6px;">🔄 Relancer</button>`;
    }
    return '<span style="color:#94a3b8;">⏳ Reversement déclenché à l\'acceptation</span>';
  }

  function isConsultExpiredOrClosed(c) {
    if (!c) return true;
    if (c.status === 'completed' || c.status === 'cancelled') return true;
    if (c.session_expires_at && new Date(c.session_expires_at).getTime() <= Date.now()) return true;
    return false;
  }

  // C8 : Met à jour uniquement la boîte de messages sans toucher au champ `#doc-chat-input`
  function refreshChatMessagesOnly(consultId) {
    const box = document.getElementById('doc-chat-box');
    if (!box || !consultId) return;
    const msgs = MedecinStore.getMessages(consultId);
    box.innerHTML = msgs.map((m) => `
      <div class="pg-chat-msg ${m.sender_role === 'doctor' ? 'pg-chat-msg--doctor' : 'pg-chat-msg--patient'}">
        <div style="font-size:10px; opacity:0.75; margin-bottom:2px; font-weight:700;">${esc(m.sender_name)} · ${esc(new Date(m.created_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))}</div>
        <div>${esc(m.body)}</div>
      </div>
    `).join('');
    box.scrollTop = box.scrollHeight;
  }

  function renderConsultsPanelPreserveDraft() {
    const inp = document.getElementById('doc-chat-input');
    const draft = inp ? inp.value : '';
    const hadFocus = inp && document.activeElement === inp;
    renderConsultsPanel();
    const newInp = document.getElementById('doc-chat-input');
    if (newInp && draft) newInp.value = draft;
    if (newInp && hadFocus) newInp.focus();
  }

  // ── PÔLE 1 : REQUÊTES & TÉLÉCONSULTATIONS 48H ──────────────────
  function renderConsultsPanel() {
    const host = document.getElementById('dpanel-consults');
    if (!host || !currentDoctor) return;
    const isVerified = currentDoctor.verification_status === 'verified';
    const all = MedecinStore.getConsultations();
    const incoming = all.filter((c) => c.status === 'searching' || (c.status === 'active_48h' && c.doctor_id === currentDoctor.id && c.doctor_payout_status === 'pending'));
    const incomingIds = new Set(incoming.map((c) => c.id));
    const mine = all.filter((c) => c.doctor_id === currentDoctor.id && !incomingIds.has(c.id));

    const badge = document.getElementById('doc-badge-consults');
    if (badge) badge.textContent = String(incoming.length + mine.filter((c) => c.status === 'active' || c.status === 'active_48h').length);

    const activeConsult = mine.find((c) => c.id === selectedConsultId) || mine[0] || null;
    if (activeConsult) selectedConsultId = activeConsult.id;
    const msgs = activeConsult ? MedecinStore.getMessages(activeConsult.id) : [];
    const expiredOrClosed = isConsultExpiredOrClosed(activeConsult);

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:1fr 1.25fr; gap:16px;" class="pg-two-col">
        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
            <h3 style="margin:0; font-size:15px; font-weight:800; color:#38bdf8;">🩺 Requêtes &amp; Sessions 48h (${mine.length + incoming.length})</h3>
            <button type="button" class="btn btn--secondary btn--sm" data-action="refresh-consults">🔄 Actualiser</button>
          </div>
          ${incoming.length > 0 ? `<div style="font-size:11.5px; font-weight:800; color:#fbbf24; margin-bottom:8px;">🔔 NOUVELLES REQUÊTES PAYÉES (2 500 FCFA DIRECT OM/MoMo)</div>` : ''}
          ${incoming.map((c) => `
            <div style="padding:12px; border-radius:12px; background:rgba(245,158,11,0.1); border:1px solid rgba(251,191,36,0.45); margin-bottom:10px;">
              <div style="display:flex; justify-content:space-between; font-size:12px;">
                <strong>👤 ${esc(c.patient_alias)}</strong>
                <span style="color:#fbbf24; font-weight:800;">+2 500 FCFA</span>
              </div>
              <div style="font-size:12px; color:#cbd5e1; margin:4px 0 8px;">${esc(c.symptoms)}</div>
              <button type="button" class="btn btn--primary btn--sm btn--block" data-action="accept-consult" data-id="${esc(c.id)}" ${isVerified ? '' : 'disabled'}>
                ${isVerified ? '✅ Accepter &amp; Déclencher 2 500 F OM/MoMo' : '⏳ Validation ONMC requise'}
              </button>
            </div>
          `).join('')}

          ${mine.length === 0 ? '<div style="text-align:center; padding:26px; color:#94a3b8; font-size:13px;">Aucune téléconsultation active. Restez 🟢 Disponible pour recevoir les demandes patients.</div>' : mine.map((c) => `
            <div data-action="select-consult" data-id="${esc(c.id)}" role="button" tabindex="0" style="cursor:pointer; padding:12px; border-radius:12px; margin-bottom:8px; background:${c.id === selectedConsultId ? 'rgba(20,184,166,0.16)' : 'rgba(15,23,42,0.65)'}; border:1px solid ${c.id === selectedConsultId ? '#2dd4bf' : 'rgba(148,163,184,0.18)'};">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <strong style="color:#fff; font-size:13.5px;">👤 ${esc(c.patient_alias)} ${c.patient_age ? `(${esc(c.patient_age)} ans)` : ''}</strong>
                <span style="font-size:10.5px; font-weight:800; color:${c.status === 'completed' ? '#94a3b8' : '#34d399'};">${c.status === 'completed' ? '✓ Clôturée' : '⏱️ ' + esc(MedecinStore.remaining48hLabel(c.session_expires_at))}</span>
              </div>
              <div style="font-size:12px; color:#cbd5e1; margin-top:4px;">${esc(c.symptoms)}</div>
              <div style="font-size:11px; margin-top:5px;">${renderPayoutBadgeHtml(c)}</div>
            </div>
          `).join('')}
        </div>

        <div class="pharm-card">
          ${!activeConsult ? '<div style="text-align:center; padding:48px 16px; color:#94a3b8;">Sélectionnez une consultation à gauche pour dialoguer avec le patient et rédiger une ordonnance signée.</div>' : `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding-bottom:10px; border-bottom:1px solid rgba(148,163,184,0.15); margin-bottom:10px;">
              <div>
                <div style="font-weight:800; font-size:15px; color:#2dd4bf;">💬 Téléconsultation 48h — ${esc(activeConsult.patient_alias)}</div>
                <div style="font-size:11.5px; color:#94a3b8;">${activeConsult.status === 'completed' ? '✓ Consultation clôturée' : '⏱️ ' + esc(MedecinStore.remaining48hLabel(activeConsult.session_expires_at))} · Confidentiel</div>
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${!expiredOrClosed ? `
                  <button type="button" class="btn btn--secondary btn--sm" data-action="start-webrtc" data-id="${esc(activeConsult.id)}" data-peer="${esc(activeConsult.patient_alias || 'Patient')}" data-video="1" style="border-color:rgba(56,189,248,0.5); color:#38bdf8; font-weight:800;">📹 Vidéo</button>
                  <button type="button" class="btn btn--secondary btn--sm" data-action="start-webrtc" data-id="${esc(activeConsult.id)}" data-peer="${esc(activeConsult.patient_alias || 'Patient')}" data-video="0" style="border-color:rgba(45,212,191,0.5); color:#2dd4bf; font-weight:800;">🎙️ Audio</button>
                ` : ''}
                <button type="button" class="btn btn--primary btn--sm" data-action="open-rx-consult" data-id="${esc(activeConsult.id)}" ${isVerified ? '' : 'disabled'} style="background:linear-gradient(135deg,#fbbf24,#d97706)!important; color:#0f172a!important; border:none!important; font-weight:900;">
                  📝 Prescrire
                </button>
                ${activeConsult.status !== 'completed' ? `<button type="button" class="btn btn--secondary btn--sm" data-action="close-consult" data-id="${esc(activeConsult.id)}" style="color:#f87171;">✓ Clôturer</button>` : ''}
              </div>
            </div>
            <div style="font-size:11px; color:#fca5a5; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.3); border-radius:8px; padding:7px 10px; margin-bottom:10px;">
              🚨 <strong>Urgence vitale</strong> : en cas de détresse respiratoire, douleur thoracique aiguë ou perte de connaissance, orientez immédiatement le patient vers les urgences ou le <strong>SAMU 119 / Pompiers 118</strong>.
            </div>
            <div class="pg-consult-chat" id="doc-chat-box">
              ${msgs.map((m) => `
                <div class="pg-chat-msg ${m.sender_role === 'doctor' ? 'pg-chat-msg--doctor' : 'pg-chat-msg--patient'}">
                  <div style="font-size:10px; opacity:0.75; margin-bottom:2px; font-weight:700;">${esc(m.sender_name)} · ${esc(new Date(m.created_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))}</div>
                  <div>${esc(m.body)}</div>
                </div>
              `).join('')}
            </div>
            ${expiredOrClosed
              ? '<div style="margin-top:10px; padding:10px; border-radius:8px; background:rgba(148,163,184,0.12); color:#94a3b8; font-size:12px; text-align:center;">🔒 Cette session de téléconsultation est clôturée ou expirée (48h). L\'historique reste consultable.</div>'
              : `<div style="display:flex; gap:8px; margin-top:10px;">
                  <input type="text" id="doc-chat-input" class="form-input" placeholder="Répondre au patient (Entrée pour envoyer)..." style="flex:1;" aria-label="Message au patient">
                  <button type="button" class="btn btn--primary btn--sm" data-action="send-chat">Envoyer</button>
                </div>`
            }
          `}
        </div>
      </div>
    `;
    const box = document.getElementById('doc-chat-box');
    if (box) box.scrollTop = box.scrollHeight;
  }

  async function acceptRequest(consultId) {
    if (!currentDoctor) return;
    try {
      const res = await MedecinStore.acceptConsultation(consultId, currentDoctor);
      selectedConsultId = consultId;
      const p = res && res.payout;
      if (p && p.success) {
        toast(`✅ Consultation acceptée ! 2 500 FCFA transférés via NotchPay (${p.payout_ref || 'OK'}).`, 'success');
      } else if (p && !p.success) {
        toast('⚠️ Consultation acceptée, mais le virement NotchPay est en file d\'attente. Vous pouvez le relancer depuis la fiche.', 'warning');
      } else {
        toast('✅ Téléconsultation acceptée ! Fenêtre 48h démarrée.', 'success');
      }
      renderConsultsPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function retryPayoutAction(consultId, paymentRef) {
    try {
      const res = await MedecinStore.retryDoctorPayout(consultId, paymentRef);
      toast(`✅ Reversement 2 500 FCFA confirmé (${res.payout_ref || 'OK'}) !`, 'success');
      renderConsultsPanel();
      if (activeTab === 'finance') renderFinancePanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function closeActiveConsult(consultId) {
    if (!consultId) return;
    try {
      await MedecinStore.closeConsultation(consultId);
      toast('✓ Téléconsultation clôturée.', 'info');
      renderConsultsPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  function selectConsult(id) {
    selectedConsultId = id;
    renderConsultsPanel();
    if (typeof MedecinStore.syncMessages === 'function') {
      MedecinStore.syncMessages(id).then(() => {
        if (selectedConsultId === id && activeTab === 'consults') refreshChatMessagesOnly(id);
      }).catch(() => {});
    }
  }

  async function sendChatMessage() {
    const inp = document.getElementById('doc-chat-input');
    if (!inp || !inp.value.trim() || !selectedConsultId || !currentDoctor) return;
    const text = inp.value.trim();
    inp.disabled = true;
    try {
      await MedecinStore.addConsultationMessage(selectedConsultId, 'doctor', `${currentDoctor.title} ${currentDoctor.full_name}`, text);
      inp.value = '';
      refreshChatMessagesOnly(selectedConsultId);
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    } finally {
      inp.disabled = false;
      inp.focus();
    }
  }

  function openRxForConsult(consultId) {
    selectedConsultId = consultId;
    switchTab('prescriptions');
  }

  // ── PÔLE 2 : ORDONNANCES SIGNÉES ───────────────────────────────
  function renderPrescriptionsPanel() {
    const host = document.getElementById('dpanel-prescriptions');
    if (!host || !currentDoctor) return;
    const isVerified = currentDoctor.verification_status === 'verified';
    const consults = MedecinStore.getConsultations().filter((c) => c.doctor_id === currentDoctor.id);
    const rxs = MedecinStore.getPrescriptions().filter((r) => r.doctor_id === currentDoctor.id);
    const safeSig = MedecinStore.sanitizeSignatureDataUrl(currentDoctor.signature_data_url);

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:1.1fr 0.9fr; gap:16px;" class="pg-two-col">
        <div class="pharm-card">
          <h3 style="margin:0 0 12px; font-size:15px; font-weight:800; color:#fbbf24;">📝 Rédiger une Ordonnance Médicale Signée</h3>
          <div class="form-group" style="margin-bottom:10px;">
            <label class="form-label" for="rx-consult-select">Patient / Téléconsultation associée</label>
            <select id="rx-consult-select" class="form-input form-select">
              ${consults.map((c) => `<option value="${esc(c.id)}" ${c.id === selectedConsultId ? 'selected' : ''}>${esc(c.patient_alias)} — ${esc(String(c.symptoms || '').slice(0, 42))}</option>`).join('')}
              <option value="" ${!selectedConsultId ? 'selected' : ''}>Patient externe / Consultation libre</option>
            </select>
          </div>
          <div class="pa-grid-2" style="margin-bottom:10px;">
            <div class="form-group">
              <label class="form-label" for="rx-patient-name">Nom du Patient</label>
              <input type="text" id="rx-patient-name" class="form-input" placeholder="Ex: M. Jean Paul" value="${esc((consults.find((c) => c.id === selectedConsultId) || {}).patient_alias || '')}">
            </div>
            <div class="form-group">
              <label class="form-label" for="rx-patient-code">Code Carnet Patient DMP (optionnel)</label>
              <input type="text" id="rx-patient-code" class="form-input" placeholder="Laisser vide si aucun code DMP fourni" value="" style="text-transform:uppercase; font-family:monospace;">
            </div>
          </div>
          <div class="form-group" style="margin-bottom:10px;">
            <label class="form-label" for="rx-diagnosis">Diagnostic confidentiel</label>
            <input type="text" id="rx-diagnosis" class="form-input" placeholder="Ex: Accès palustre simple">
          </div>

          <div style="font-size:12px; font-weight:800; color:#34d399; margin-bottom:6px;">💊 Médicaments prescrits</div>
          <div id="rx-meds-rows" style="display:flex; flex-direction:column; gap:8px; margin-bottom:10px;">
            <div class="rx-med-row">
              <input type="text" class="form-input rx-m-name" placeholder="Médicament (ex: Coartem 20/120)" aria-label="Médicament">
              <input type="text" class="form-input rx-m-dosage" placeholder="Posologie (ex: 4 cp 2x/j)" aria-label="Posologie">
              <input type="text" class="form-input rx-m-dur" placeholder="Durée (ex: 3 jours)" aria-label="Durée">
            </div>
          </div>
          <button type="button" class="btn btn--secondary btn--sm" data-action="add-rx-row" style="margin-bottom:10px;">+ Ajouter un médicament</button>

          <div class="form-group" style="margin-bottom:12px;">
            <label class="form-label" for="rx-advice">Conseils médicaux &amp; suivi</label>
            <textarea id="rx-advice" class="form-input" rows="2" placeholder="Hydratation abondante, contrôle dans 48h si fièvre persistante..."></textarea>
          </div>

          <div style="display:flex; align-items:center; justify-content:space-between; padding:10px; border-radius:10px; background:rgba(255,255,255,0.95); color:#0f172a; margin-bottom:12px;">
            <span style="font-size:11.5px; font-weight:700;">✍️ Signature apposée automatiquement :</span>
            ${safeSig ? `<img src="${esc(safeSig)}" alt="Signature" style="max-height:42px; max-width:160px;">` : '<span style="font-size:11px; color:#b91c1c;">Aucune signature enregistrée</span>'}
          </div>

          <button type="button" class="btn btn--primary btn--block" data-action="submit-rx" ${isVerified ? '' : 'disabled'}>
            ${isVerified ? '✅ Signer &amp; Transmettre au Patient (PDF)' : '⏳ Validation ONMC requise pour prescrire'}
          </button>
        </div>

        <div class="pharm-card">
          <h3 style="margin:0 0 12px; font-size:15px; font-weight:800; color:#34d399;">📜 Ordonnances Signées Émises (${rxs.length})</h3>
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${rxs.length === 0 ? '<div style="text-align:center; padding:24px; color:#94a3b8;">Aucune ordonnance émise pour l\'instant.</div>' : rxs.map((r) => `
              <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.65); border:1px solid rgba(45,212,191,0.28);">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:5px; gap:6px; flex-wrap:wrap;">
                  <strong style="color:#fbbf24; font-family:monospace;">${esc(r.rx_code)}</strong>
                  <span style="font-size:11px; color:${r.dispensation_status === 'dispensed' ? '#34d399' : '#94a3b8'}; font-weight:${r.dispensation_status === 'dispensed' ? '800' : '500'};">
                    ${r.dispensation_status === 'dispensed' ? '✅ Délivrée' : (r.dispensation_status === 'partially_dispensed' ? '⚠️ Partielle' : esc(new Date(r.created_at).toLocaleString('fr-FR')))}
                  </span>
                </div>
                <div style="font-size:13px; font-weight:700; color:#fff;">👤 ${esc(r.patient_alias)}</div>
                <div style="font-size:12px; color:#cbd5e1; margin:4px 0 8px;">💊 ${(r.medications || []).map((m) => esc(m.name)).join(' · ')}</div>
                <button type="button" class="btn btn--secondary btn--sm" data-action="download-rx" data-id="${esc(r.id)}">📄 Télécharger Ordonnance PDF Signée</button>
              </div>
            `).join('')}
          </div>
        </div>
      </div>

      <!-- v29.0 : Prescription d'Examens Biologiques & Imagerie (Médecin → Patient → Labo/Hôpital → Retour) -->
      ${renderExamOrdersBlock(consults, isVerified)}
    `;
  }

  function renderExamOrdersBlock(consults, isVerified) {
    const orders = (MedecinStore.getExamOrders ? MedecinStore.getExamOrders() : []);
    const stBadge = (eo) => {
      if (eo.has_critical_flag) return '<span style="background:rgba(239,68,68,0.22);color:#f87171;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:900;">🚨 CRITIQUE</span>';
      if (eo.status === 'completed') return '<span style="background:rgba(16,185,129,0.2);color:#34d399;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:800;">✅ Résultat reçu</span>';
      if (eo.status === 'booked') return '<span style="background:rgba(56,189,248,0.18);color:#7dd3fc;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:800;">📅 RDV Labo pris</span>';
      return '<span style="background:rgba(251,191,36,0.18);color:#fbbf24;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:800;">⏳ Prescrit</span>';
    };
    return `
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:16px;" class="pg-two-col">
        <div class="pharm-card" style="border-color:rgba(167,139,250,0.4);">
          <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#c4b5fd;">🔬 Prescrire un Bilan / Examen (Labo · Hôpital)</h3>
          <p style="font-size:12px; color:#94a3b8; margin:0 0 10px;">
            Le patient réserve en 1 clic chez un laboratoire ou hôpital partenaire — le compte-rendu vous revient automatiquement ici avec alerte si valeur critique.
          </p>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <div class="form-group">
              <label class="form-label" for="exm-patient-name">Patient *</label>
              <input type="text" id="exm-patient-name" class="form-input" placeholder="Nom / Alias" value="${esc((consults.find((c) => c.id === selectedConsultId) || {}).patient_alias || '')}">
            </div>
            <div class="form-group">
              <label class="form-label" for="exm-urgency">Urgence</label>
              <select id="exm-urgency" class="form-input form-select">
                <option value="normal">Standard</option>
                <option value="urgent">🚨 Urgent</option>
              </select>
            </div>
          </div>
          <div class="form-group" style="margin-bottom:8px;">
            <label class="form-label" for="exm-list">Examens prescrits (séparés par une virgule) *</label>
            <input type="text" id="exm-list" class="form-input" placeholder="Ex : NFS, Goutte épaisse, Glycémie à jeun, CRP">
          </div>
          <div class="form-group" style="margin-bottom:10px;">
            <label class="form-label" for="exm-indication">Renseignements cliniques pour le biologiste</label>
            <input type="text" id="exm-indication" class="form-input" placeholder="Ex : Fièvre depuis 72h, suspicion paludisme...">
          </div>
          <button type="button" class="btn btn--primary btn--block" data-action="submit-exam-order" ${isVerified ? '' : 'disabled'}>
            ${isVerified ? '🔬 Prescrire &amp; Transmettre le Bon d\'Examens' : '⏳ Validation ONMC requise'}
          </button>
        </div>

        <div class="pharm-card">
          <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#38bdf8;">📥 Suivi Bons d'Examens &amp; Retours Labo (${orders.length})</h3>
          <div style="display:flex; flex-direction:column; gap:8px; max-height:360px; overflow-y:auto;">
            ${orders.length === 0 ? '<div style="text-align:center; padding:22px; color:#94a3b8; font-size:12.5px;">Aucun bon d\'examen prescrit.</div>' : orders.map((eo) => `
              <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.7); border:1px solid ${eo.has_critical_flag ? 'rgba(239,68,68,0.6)' : 'rgba(56,189,248,0.28)'};">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                  <strong style="color:#fbbf24; font-family:monospace; font-size:12px;">${esc(eo.order_code)}</strong>
                  ${stBadge(eo)}
                </div>
                <div style="font-size:12.5px; font-weight:700; color:#fff;">👤 ${esc(eo.patient_alias)} · 🔬 ${(eo.exams || []).map((x) => esc(x.name || x)).join(', ')}</div>
                ${eo.facility_name ? `<div style="font-size:11.5px; color:#c4b5fd; margin-top:2px;">🏥 ${esc(eo.facility_name)}${eo.lab_order_code ? ' · Réf. ' + esc(eo.lab_order_code) : ''}</div>` : ''}
                ${eo.result_summary ? `<div style="font-size:12px; color:#d1fae5; margin-top:5px; padding:6px 8px; border-radius:8px; background:rgba(16,185,129,0.12);">📋 ${esc(eo.result_summary)}</div>` : ''}
                ${eo.facility_id ? `
                  <div style="margin-top:6px;">
                    <button type="button" class="btn btn--secondary btn--sm" data-action="chat-lab-exam" data-fac-id="${esc(eo.facility_id)}" data-fac-name="${esc(eo.facility_name || 'Laboratoire')}" data-ref="${esc(eo.lab_order_code || eo.order_code)}" style="font-size:11px; color:#7dd3fc;">💬 Contacter le Labo / Biologiste</button>
                  </div>
                ` : ''}
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  async function submitExamOrder() {
    if (!currentDoctor) return;
    const rawExams = (document.getElementById('exm-list')?.value || '').trim();
    const exams = rawExams.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean).map((name) => ({ name }));
    if (exams.length === 0) {
      toast('⚠️ Indiquez au moins un examen à prescrire.', 'error');
      return;
    }
    const cid = document.getElementById('rx-consult-select')?.value || selectedConsultId || '';
    const consult = MedecinStore.getConsultations().find((c) => c.id === cid) || null;
    try {
      const order = await MedecinStore.createExamOrder(currentDoctor, consult, {
        patient_alias: document.getElementById('exm-patient-name')?.value || 'Patient',
        patient_code: (document.getElementById('rx-patient-code')?.value || '').trim().toUpperCase(),
        exams,
        clinical_indication: document.getElementById('exm-indication')?.value || '',
        urgency: document.getElementById('exm-urgency')?.value || 'normal'
      });
      toast(`🔬 Bon d'examens ${order.order_code} transmis au patient !`, 'success');
      renderPrescriptionsPanel();
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur prescription examens'), 'error');
    }
  }

  function addRxMedRow() {
    const wrap = document.getElementById('rx-meds-rows');
    if (!wrap) return;
    const row = document.createElement('div');
    row.className = 'rx-med-row rx-med-row--removable';
    row.innerHTML = `
      <input type="text" class="form-input rx-m-name" placeholder="Médicament..." aria-label="Médicament">
      <input type="text" class="form-input rx-m-dosage" placeholder="Posologie..." aria-label="Posologie">
      <input type="text" class="form-input rx-m-dur" placeholder="Durée..." aria-label="Durée">
      <button type="button" class="btn btn--secondary btn--sm" data-action="remove-rx-row" aria-label="Supprimer cette ligne" style="color:#f87171; padding:0 10px;">×</button>
    `;
    wrap.appendChild(row);
  }

  async function submitPrescription() {
    if (!currentDoctor) return;
    const cid = document.getElementById('rx-consult-select')?.value || '';
    const consult = MedecinStore.getConsultations().find((c) => c.id === cid) || null;
    const meds = [];
    document.querySelectorAll('.rx-med-row').forEach((row) => {
      const name = (row.querySelector('.rx-m-name')?.value || '').trim();
      const dosage = (row.querySelector('.rx-m-dosage')?.value || '').trim();
      const duration = (row.querySelector('.rx-m-dur')?.value || '').trim();
      if (name) meds.push({ name, dosage, duration });
    });
    try {
      const rawCode = (document.getElementById('rx-patient-code')?.value || '').trim().toUpperCase();
      const rx = await MedecinStore.issueSignedPrescription(currentDoctor, consult, {
        patient_alias: document.getElementById('rx-patient-name')?.value || 'Patient',
        patient_code: /^PG-PAT-[A-Z0-9-]{4,}$/i.test(rawCode) ? rawCode : '',
        diagnosis: document.getElementById('rx-diagnosis')?.value || '',
        advice: document.getElementById('rx-advice')?.value || '',
        medications: meds
      });

      // C5 : Zéro fallback codé en dur `'PG-PAT-237890'` ! Envoi DMP uniquement si un code explicite valide est saisi.
      let dmpSent = false;
      if (rawCode) {
        if (!/^PG-PAT-[A-Z0-9-]{4,}$/i.test(rawCode)) {
          toast('⚠️ Ordonnance signée, mais le Code Carnet Patient DMP saisi est invalide (non envoyé au DMP).', 'warning');
        } else {
          const dmp = await ensureDmpLoaded().catch(() => null);
          if (dmp && typeof dmp.pushMedicalRecord === 'function') {
            await dmp.pushMedicalRecord({ patient_code: rawCode }, {
              category: 'prescription',
              title: `Ordonnance Signée ${rx.rx_code} (${meds.length} médicament(s))`,
              summary: meds.map((m) => `${m.name}${m.dosage ? ' — ' + m.dosage : ''}${m.duration ? ' (' + m.duration + ')' : ''}`).join(' · '),
              issuer_type: 'doctor',
              issuer_id: currentDoctor.id,
              issuer_name: `${currentDoctor.title} ${currentDoctor.full_name} (${currentDoctor.onmc_number})`,
              external_ref: rx.rx_code,
              content_json: { rx_id: rx.id, rx_code: rx.rx_code, diagnosis: rx.diagnosis, advice: rx.advice, medications: meds }
            });
            dmpSent = true;
          }
        }
      }

      toast(dmpSent
        ? `✅ Ordonnance ${rx.rx_code} signée et déposée dans le Carnet Médical ${rawCode} !`
        : `✅ Ordonnance ${rx.rx_code} signée et enregistrée !`, 'success');
      renderPrescriptionsPanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  // ── PÔLE 3 : HORAIRES DE CONSULTATION & RENDEZ-VOUS ────────────
  function renderSchedulePanel() {
    const host = document.getElementById('dpanel-schedule');
    if (!host || !currentDoctor) return;
    const sched = currentDoctor.consultation_hours || MedecinStore.DEFAULT_SCHEDULE;
    const days = [
      ['lun', 'Lundi'], ['mar', 'Mardi'], ['mer', 'Mercredi'],
      ['jeu', 'Jeudi'], ['ven', 'Vendredi'], ['sam', 'Samedi'], ['dim', 'Dimanche']
    ];
    const appts = MedecinStore.getAppointments().filter((a) => a.doctor_id === currentDoctor.id);
    const eff = MedecinStore.getEffectiveAvailability(currentDoctor);

    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:16px; border-color:rgba(45,212,191,0.45); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
        <div>
          <div style="font-size:11px; font-weight:800; color:#2dd4bf; text-transform:uppercase;">⚡ Disponibilité / Indisponibilité Temporisée Automatisée</div>
          <div style="font-size:15.5px; font-weight:900; color:${eff.badgeColor}; margin-top:3px;">${esc(eff.fullLabel)}</div>
          ${currentDoctor.availability_note ? `<div style="font-size:12px; color:#cbd5e1; margin-top:2px;">📝 ${esc(currentDoctor.availability_note)}</div>` : ''}
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn--primary btn--sm" data-action="open-availability" data-status="available">🟢 Disponible (Durée...)</button>
          <button type="button" class="btn btn--secondary btn--sm" data-action="open-availability" data-status="busy" style="color:#fbbf24;">🟡 Occupé (Durée...)</button>
          <button type="button" class="btn btn--secondary btn--sm" data-action="open-availability" data-status="offline" style="color:#f87171;">🔴 Indisponible (Durée...)</button>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:1fr 1fr; gap:16px;" class="pg-two-col">
        <div class="pharm-card">
          <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#2dd4bf;">🕒 Mes Horaires de Consultation Automatisés</h3>
          <p style="font-size:12px; color:#94a3b8; margin-bottom:12px;">Définissez vos plages d'ouverture enregistrées sur le serveur.</p>
          <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:14px;">
            ${days.map(([k, lbl]) => {
              const s = sched[k] || { active: false, start: '08:00', end: '18:00' };
              return `
                <div class="doc-sched-row">
                  <label for="sch-act-${k}" style="display:flex; align-items:center; gap:6px; font-size:13px; font-weight:700; color:#e2e8f0;">
                    <input type="checkbox" id="sch-act-${k}" ${s.active ? 'checked' : ''}> ${lbl}
                  </label>
                  <input type="time" id="sch-start-${k}" class="form-input" value="${esc(s.start || '08:00')}" aria-label="Début ${lbl}" style="min-height:38px;">
                  <input type="time" id="sch-end-${k}" class="form-input" value="${esc(s.end || '18:00')}" aria-label="Fin ${lbl}" style="min-height:38px;">
                </div>
              `;
            }).join('')}
          </div>
          <button type="button" class="btn btn--primary btn--block" data-action="save-schedule">💾 Enregistrer mes Horaires</button>
        </div>

        <div class="pharm-card">
          <h3 style="margin:0 0 12px; font-size:15px; font-weight:800; color:#fbbf24;">📅 Rendez-Vous Patients (${appts.length})</h3>
          <div style="display:flex; flex-direction:column; gap:10px;">
            ${appts.length === 0 ? '<div style="text-align:center; padding:26px; color:#94a3b8;">Aucun rendez-vous réservé pour le moment.</div>' : appts.map((a) => `
              <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.65); border:1px solid rgba(148,163,184,0.2);">
                <div style="display:flex; justify-content:space-between; align-items:center;">
                  <strong style="color:#fff;">👤 ${esc(a.patient_name)}</strong>
                  <span style="font-size:11px; font-weight:800; color:${a.status === 'confirmed' ? '#34d399' : '#fbbf24'};">${esc(String(a.status || 'pending').toUpperCase())}</span>
                </div>
                <div style="font-size:12px; color:#cbd5e1; margin:4px 0;">📅 ${esc(new Date(a.scheduled_at).toLocaleString('fr-FR'))} · ${a.mode === 'cabinet' ? '🏥 Cabinet' : '📱 Téléconsultation'}</div>
                <div style="font-size:11.5px; color:#94a3b8; margin-bottom:8px;">Motif : ${esc(a.reason)}</div>
                <div style="display:flex; gap:6px;">
                  <button type="button" class="btn btn--primary btn--sm" data-action="set-appt-status" data-id="${esc(a.id)}" data-status="confirmed">✅ Confirmer</button>
                  <button type="button" class="btn btn--secondary btn--sm" data-action="set-appt-status" data-id="${esc(a.id)}" data-status="cancelled" style="color:#f87171;">❌ Annuler</button>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  async function saveSchedule() {
    if (!currentDoctor) return;
    const out = {};
    ['lun', 'mar', 'mer', 'jeu', 'ven', 'sam', 'dim'].forEach((k) => {
      out[k] = {
        active: !!document.getElementById('sch-act-' + k)?.checked,
        start: document.getElementById('sch-start-' + k)?.value || '08:00',
        end: document.getElementById('sch-end-' + k)?.value || '18:00'
      };
    });
    try {
      currentDoctor = await MedecinStore.updateDoctorProfile(currentDoctor, { consultation_hours: out });
      updateHeader();
      toast('✅ Horaires de consultation enregistrés sur le serveur.', 'success');
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function setApptStatus(id, st) {
    try {
      await MedecinStore.updateAppointmentStatus(id, st);
      toast('✅ Statut du rendez-vous mis à jour.', 'success');
      renderSchedulePanel();
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  // ── PÔLE 4 : REVENUS OM/MoMo & ABONNEMENT (E1 : montants réels confirmés uniquement) ──
  function renderFinancePanel() {
    const host = document.getElementById('dpanel-finance');
    if (!host || !currentDoctor) return;
    const mine = MedecinStore.getConsultations().filter((c) => c.doctor_id === currentDoctor.id);
    const confirmedList = mine.filter((c) => PAID_PAYOUT_STATES.has(String(c.doctor_payout_status || '').toLowerCase()));
    const pendingList = mine.filter((c) => !PAID_PAYOUT_STATES.has(String(c.doctor_payout_status || '').toLowerCase()) && Number(c.doctor_payout_amount || 0) > 0);
    const totalConfirmed = confirmedList.reduce((s, c) => s + Number(c.doctor_payout_amount || 0), 0);
    const totalPending = pendingList.reduce((s, c) => s + Number(c.doctor_payout_amount || 0), 0);
    const rxCount = MedecinStore.getPrescriptions().filter((r) => r.doctor_id === currentDoctor.id).length;

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:12px; margin-bottom:16px;">
        <div class="pharm-card" style="text-align:center;"><div style="font-size:11px; color:#94a3b8; font-weight:800;">HONORAIRES VIRÉS (CONFIRMÉS)</div><div style="font-size:26px; font-weight:900; color:#34d399; margin-top:4px;">${totalConfirmed.toLocaleString('fr-FR')} F</div></div>
        <div class="pharm-card" style="text-align:center;"><div style="font-size:11px; color:#94a3b8; font-weight:800;">EN ATTENTE / FILE NOTCHPAY</div><div style="font-size:24px; font-weight:900; color:#fbbf24; margin-top:4px;">${totalPending.toLocaleString('fr-FR')} F</div></div>
        <div class="pharm-card" style="text-align:center;"><div style="font-size:11px; color:#94a3b8; font-weight:800;">TÉLÉCONSULTATIONS 48H</div><div style="font-size:26px; font-weight:900; color:#38bdf8; margin-top:4px;">${mine.length}</div></div>
        <div class="pharm-card" style="text-align:center;"><div style="font-size:11px; color:#94a3b8; font-weight:800;">ORDONNANCES SIGNÉES</div><div style="font-size:26px; font-weight:900; color:#fbbf24; margin-top:4px;">${rxCount}</div></div>
        <div class="pharm-card" style="text-align:center;"><div style="font-size:11px; color:#94a3b8; font-weight:800;">COMPTE VERSEMENT DIRECT</div><div style="font-size:15px; font-weight:900; color:#2dd4bf; margin-top:10px;">${esc((currentDoctor.payout_operator || 'momo').toUpperCase())} · ${esc(currentDoctor.payout_phone || currentDoctor.phone)}</div></div>
      </div>

      ${pendingList.length > 0 ? `
        <div class="pharm-card" style="margin-bottom:16px; border-color:rgba(251,191,36,0.4);">
          <h3 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#fbbf24;">⚠️ Reversements en attente (${pendingList.length})</h3>
          ${pendingList.map((c) => `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; padding:8px 0; border-bottom:1px solid rgba(148,163,184,0.12); font-size:12px;">
              <div><strong>${esc(c.patient_alias)}</strong> · ${esc(new Date(c.created_at).toLocaleDateString('fr-FR'))} · <span style="color:#fbbf24;">${esc(c.doctor_payout_status || 'pending')}</span></div>
              ${c.payment_ref ? `<button type="button" class="btn btn--secondary btn--sm" data-action="retry-payout" data-id="${esc(c.id)}" data-ref="${esc(c.payment_ref)}">🔄 Relancer le virement 2 500 F</button>` : ''}
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="pharm-card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <h3 style="margin:0; font-size:15px; font-weight:800; color:#fbbf24;">💳 Mon Abonnement Plateforme (5 000 F/mois · 50 000 F/an · 14j gratuits)</h3>
          <button type="button" class="btn btn--primary btn--sm" data-action="open-subscription">💳 Gérer mon Abonnement</button>
        </div>
        <p style="font-size:12.5px; color:#cbd5e1; margin:0;">
          Chaque téléconsultation patient est facturée <strong>2 600 FCFA</strong> : <strong>2 500 FCFA</strong> sont transférés sur votre compte <strong>${esc((currentDoctor.payout_operator || 'momo').toUpperCase())} (${esc(currentDoctor.payout_phone || currentDoctor.phone)})</strong> dès votre prise en charge et <strong>100 FCFA</strong> couvrent les frais techniques NotchPay.
        </p>
      </div>
    `;
  }

  // ── PÔLE 5 : PROFIL ONMC, MULTI-SPÉCIALITÉS & SIGNATURE ────────
  function renderProfilePanel() {
    const host = document.getElementById('dpanel-profile');
    if (!host || !currentDoctor) return;
    if (profSigPad && profSigPad.destroy) {
      profSigPad.destroy();
      profSigPad = null;
    }
    const specs = MedecinStore.getDoctorSpecialties(currentDoctor);
    host.innerHTML = `
      <div class="pharm-card" style="max-width:700px; margin:0 auto;">
        <h3 style="margin:0 0 12px; font-size:15.5px; font-weight:800; color:#2dd4bf;">✍️ Profil ONMC, Multi-Spécialités, OM/MoMo &amp; Signature</h3>
        <div class="form-group" style="margin-bottom:12px;">
          <label class="form-label" for="prof-spec-select">Mes Spécialités Médicales (${specs.length})</label>
          <div style="display:flex; gap:8px; margin-bottom:8px;">
            <select id="prof-spec-select" class="form-input form-select" style="flex:1;">
              ${MedecinStore.SPECIALTIES.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
            </select>
            <button type="button" class="btn btn--secondary btn--sm" data-action="add-prof-spec">+ Ajouter</button>
          </div>
          <div style="display:flex; flex-wrap:wrap; gap:6px;">
            ${specs.map((sp) => `
              <span style="display:inline-flex; align-items:center; gap:5px; padding:4px 10px; border-radius:999px; background:rgba(56,189,248,0.16); border:1px solid rgba(56,189,248,0.45); color:#7dd3fc; font-size:12px; font-weight:800;">
                🩺 ${esc(sp)}
                ${specs.length > 1 ? `<button type="button" data-action="remove-prof-spec" data-spec="${esc(sp)}" aria-label="Retirer ${esc(sp)}" style="background:none;border:none;color:#fda4af;cursor:pointer;font-weight:900;">×</button>` : ''}
              </span>
            `).join('')}
          </div>
        </div>
        <div class="pa-grid-2" style="margin-bottom:12px;">
          <div class="form-group"><label class="form-label" for="prof-payout-phone">Numéro Versement OM / MoMo</label><input type="tel" id="prof-payout-phone" class="form-input" value="${esc(currentDoctor.payout_phone || currentDoctor.phone || '')}"></div>
          <div class="form-group"><label class="form-label" for="prof-payout-op">Opérateur Versement</label>
            <select id="prof-payout-op" class="form-input form-select">
              <option value="momo" ${currentDoctor.payout_operator !== 'om' ? 'selected' : ''}>MTN MoMo</option>
              <option value="om" ${currentDoctor.payout_operator === 'om' ? 'selected' : ''}>Orange Money</option>
            </select>
          </div>
        </div>
        <label class="form-label" for="doc-prof-sig-canvas">Redessiner votre signature manuscrite (apposée sur vos ordonnances PDF)</label>
        <div class="pg-sig-wrap" style="margin-bottom:8px;">
          <canvas id="doc-prof-sig-canvas" class="pg-sig-canvas"></canvas>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn--secondary btn--sm" id="btn-prof-sig-clear">🧹 Effacer Signature</button>
          <button type="button" class="btn btn--primary btn--sm" data-action="save-profile">💾 Enregistrer Profil &amp; Signature</button>
          <button type="button" class="btn btn--secondary btn--sm" data-action="export-fhir" style="border-color:rgba(56,189,248,0.45); color:#38bdf8;">🔗 Export FHIR R4 (DPI Cabinet)</button>
        </div>
      </div>
    `;
    setTimeout(() => {
      profSigPad = createSignaturePad('doc-prof-sig-canvas');
      if (profSigPad && currentDoctor.signature_data_url) profSigPad.loadImage(currentDoctor.signature_data_url);
      document.getElementById('btn-prof-sig-clear')?.addEventListener('click', () => profSigPad && profSigPad.clear());
    }, 60);
  }

  async function saveProfileAndSignature() {
    if (!currentDoctor) return;
    const rawPhone = document.getElementById('prof-payout-phone')?.value || '';
    const op = document.getElementById('prof-payout-op')?.value === 'om' ? 'om' : 'momo';
    const updates = { payout_phone: rawPhone, payout_operator: op };
    if (profSigPad && profSigPad.hasSignature()) {
      updates.signature_data_url = profSigPad.toDataURL();
    }
    try {
      currentDoctor = await MedecinStore.updateDoctorProfile(currentDoctor, updates);
      updateHeader();
      toast('✅ Profil médical, numéro de reversement et signature enregistrés sur le serveur !', 'success');
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function openPatientDmp() {
    if (!currentDoctor) return;
    try {
      const dmp = await ensureDmpLoaded();
      if (dmp && typeof dmp.openProfessionalDmpViewer === 'function') {
        dmp.openProfessionalDmpViewer('doctor', `${currentDoctor.title || 'Dr'} ${currentDoctor.full_name} (${currentDoctor.onmc_number})`);
      }
    } catch (err) {
      toast('❌ Impossible de charger le module Carnet Médical DMP.', 'error');
    }
  }

  // M3 : Export HL7 FHIR R4 conforme (Practitioner dans entry, MedicationRequest avec intent + medicationCodeableConcept, revokeObjectURL)
  function exportFhirCabinetBundle() {
    if (!currentDoctor) return;
    const rxs = MedecinStore.getPrescriptions().filter((r) => r.doctor_id === currentDoctor.id);
    const practId = 'pract-' + String(currentDoctor.onmc_number || currentDoctor.id).replace(/[^A-Za-z0-9-]/g, '');
    const practitionerEntry = {
      fullUrl: `urn:uuid:${practId}`,
      resource: {
        resourceType: 'Practitioner',
        id: practId,
        identifier: [{ system: 'https://onmc.cm/identifier', value: currentDoctor.onmc_number || '' }],
        name: [{ text: `${currentDoctor.title || 'Dr'} ${currentDoctor.full_name}` }],
        qualification: [{ code: { text: currentDoctor.specialty || 'Médecine Générale' } }]
      }
    };
    const rxEntries = rxs.map((r) => ({
      fullUrl: `urn:uuid:${r.rx_code || r.id}`,
      resource: {
        resourceType: 'MedicationRequest',
        id: r.rx_code || r.id,
        status: 'active',
        intent: 'order',
        medicationCodeableConcept: {
          text: (r.medications || []).map((m) => m.name).filter(Boolean).join(', ') || 'Prescription médicale'
        },
        subject: { display: r.patient_alias || 'Patient' },
        authoredOn: r.created_at,
        requester: { reference: `Practitioner/${practId}`, display: `${currentDoctor.title || 'Dr'} ${currentDoctor.full_name}` },
        dosageInstruction: (r.medications || []).map((m) => ({
          text: `${m.name || ''} ${m.dosage || ''} ${m.duration || ''}`.trim()
        }))
      }
    }));

    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      timestamp: new Date().toISOString(),
      entry: [practitionerEntry].concat(rxEntries)
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/fhir+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `PharmaGarde_DPI_FHIR_${currentDoctor.onmc_number || 'ONMC'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('🔗 Export HL7 FHIR R4 conforme téléchargé !', 'success');
  }

  async function addProfileSpecialty() {
    if (!currentDoctor) return;
    const sp = document.getElementById('prof-spec-select')?.value;
    if (!sp) return;
    const cur = MedecinStore.getDoctorSpecialties(currentDoctor);
    if (!cur.includes(sp)) {
      const next = cur.concat([sp]);
      try {
        currentDoctor = await MedecinStore.updateDoctorProfile(currentDoctor, { specialties: next, specialty: next[0] });
        updateHeader();
        renderProfilePanel();
        toast(`✅ Spécialité « ${sp} » enregistrée sur le serveur !`, 'success');
      } catch (err) {
        toast('❌ ' + err.message, 'error');
      }
    }
  }

  async function removeProfileSpecialty(sp) {
    if (!currentDoctor) return;
    const cur = MedecinStore.getDoctorSpecialties(currentDoctor).filter((x) => x !== sp);
    if (cur.length === 0) return;
    try {
      currentDoctor = await MedecinStore.updateDoctorProfile(currentDoctor, { specialties: cur, specialty: cur[0] });
      updateHeader();
      renderProfilePanel();
      toast(`Spécialité « ${sp} » retirée et synchronisée.`, 'info');
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  window.MedecinApp = {
    switchTab,
    toggleStatus,
    openAvailabilityModal,
    applyTimedAvailability,
    addRegSpecialty,
    removeRegSpecialty,
    addProfileSpecialty,
    removeProfileSpecialty,
    acceptRequest,
    retryPayoutAction,
    closeActiveConsult,
    selectConsult,
    sendChatMessage,
    openRxForConsult,
    addRxMedRow,
    submitPrescription,
    saveSchedule,
    setApptStatus,
    saveProfileAndSignature,
    openPatientDmp,
    openLegalModal,
    exportFhirCabinetBundle,
    getCurrentDoctor: () => currentDoctor
  };
})(window);
