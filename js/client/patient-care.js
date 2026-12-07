/**
 * Pharma-Garde v22.0 — Hub Santé Intégral du Patient (Espace Client)
 * ──────────────────────────────────────────────────────────────────
 * • Chargement à la demande de `medecin/store.js` & `etablissement/store.js`
 * • Zéro `onclick` / `onchange` inline : 100 % délégation `data-*` (zéro XSS,
 *   zéro casse sur les apostrophes « Clinique l'Espérance », « Dr N'Dour »)
 * • Protection anti-débit sur profils démo + badge ONMC conditionné à la
 *   vérification réelle (`verification_status === 'verified' && !is_demo`)
 * • Avertissement urgence vitale (SAMU 119), texte de paiement exact et
 *   consentement données de santé explicite avant téléconsultation
 * • Modales RDV Médecin (date + heure) & RDV Examen (choix réel du service)
 * • Messagerie 48h : préservation du brouillon, envoi par Entrée, état d'envoi
 * • Marqueurs carte limités aux onglets Labos / Hôpitaux, pagination, 1 seul
 *   abonnement Realtime, et barre SOS toujours visible dans tous les onglets.
 *
 * Expose : window.PGPatientCare
 */
(function (window) {
  'use strict';

  const PAGE_SIZE = 12;
  let currentMode = 'pharmacies'; // pharmacies | doctors | labs | hospitals | dmp
  let activeConsultId = null;
  let activeExamOrderForBooking = null;
  let facilityMapLayer = null;
  let docFilterSpecialty = 'all';
  let docFilterRegion = 'all';
  let docFilterAvailOnly = false;
  let docLimit = PAGE_SIZE;
  let facLimit = PAGE_SIZE;
  let realtimeBound = false;
  let syncedDocsOnce = false;
  let syncedFacsOnce = false;
  const chatDrafts = Object.create(null);

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.App && typeof App.showToast === 'function') App.showToast(msg, type || 'info');
    else if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function getRadiusKm() {
    if (window.App && typeof App.getRadius === 'function') {
      const r = Number(App.getRadius());
      if (isFinite(r) && r > 0) return r;
    }
    const active = document.querySelector('.radius-pill.active');
    return active ? (parseInt(active.dataset.radius, 10) || 5) : 5;
  }

  function getUserPos() {
    if (window.Geolocation && typeof Geolocation.getPosition === 'function') {
      const p = Geolocation.getPosition();
      if (p && isFinite(p.lat) && isFinite(p.lng)) return p;
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem('pg_last_fix') || 'null');
      if (saved && isFinite(saved.lat) && isFinite(saved.lng)) return saved;
    } catch (e) {}
    return { lat: 4.0511, lng: 9.7085 };
  }

  function haversine(a, b) {
    if (window.Geolocation && typeof Geolocation.haversine === 'function') {
      return Geolocation.haversine(a.lat, a.lng, b.lat, b.lng);
    }
    const R = 6371, toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR, dLon = (b.lng - a.lng) * toR;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  // ── Chargement différé à la demande des stores Médecins & Établissements ──
  const storePromises = Object.create(null);
  function ensureStoreLoaded(kind) {
    if (kind === 'medecin' && window.MedecinStore) return Promise.resolve(window.MedecinStore);
    if (kind === 'facility' && window.FacilityStore) return Promise.resolve(window.FacilityStore);
    if (!storePromises[kind]) {
      const src = kind === 'medecin' ? 'js/medecin/store.js?v=33.0' : 'js/etablissement/store.js?v=33.0';
      storePromises[kind] = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = () => resolve(kind === 'medecin' ? window.MedecinStore : window.FacilityStore);
        s.onerror = () => { storePromises[kind] = null; resolve(null); };
        document.head.appendChild(s);
      });
    }
    return storePromises[kind];
  }

  // v27.0 : les marqueurs Pharmacies + Labos + Hôpitaux sont rendus directement en continu par App (icônes distinctes).
  // Cette fonction nettoie toute ancienne couche locale pour éviter tout doublon et déclenche un rafraîchissement si besoin.
  function updateFacilityMarkersOnMap() {
    if (facilityMapLayer) {
      try { facilityMapLayer.clearLayers(); } catch (e) {}
    }
    if (window.App && typeof App.refreshFacilityMarkers === 'function') {
      App.refreshFacilityMarkers();
    }
  }

  async function switchMode(mode, opts) {
    const o = opts || {};
    currentMode = mode || 'pharmacies';
    docLimit = PAGE_SIZE;
    facLimit = PAGE_SIZE;
    document.querySelectorAll('.patient-hub-tab').forEach((b) => {
      const isAct = b.dataset.hubMode === currentMode;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });

    // Synchronisation bidirectionnelle v32.0 avec les boutons carte (Pharmacies / Labos / Hôpitaux)
    if (!o.fromMapFilter && window.App && typeof App.setMapActorFilter === 'function') {
      if (currentMode === 'pharmacies') App.setMapActorFilter('pharmacy', { fromHubTab: true });
      else if (currentMode === 'labs') App.setMapActorFilter('lab', { fromHubTab: true });
      else if (currentMode === 'hospitals') App.setMapActorFilter('hospital', { fromHubTab: true });
    }

    const mainActions = document.getElementById('main-actions');
    const counts = document.getElementById('pharmacy-counts');
    const phList = document.getElementById('pharmacy-list');
    const careHost = document.getElementById('patient-care-panel');

    const isPharm = currentMode === 'pharmacies';
    // #patient-pro-strip (SOS Urgence + Rappels) reste TOUJOURS visible dans tous les onglets !
    if (mainActions) mainActions.style.display = isPharm ? '' : 'none';
    if (counts) counts.style.display = isPharm ? 'flex' : 'none';
    if (phList) phList.style.display = isPharm ? '' : 'none';
    if (careHost) careHost.style.display = isPharm ? 'none' : 'block';

    if (isPharm) {
      updateFacilityMarkersOnMap();
      return;
    }

    if (currentMode === 'doctors') {
      if (!window.MedecinStore && careHost) {
        careHost.innerHTML = '<div style="padding:24px;text-align:center;color:#94a3b8;font-size:13px;">⏳ Chargement de l\'annuaire médecins...</div>';
      }
      await ensureStoreLoaded('medecin');
      if (currentMode !== 'doctors') return;
      renderCarePanel();

      if (window.MedecinStore) {
        const tasks = [];
        if (!syncedDocsOnce && MedecinStore.syncDoctors) {
          syncedDocsOnce = true;
          tasks.push(MedecinStore.syncDoctors());
        }
        if (MedecinStore.syncConsultations) tasks.push(MedecinStore.syncConsultations());
        if (MedecinStore.syncPrescriptions) tasks.push(MedecinStore.syncPrescriptions());
        if (MedecinStore.syncPatientExamOrders) tasks.push(MedecinStore.syncPatientExamOrders());
        if (MedecinStore.syncPatientAppointments) tasks.push(MedecinStore.syncPatientAppointments());
        Promise.allSettled(tasks).then(() => {
          if (currentMode !== 'doctors') return;
          if (activeConsultId && MedecinStore.syncMessages) {
            MedecinStore.syncMessages(activeConsultId).then(() => {
              if (currentMode === 'doctors') refreshChatMessagesOnly(activeConsultId);
            });
          } else {
            renderCarePanel();
          }
        });

        // Abonnement unique (jamais dupliqué lors des allers-retours sur l'onglet)
        if (!realtimeBound && MedecinStore.subscribeRealtime) {
          realtimeBound = true;
          MedecinStore.subscribeRealtime({
            getActiveConsultId: () => activeConsultId,
            onUpdate: (evt) => {
              if (currentMode !== 'doctors') return;
              if (evt && evt.type === 'message' && evt.consultationId && evt.consultationId === activeConsultId) {
                // Mise à jour ciblée du fil de chat pour ne JAMAIS effacer le message en cours de frappe
                refreshChatMessagesOnly(activeConsultId);
              } else {
                renderCarePanel();
              }
            }
          });
        }
      }
      updateFacilityMarkersOnMap();
      return;
    }

    if (currentMode === 'labs' || currentMode === 'hospitals') {
      if (!window.FacilityStore && careHost) {
        careHost.innerHTML = '<div style="padding:24px;text-align:center;color:#94a3b8;font-size:13px;">⏳ Chargement des établissements...</div>';
      }
      await ensureStoreLoaded('facility');
      if (currentMode !== 'labs' && currentMode !== 'hospitals') return;
      const facTasks = [];
      if (!syncedFacsOnce && window.FacilityStore && FacilityStore.syncFacilities) {
        syncedFacsOnce = true;
        facTasks.push(FacilityStore.syncFacilities());
      }
      if (window.FacilityStore && FacilityStore.syncPatientBookings) {
        facTasks.push(FacilityStore.syncPatientBookings());
      }
      if (facTasks.length > 0) {
        Promise.allSettled(facTasks).then(() => {
          if (currentMode === 'labs' || currentMode === 'hospitals') {
            renderCarePanel();
            updateFacilityMarkersOnMap();
          }
        });
      }
      renderCarePanel();
      updateFacilityMarkersOnMap();
      return;
    }

    updateFacilityMarkersOnMap();
    renderCarePanel();
  }

  function renderCarePanel() {
    const host = document.getElementById('patient-care-panel');
    if (!host) return;
    bindCarePanelDelegation(host);

    // Sauvegarder un éventuel brouillon de chat avant reconstruction
    const existingInput = document.getElementById('pat-chat-input');
    if (existingInput && activeConsultId) {
      chatDrafts[activeConsultId] = existingInput.value;
    }

    if (currentMode === 'doctors') {
      renderDoctorsView(host);
    } else if (currentMode === 'labs') {
      renderFacilitiesView(host, ['laboratory', 'imaging'], '🔬 Laboratoires d\'Analyses & Imagerie');
    } else if (currentMode === 'hospitals') {
      renderFacilitiesView(host, ['hospital', 'clinic'], '🏥 Hôpitaux & Cliniques');
    } else if (currentMode === 'dmp' && window.PGPatientDmpUI) {
      PGPatientDmpUI.renderDmpView(host);
    }

    // Restaurer le brouillon de chat s'il existait
    const nextInput = document.getElementById('pat-chat-input');
    if (nextInput && activeConsultId && chatDrafts[activeConsultId]) {
      nextInput.value = chatDrafts[activeConsultId];
    }
  }

  function refreshChatMessagesOnly(consultId) {
    const chatBox = document.getElementById('pat-consult-chat');
    if (!chatBox || !window.MedecinStore) {
      renderCarePanel();
      return;
    }
    const msgs = MedecinStore.getMessages(consultId);
    chatBox.innerHTML = msgs.map((m) => `
      <div class="pg-chat-msg ${m.sender_role === 'patient' ? 'pg-chat-msg--patient' : 'pg-chat-msg--doctor'}">
        <div style="font-size:10px; opacity:0.75; font-weight:700;">${esc(m.sender_name)}</div>
        <div>${esc(m.body)}</div>
      </div>
    `).join('');
    chatBox.scrollTop = chatBox.scrollHeight;
  }

  function isDocDemo(d) {
    return window.MedecinStore && typeof MedecinStore.isDemoDoctor === 'function' ? MedecinStore.isDemoDoctor(d) : !!d.is_demo;
  }

  function isFacDemo(f) {
    return window.FacilityStore && typeof FacilityStore.isDemoFacility === 'function' ? FacilityStore.isDemoFacility(f) : !!f.is_demo;
  }

  function renderDoctorVerificationBadge(d, isDemo) {
    if (isDemo) {
      return '<span style="font-size:10px; color:#fbbf24; background:rgba(245,158,11,0.16); border:1px solid rgba(245,158,11,0.4); padding:1px 6px; border-radius:999px; font-weight:800;">🧪 Profil démo</span>';
    }
    if (d.verification_status === 'verified') {
      return '<span style="font-size:10.5px; color:#34d399; font-weight:800;">✓ ONMC vérifié</span>';
    }
    return '<span style="font-size:10px; color:#94a3b8; background:rgba(148,163,184,0.16); padding:1px 6px; border-radius:999px;">⏳ Vérification ONMC en cours</span>';
  }

  // ── VUE MÉDECINS ───────────────────────────────────────────────
  function renderDoctorsView(host) {
    if (!window.MedecinStore) return;
    const allDocs = MedecinStore.getDoctors();
    const realDocs = allDocs.filter((d) => !isDocDemo(d));
    const realAvailNow = realDocs.filter((d) => MedecinStore.getEffectiveAvailability(d).isAvailableNow).length;
    const specSummary = MedecinStore.getSpecialtyDirectorySummary(docFilterRegion);
    const docs = MedecinStore.filterDoctors({
      specialty: docFilterSpecialty,
      region: docFilterRegion,
      onlyAvailable: docFilterAvailOnly
    });
    const visibleDocs = docs.slice(0, docLimit);

    const mySid = MedecinStore.getPatientSessionId();
    const myConsults = MedecinStore.getConsultations().filter((c) => c.patient_session_id === mySid);
    const myRxs = MedecinStore.getPrescriptions().filter((r) => r.patient_session_id === mySid);
    const myExamOrders = (MedecinStore.getExamOrders ? MedecinStore.getExamOrders() : [])
      .filter((eo) => !eo.patient_session_id || eo.patient_session_id === mySid)
      .slice(0, 8);
    const myAppts = (MedecinStore.getAppointments ? MedecinStore.getAppointments() : [])
      .filter((a) => !a.patient_session_id || a.patient_session_id === mySid)
      .slice(0, 6);
    const apptStatusBadge = (st) => {
      const m = {
        confirmed: { label: '✅ Confirmé', color: '#34d399' },
        rescheduled: { label: '🔄 Reprogrammé', color: '#38bdf8' },
        cancelled: { label: '❌ Annulé', color: '#f87171' },
        completed: { label: '✔️ Terminé', color: '#94a3b8' },
        pending: { label: '⏳ En attente', color: '#fbbf24' }
      }[st] || { label: '⏳ En attente', color: '#fbbf24' };
      return `<span style="font-size:10.5px; font-weight:800; color:${m.color};">${m.label}</span>`;
    };
    const activeConsult = myConsults.find((c) => c.id === activeConsultId) || myConsults[0] || null;
    if (activeConsult) activeConsultId = activeConsult.id;

    const hasRealDocs = realDocs.length > 0;

    host.innerHTML = `
      <!-- Avertissement urgence médicale -->
      <div style="padding:9px 11px; border-radius:10px; background:rgba(239,68,68,0.12); border:1px solid rgba(239,68,68,0.42); margin-bottom:10px; font-size:11.5px; color:#fecaca; line-height:1.45;">
        🚨 <strong>Urgence vitale ?</strong> (douleur thoracique, détresse respiratoire, hémorragie, perte de connaissance) : n'utilisez pas la téléconsultation — appelez le <strong>SAMU (119)</strong> ou utilisez <strong>SOS Urgence</strong> ci-dessus.
      </div>

      <!-- En-tête Téléconsultation -->
      <div style="background:linear-gradient(135deg, rgba(14,165,233,0.18), rgba(16,185,129,0.14)); border:1px solid rgba(56,189,248,0.45); border-radius:14px; padding:13px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:5px;">
          <div style="font-weight:900; font-size:14.5px; color:#38bdf8;">🩺 Téléconsultation Médicale · Cameroun</div>
          <span style="padding:2px 9px; border-radius:999px; background:${realAvailNow > 0 ? 'rgba(16,185,129,0.22)' : 'rgba(245,158,11,0.18)'}; border:1px solid ${realAvailNow > 0 ? '#10b981' : '#f59e0b'}; color:${realAvailNow > 0 ? '#34d399' : '#fbbf24'}; font-size:10.5px; font-weight:800;">
            ${realAvailNow > 0 ? `🟢 ${realAvailNow} médecin(s) inscrit(s) dispo` : 'ℹ️ 0 médecin inscrit en ligne'}
          </span>
        </div>
        <div style="font-size:11.5px; color:#cbd5e1; line-height:1.45; margin-bottom:10px;">
          <strong style="color:#fbbf24;">2 600 FCFA</strong> encaissés par Pharma-Garde via NotchPay (<strong>2 500 F</strong> reversés au médecin après prise en charge + <strong>100 F</strong> frais de service · <strong>Session 48h</strong>).
        </div>
        ${!hasRealDocs ? `
          <div style="padding:8px 10px; border-radius:10px; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.35); font-size:11.5px; color:#bae6fd; margin-bottom:8px;">
            🩺 <strong>Annuaire ONMC en cours de peuplement :</strong> aucun médecin vérifié n'est encore inscrit dans ce secteur. Les praticiens s'enregistrent directement depuis l'<strong>Espace Médecins</strong>.
          </div>
        ` : `
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
            <button type="button" class="btn btn--primary btn--sm btn--stacked" data-care-action="open-tc" data-doc-id="" data-spec="any" style="background:linear-gradient(135deg,#0ea5e9,#10b981)!important; color:#fff!important; border:none!important; font-weight:900; padding:10px 8px;">
              <span>🎲 Mode Aléatoire Rapide</span>
              <small style="font-weight:600; opacity:0.92;">1er Médecin Dispo (2 600 F)</small>
            </button>
            <button type="button" class="btn btn--secondary btn--sm btn--stacked" data-care-action="open-tc" data-doc-id="" data-spec="${esc(docFilterSpecialty === 'all' ? 'Médecine Générale' : docFilterSpecialty)}" style="border-color:rgba(251,191,36,0.5)!important; color:#fbbf24!important; font-weight:800; padding:10px 8px;">
              <span>🎯 Choisir ma Spécialité</span>
              <small style="font-weight:600; color:#cbd5e1;">Spécialiste (2 600 F)</small>
            </button>
          </div>
        `}
      </div>

      ${myRxs.length > 0 ? `
        <div style="margin-bottom:12px;">
          <div style="font-size:11.5px; font-weight:800; color:#fbbf24; text-transform:uppercase; margin-bottom:6px;">📝 Mes Ordonnances Numériques (${myRxs.length})</div>
          ${myRxs.map((rx) => `
            <div style="padding:11px; border-radius:12px; background:rgba(16,185,129,0.1); border:1px solid rgba(52,211,153,0.42); margin-bottom:8px;">
              <div style="display:flex; justify-content:space-between; font-size:11.5px; margin-bottom:4px;">
                <strong style="color:#fbbf24; font-family:monospace;">${esc(rx.rx_code)}</strong>
                <span style="color:#94a3b8;">${esc(rx.doctor_name)} ${rx.doctor_onmc ? `(${esc(rx.doctor_onmc)})` : ''}</span>
              </div>
              <div style="font-size:12px; color:#fff; font-weight:700; margin-bottom:8px;">💊 ${(rx.medications || []).map((m) => esc(m.name)).join(' · ')}</div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn--primary btn--sm" data-care-action="search-rx" data-rx-id="${esc(rx.id)}" style="flex:1; font-weight:800;">💊 Rechercher en Pharmacie (1 Clic)</button>
                <button type="button" class="btn btn--secondary btn--sm" data-care-action="download-rx" data-rx-id="${esc(rx.id)}">📄 Télécharger PDF</button>
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      ${myExamOrders.length > 0 ? `
        <div style="margin-bottom:12px;">
          <div style="font-size:11.5px; font-weight:800; color:#c4b5fd; text-transform:uppercase; margin-bottom:6px;">🔬 Mes Bons d'Examens Prescrits (${myExamOrders.length})</div>
          ${myExamOrders.map((eo) => {
            const stMap = {
              prescribed: { label: '📝 À réserver', color: '#fbbf24' },
              booked: { label: '📅 RDV pris', color: '#38bdf8' },
              completed: { label: eo.has_critical_flag ? '🚨 Résultat prêt (Alerte)' : '✅ Résultat reçu', color: eo.has_critical_flag ? '#f87171' : '#34d399' },
              cancelled: { label: '❌ Annulé', color: '#94a3b8' }
            }[eo.status] || { label: '📝 Prescrit', color: '#fbbf24' };
            const examList = (eo.exams || []).map((x) => typeof x === 'string' ? x : (x && x.name ? x.name : '')).filter(Boolean);
            return `
              <div style="padding:11px; border-radius:12px; background:rgba(139,92,246,0.1); border:1px solid ${eo.has_critical_flag ? 'rgba(239,68,68,0.55)' : 'rgba(167,139,250,0.42)'}; margin-bottom:8px;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; font-size:11.5px; margin-bottom:4px; flex-wrap:wrap;">
                  <strong style="color:#c4b5fd; font-family:monospace;">${esc(eo.order_code || 'EXM')}</strong>
                  <span style="font-size:10.5px; font-weight:800; color:${stMap.color};">${stMap.label}</span>
                </div>
                <div style="font-size:11.5px; color:#94a3b8; margin-bottom:4px;">Prescrit par <strong style="color:#fff;">${esc(eo.doctor_name || 'Médecin')}</strong>${eo.facility_name ? ' · ' + esc(eo.facility_name) : ''}</div>
                <div style="font-size:12px; color:#fff; font-weight:700; margin-bottom:6px;">🧪 ${esc(examList.join(' · ') || 'Bilan biologique / imagerie')}</div>
                ${eo.clinical_notes ? `<div style="font-size:11px; color:#cbd5e1; margin-bottom:6px;">📝 ${esc(eo.clinical_notes)}</div>` : ''}
                ${eo.result_summary ? `<div style="font-size:11.5px; color:${eo.has_critical_flag ? '#fecaca' : '#a7f3d0'}; background:rgba(0,0,0,0.22); border-radius:8px; padding:6px 8px; margin-bottom:6px;">📋 ${esc(eo.result_summary)}</div>` : ''}
                ${eo.status === 'prescribed' ? `
                  <button type="button" class="btn btn--primary btn--sm btn--block" data-care-action="book-exam-order" data-eo-id="${esc(eo.id)}" style="background:linear-gradient(135deg,#8b5cf6,#6366f1); font-weight:800;">
                    🔬 Choisir un Labo / Hôpital pour cet Examen (1 Clic)
                  </button>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}

      ${activeConsult ? `
        <div style="margin-bottom:12px; padding:11px; border-radius:14px; background:rgba(15,23,42,0.8); border:1px solid rgba(45,212,191,0.4);">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
            <strong style="color:#2dd4bf; font-size:13px;">💬 Ma Session 48h — ${esc(activeConsult.doctor_name)}</strong>
            <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn--secondary btn--sm" data-care-action="start-webrtc" data-id="${esc(activeConsult.id)}" data-peer="${esc(activeConsult.doctor_name || 'Médecin')}" data-video="1" style="padding:3px 8px; font-size:11px; border-color:rgba(56,189,248,0.5); color:#38bdf8;">📹 Vidéo</button>
              <button type="button" class="btn btn--secondary btn--sm" data-care-action="start-webrtc" data-id="${esc(activeConsult.id)}" data-peer="${esc(activeConsult.doctor_name || 'Médecin')}" data-video="0" style="padding:3px 8px; font-size:11px; border-color:rgba(45,212,191,0.5); color:#2dd4bf;">🎙️ Audio</button>
              <span style="font-size:11px; font-weight:800; color:#fbbf24;">⏱️ ${esc(MedecinStore.remaining48hLabel(activeConsult.session_expires_at))}</span>
            </div>
          </div>
          <div class="pg-consult-chat" id="pat-consult-chat" style="max-height:175px; margin-bottom:8px; overflow-y:auto;">
            ${MedecinStore.getMessages(activeConsult.id).map((m) => `
              <div class="pg-chat-msg ${m.sender_role === 'patient' ? 'pg-chat-msg--patient' : 'pg-chat-msg--doctor'}">
                <div style="font-size:10px; opacity:0.75; font-weight:700;">${esc(m.sender_name)}</div>
                <div>${esc(m.body)}</div>
              </div>
            `).join('')}
          </div>
          <form data-care-form="chat" data-consult-id="${esc(activeConsult.id)}" style="display:flex; gap:6px;">
            <input type="text" id="pat-chat-input" class="form-input" maxlength="2000" placeholder="Écrire à votre médecin (Entrée pour envoyer)..." style="flex:1; min-height:38px;">
            <button type="submit" id="pat-chat-send-btn" class="btn btn--primary btn--sm">Envoyer</button>
          </form>
        </div>
      ` : ''}

      ${myAppts.length > 0 ? `
        <div style="margin-bottom:12px;">
          <div style="font-size:11.5px; font-weight:800; color:#38bdf8; text-transform:uppercase; margin-bottom:6px;">📅 Mes Rendez-vous Médicaux (${myAppts.length})</div>
          ${myAppts.map((a) => `
            <div style="padding:10px 11px; border-radius:11px; background:rgba(56,189,248,0.08); border:1px solid rgba(56,189,248,0.3); margin-bottom:6px; font-size:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <strong style="color:#fff;">🩺 ${esc(a.doctor_name || 'Médecin')}</strong>
                ${apptStatusBadge(a.status)}
              </div>
              <div style="font-size:11px; color:#94a3b8; margin-top:3px;">
                📆 ${esc(a.scheduled_at ? new Date(a.scheduled_at).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'À préciser')} · ${a.mode === 'cabinet' ? '🏥 Au cabinet' : '💻 Téléconsultation'}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <!-- Filtres Rapides (zéro onchange inline) -->
      <div style="background:rgba(15,23,42,0.75); border:1px solid rgba(45,212,191,0.28); border-radius:12px; padding:10px; margin-bottom:12px;">
        <div style="font-size:11.5px; font-weight:800; color:#2dd4bf; margin-bottom:7px;">🔍 Filtrer les Médecins &amp; Spécialistes</div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:7px; margin-bottom:7px;">
          <select id="pat-doc-spec-filter" data-care-filter="specialty" class="form-input form-select" style="min-height:40px; font-size:12px;">
            <option value="all" ${docFilterSpecialty === 'all' ? 'selected' : ''}>🩺 Toutes Spécialités (${allDocs.length})</option>
            ${specSummary.map((s) => `<option value="${esc(s.specialty)}" ${docFilterSpecialty === s.specialty ? 'selected' : ''}>${esc(s.specialty)} (${s.total} · ${s.available} dispo)</option>`).join('')}
          </select>
          <select id="pat-doc-region-filter" data-care-filter="region" class="form-input form-select" style="min-height:40px; font-size:12px;">
            <option value="all" ${docFilterRegion === 'all' ? 'selected' : ''}>🇨🇲 Tout le Cameroun (10 Régions)</option>
            <option value="capitals" ${docFilterRegion === 'capitals' ? 'selected' : ''}>⭐ Chefs-lieux de Régions</option>
            ${MedecinStore.CAMEROON_REGIONS.map((r) => `<option value="${esc(r.region)}" ${docFilterRegion === r.region ? 'selected' : ''}>${esc(r.region)} — ${esc(r.capital)} ⭐</option>`).join('')}
          </select>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
          <label style="display:flex; align-items:center; gap:6px; font-size:11.5px; color:#cbd5e1; cursor:pointer;">
            <input type="checkbox" data-care-filter="avail" ${docFilterAvailOnly ? 'checked' : ''}>
            <span>🟢 Disponibles maintenant uniquement</span>
          </label>
          <span style="font-size:11px; color:#94a3b8; font-weight:700;">${docs.length} praticien(s)</span>
        </div>
      </div>

      <!-- Liste paginée des Médecins -->
      <div style="display:flex; flex-direction:column; gap:10px;">
        ${visibleDocs.length === 0 ? `
          <div class="pharma-card" style="text-align:center; padding:20px; color:#94a3b8; font-size:12.5px;">
            Aucun médecin dans ce filtre exact. Essayez « 🇨🇲 Tout le Cameroun ».
          </div>
        ` : visibleDocs.map((d) => {
          const eff = MedecinStore.getEffectiveAvailability(d);
          const specs = MedecinStore.getDoctorSpecialties(d);
          const isDemo = isDocDemo(d);
          return `
            <div class="pharma-card">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:6px;">
                <div>
                  <div style="font-weight:800; font-size:15px; color:#fff; display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                    <span>${esc(d.title)} ${esc(d.full_name)}</span>
                    ${renderDoctorVerificationBadge(d, isDemo)}
                    ${d.is_regional_capital ? '<span style="font-size:10px; color:#fbbf24; background:rgba(251,191,36,0.14); padding:1px 6px; border-radius:999px;">⭐ Chef-lieu</span>' : ''}
                  </div>
                  <div style="display:flex; flex-wrap:wrap; gap:4px; margin:5px 0;">
                    ${specs.map((sp) => `<span style="padding:2px 7px; border-radius:999px; background:rgba(56,189,248,0.15); border:1px solid rgba(56,189,248,0.38); color:#7dd3fc; font-size:10.5px; font-weight:700;">${esc(sp)}</span>`).join('')}
                  </div>
                  <div style="font-size:11.5px; color:#94a3b8;">🏥 ${esc(d.clinic_name || d.city)} · 📍 ${esc(d.city)} (${esc(d.region || 'Cameroun')})</div>
                  ${d.availability_note ? `<div style="font-size:11px; color:#cbd5e1; margin-top:3px;">💬 ${esc(d.availability_note)}</div>` : ''}
                </div>
                <span style="padding:3px 8px; border-radius:999px; font-size:10.5px; font-weight:800; background:${eff.bg}; color:${eff.badgeColor}; white-space:nowrap;">
                  ${esc(eff.shortLabel)}
                </span>
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${isDemo
                  ? '<button type="button" class="pharma-btn" disabled style="opacity:0.65; cursor:not-allowed; background:rgba(148,163,184,0.12); color:#94a3b8; border:1px solid rgba(148,163,184,0.3);">🧪 Fiche démo (non facturable)</button>'
                  : `<button type="button" class="pharma-btn btn-call" data-care-action="open-tc" data-doc-id="${esc(d.id)}" data-spec="${esc(specs[0])}">⚡ Consulter (2 600 F)</button>
                     <button type="button" class="pharma-btn btn-route" data-care-action="book-doc" data-doc-id="${esc(d.id)}" data-doc-name="${esc(d.title + ' ' + d.full_name)}">📅 Prendre RDV</button>`}
              </div>
            </div>
          `;
        }).join('')}
        ${docs.length > docLimit ? `
          <button type="button" class="btn btn--secondary btn--sm btn--block" data-care-action="more-docs">
            Afficher plus (${docs.length - docLimit} restant(s))
          </button>
        ` : ''}
      </div>
    `;
  }

  function setDocFilter(type, value) {
    if (type === 'specialty') docFilterSpecialty = value || 'all';
    else if (type === 'region') docFilterRegion = value || 'all';
    else if (type === 'avail') docFilterAvailOnly = !!value;
    docLimit = PAGE_SIZE;
    renderCarePanel();
  }

  // ── VUE LABORATOIRES / HÔPITAUX / CLINIQUES (Hybride Supabase + OpenStreetMap Cameroun) ──
  function mergeHybridFacilities(storeList, hybridList) {
    const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
    const out = [];
    const seen = [];
    const pushUnique = (f) => {
      if (!f || !isFinite(Number(f.lat)) || !isFinite(Number(f.lng))) return;
      const k = norm(f.name);
      const dup = seen.some((x) => x.k === k && Math.abs(x.lat - Number(f.lat)) < 0.002 && Math.abs(x.lng - Number(f.lng)) < 0.002);
      if (dup) return;
      seen.push({ k, lat: Number(f.lat), lng: Number(f.lng) });
      out.push(f);
    };
    (storeList || []).forEach(pushUnique);
    (hybridList || []).forEach(pushUnique);
    const hasRealOrOsm = out.some((f) => !isFacDemo(f));
    return hasRealOrOsm ? out.filter((f) => !isFacDemo(f)) : out;
  }

  function renderFacilitiesView(host, types, title) {
    const pos = getUserPos();
    const radius = getRadiusKm();
    const wantLabs = types.includes('laboratory') || types.includes('imaging');
    const storeRaw = (window.FacilityStore && typeof FacilityStore.getFacilities === 'function')
      ? FacilityStore.getFacilities().filter((f) => types.includes(f.facility_type))
      : [];
    const actors = (window.App && typeof App.getLoadedHealthActors === 'function') ? App.getLoadedHealthActors() : null;
    const hybridRaw = actors ? (wantLabs ? (actors.allLabs || actors.labs || []) : (actors.allHospitals || actors.hospitals || [])) : [];

    const all = mergeHybridFacilities(storeRaw, hybridRaw)
      .map((f) => Object.assign({}, f, { distance: parseFloat(haversine(pos, f).toFixed(1)) }))
      .sort((a, b) => {
        if (Boolean(a.isRegistered) !== Boolean(b.isRegistered)) return a.isRegistered ? -1 : 1;
        return a.distance - b.distance;
      });

    const inRadius = all.filter((f) => f.distance <= radius);
    const expandedFallback = inRadius.length === 0 && all.length > 0;
    const pool = inRadius.length > 0 ? inRadius : all.slice(0, 12);
    const displayed = pool.slice(0, facLimit);
    const myBookings = (window.FacilityStore && FacilityStore.getBookings ? FacilityStore.getBookings() : []).slice(0, 5);
    const bStatusBadge = (st) => {
      const m = {
        confirmed: { label: '✅ Confirmé', color: '#34d399' },
        completed: { label: '✔️ Réalisé', color: '#94a3b8' },
        cancelled: { label: '❌ Annulé', color: '#f87171' },
        pending: { label: '⏳ En attente', color: '#fbbf24' }
      }[st] || { label: '⏳ En attente', color: '#fbbf24' };
      return `<span style="font-size:10.5px; font-weight:800; color:${m.color};">${m.label}</span>`;
    };

    host.innerHTML = `
      ${activeExamOrderForBooking ? `
        <div style="margin-bottom:12px; padding:11px 12px; border-radius:12px; background:rgba(139,92,246,0.16); border:1px solid rgba(167,139,250,0.55); font-size:12px; color:#ede9fe;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px;">
            <strong style="color:#c4b5fd;">🔬 Bon d'examen sélectionné : ${esc(activeExamOrderForBooking.order_code || 'EXM')}</strong>
            <button type="button" class="btn btn--sm btn--ghost" data-care-action="clear-exam-order" style="font-size:11px; padding:2px 8px;">✕ Annuler</button>
          </div>
          <div style="color:#cbd5e1; font-size:11.5px;">Prescrit par <strong>${esc(activeExamOrderForBooking.doctor_name || 'Médecin')}</strong> · Examens : <strong>${esc((activeExamOrderForBooking.exams || []).map((x) => typeof x === 'string' ? x : (x && x.name ? x.name : '')).filter(Boolean).join(', '))}</strong></div>
          <div style="color:#a7f3d0; font-size:11px; margin-top:4px;">Cliquez sur <strong>« 📅 RDV Examen »</strong> sur le laboratoire ou l'hôpital de votre choix ci-dessous — les résultats seront transmis automatiquement à votre médecin et à votre Carnet DMP.</div>
        </div>
      ` : ''}
      ${myBookings.length > 0 ? `
        <div style="margin-bottom:12px;">
          <div style="font-size:11.5px; font-weight:800; color:#c4b5fd; text-transform:uppercase; margin-bottom:6px;">🧪 Mes Réservations d'Examens (${myBookings.length})</div>
          ${myBookings.map((b) => `
            <div style="padding:9px 11px; border-radius:11px; background:rgba(139,92,246,0.1); border:1px solid rgba(167,139,250,0.35); margin-bottom:6px; font-size:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                <strong style="color:#fff;">🔬 ${esc(b.service_name || 'Examen')}</strong>
                ${bStatusBadge(b.status)}
              </div>
              <div style="font-size:11px; color:#cbd5e1; margin-top:2px;">
                ${esc(b.facility_name || 'Établissement')} · 📆 ${esc(b.preferred_date ? new Date(b.preferred_date).toLocaleDateString('fr-FR') : '—')}${b.home_sampling ? ' · 🏠 À domicile' : ''}${Number(b.service_price) > 0 ? ' · ' + Number(b.service_price).toLocaleString('fr-FR') + ' F' : ''}
              </div>
            </div>
          `).join('')}
        </div>
      ` : ''}
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
        <div style="font-weight:800; font-size:13.5px; color:#c4b5fd;">${title} (${pool.length})</div>
        <span style="font-size:11px; color:#94a3b8;">${!expandedFallback ? `Dans un rayon de ${radius} km` : `Hors rayon (${radius} km)`}</span>
      </div>
      ${expandedFallback ? `
        <div style="padding:9px 11px; border-radius:10px; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.4); color:#fde68a; font-size:11.5px; margin-bottom:10px; display:flex; flex-direction:column; gap:7px;">
          <div>⚠️ Aucun établissement trouvé dans un rayon de ${radius} km. Affichage des ${pool.length} plus proches au Cameroun — cliquez <strong>« 📍 Localiser »</strong> ou élargissez le rayon.</div>
          ${radius < 50 ? `<button type="button" class="btn btn--sm btn--secondary" data-care-action="expand-radius" data-radius="${radius < 10 ? 10 : (radius < 20 ? 20 : 50)}" style="align-self:flex-start; font-size:11.5px; min-height:32px; padding:4px 10px;">🔭 Élargir le rayon à ${radius < 10 ? 10 : (radius < 20 ? 20 : 50)} km</button>` : ''}
        </div>
      ` : ''}
      ${displayed.length === 0 ? `
        <div class="pharma-card" style="text-align:center; padding:20px; color:#94a3b8; font-size:12.5px;">
          Aucune structure détectée dans cette zone pour le moment. Essayez d'élargir le rayon ou d'activer <strong>⚡ Auto</strong>.
        </div>
      ` : ''}
      <div style="display:flex; flex-direction:column; gap:12px;">
        ${displayed.map((f) => {
          const cleanPh = String(f.phone || '').replace(/\D/g, '').replace(/^237/, '');
          const promos = f.promotions || [];
          const svcs = f.services || [];
          const isDemo = isFacDemo(f);
          const isDirectory = f.source === 'directory';
          const isOsm = f.source === 'osm' || (!f.isRegistered && String(f.id || '').startsWith('osm_'));
          const isExternalRef = isDirectory || isOsm || !f.isRegistered;
          const actorKind = wantLabs ? 'lab' : 'hospital';
          return `
            <div class="pharma-card" style="border-color:${f.emergency_24_7 ? 'rgba(244,63,94,0.45)' : 'rgba(167,139,250,0.35)'};">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:8px;">
                <div>
                  <div style="font-weight:800; font-size:15px; color:#fff; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <span>${esc(f.name)}</span>
                    ${isDemo ? '<span style="font-size:10px; color:#fbbf24; background:rgba(245,158,11,0.16); border:1px solid rgba(245,158,11,0.4); padding:1px 6px; border-radius:999px;">🧪 Fiche démo</span>' : ''}
                    ${!isDemo && f.isRegistered ? '<span style="font-size:10px; color:#34d399; background:rgba(16,185,129,0.16); border:1px solid rgba(52,211,153,0.4); padding:1px 6px; border-radius:999px;">✓ Partenaire vérifié</span>' : ''}
                    ${!isDemo && isDirectory ? '<span style="font-size:10px; color:#38bdf8; background:rgba(56,189,248,0.14); border:1px solid rgba(56,189,248,0.35); padding:1px 6px; border-radius:999px;">🗺️ Annuaire Cameroun</span>' : ''}
                    ${!isDemo && !isDirectory && isOsm ? '<span style="font-size:10px; color:#94a3b8; background:rgba(148,163,184,0.14); border:1px solid rgba(148,163,184,0.32); padding:1px 6px; border-radius:999px;">🗺️ OpenStreetMap</span>' : ''}
                  </div>
                  <div style="font-size:12px; color:#94a3b8; margin-top:2px;">📍 ${esc(f.address || f.city || 'Cameroun')} · 🕒 ${esc(f.opening_hours || 'Horaires non renseignés')}</div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                    ${f.emergency_24_7 ? '<span style="padding:2px 8px;border-radius:999px;background:rgba(244,63,94,0.18);color:#fb7185;font-size:10.5px;font-weight:800;">🚨 Urgences 24/7</span>' : ''}
                    ${f.home_sampling ? '<span style="padding:2px 8px;border-radius:999px;background:rgba(45,212,191,0.16);color:#2dd4bf;font-size:10.5px;font-weight:800;">🏠 Prélèvement domicile</span>' : ''}
                    ${f.online_results ? '<span style="padding:2px 8px;border-radius:999px;background:rgba(56,189,248,0.16);color:#38bdf8;font-size:10.5px;font-weight:800;">📱 Résultats en ligne</span>' : ''}
                  </div>
                </div>
                <div style="text-align:right; flex-shrink:0;">
                  <div style="font-weight:800; font-size:16px; color:${f.distance > 30 ? '#fbbf24' : '#34d399'};">${f.distance}</div>
                  <div style="font-size:11px; color:#64748b;">km</div>
                </div>
              </div>

              ${promos.length > 0 ? promos.map((pr) => `
                <div style="padding:8px 10px; border-radius:10px; background:rgba(251,191,36,0.12); border:1px solid rgba(251,191,36,0.4); margin-bottom:8px; font-size:12px;">
                  <strong style="color:#fbbf24;">🎁 ${esc(pr.badge || 'PROMO')} · ${esc(pr.title)}</strong> — <span style="color:#34d399; font-weight:800;">${Number(pr.price || 0).toLocaleString('fr-FR')} F</span>
                  <div style="color:#cbd5e1; font-size:11px; margin-top:2px;">${esc(pr.desc)}</div>
                </div>
              `).join('') : ''}

              ${svcs.length > 0 ? `
                <div style="background:rgba(0,0,0,0.22); border-radius:10px; padding:8px 10px; margin-bottom:10px; font-size:12px;">
                  ${svcs.slice(0, 4).map((s) => `
                    <div style="display:flex; justify-content:space-between; padding:3px 0; border-bottom:1px dashed rgba(255,255,255,0.06);">
                      <span style="color:#e2e8f0;">• ${esc(s.name)} <em style="color:#94a3b8;">(${esc(s.delay || '')})</em></span>
                      <strong style="color:#fbbf24;">${Number(s.price || 0).toLocaleString('fr-FR')} F</strong>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="pharma-btn" data-care-action="focus-fac" data-lat="${esc(f.lat)}" data-lng="${esc(f.lng)}" data-name="${esc(f.name)}" data-actor="${actorKind}" style="background:${wantLabs ? 'rgba(139,92,246,0.18)' : 'rgba(239,68,68,0.16)'}; border:1px solid ${wantLabs ? 'rgba(167,139,250,0.5)' : 'rgba(248,113,113,0.5)'}; color:${wantLabs ? '#ddd6fe' : '#fecaca'};">📍 Localiser</button>
                ${cleanPh ? `<button type="button" class="pharma-btn btn-call" data-care-action="call" data-phone="${esc(cleanPh)}">📞 Appeler</button>` : ''}
                ${cleanPh ? `<button type="button" class="pharma-btn btn-whatsapp" data-care-action="whatsapp" data-phone="${esc(cleanPh)}">💬 WhatsApp</button>` : ''}
                <button type="button" class="pharma-btn btn-route" data-care-action="route-fac" data-lat="${esc(f.lat)}" data-lng="${esc(f.lng)}" data-name="${esc(f.name)}">🧭 Y aller</button>
                ${isDemo
                  ? '<button type="button" class="pharma-btn" disabled style="opacity:0.65; cursor:not-allowed; background:rgba(148,163,184,0.12); color:#94a3b8; border:1px solid rgba(148,163,184,0.3);">🧪 Démo</button>'
                  : (!isExternalRef ? `<button type="button" class="pharma-btn" data-care-action="book-fac" data-fac-id="${esc(f.id)}" style="background:rgba(167,139,250,0.16); border:1px solid rgba(167,139,250,0.45); color:#c4b5fd;">📅 RDV Examen</button>` : '')}
              </div>
            </div>
          `;
        }).join('')}
        ${pool.length > facLimit ? `
          <button type="button" class="btn btn--secondary btn--sm btn--block" data-care-action="more-facs">
            Afficher plus (${pool.length - facLimit} restant(s))
          </button>
        ` : ''}
      </div>
    `;
  }

  // ── Délégation d'événements sur #patient-care-panel (zéro onclick/onchange inline) ──
  function bindCarePanelDelegation(host) {
    if (!host || host._pgCareDelegated) return;
    host._pgCareDelegated = true;

    host.addEventListener('click', (e) => {
      const el = e.target.closest('[data-care-action]');
      if (!el || !host.contains(el)) return;
      const act = el.getAttribute('data-care-action');
      if (act === 'open-tc') {
        openTeleconsultModal(el.getAttribute('data-doc-id') || '', el.getAttribute('data-spec') || 'any');
      } else if (act === 'search-rx') {
        searchRxInPharmacies(el.getAttribute('data-rx-id'));
      } else if (act === 'download-rx') {
        if (window.MedecinStore) MedecinStore.downloadPrescriptionPDF(el.getAttribute('data-rx-id'));
      } else if (act === 'book-exam-order') {
        const eoId = el.getAttribute('data-eo-id');
        const eo = (window.MedecinStore && MedecinStore.getExamOrders ? MedecinStore.getExamOrders() : []).find((x) => x.id === eoId);
        if (eo) {
          activeExamOrderForBooking = eo;
          notify(`🔬 Bon ${eo.order_code} sélectionné ! Choisissez maintenant un laboratoire ou hôpital.`, 'info');
          switchMode('labs');
        }
      } else if (act === 'clear-exam-order') {
        activeExamOrderForBooking = null;
        renderCarePanel();
      } else if (act === 'start-webrtc') {
        if (window.PGTeleconsultRTC && typeof window.PGTeleconsultRTC.openRoom === 'function') {
          window.PGTeleconsultRTC.openRoom({
            consultId: el.getAttribute('data-id') || '',
            role: 'patient',
            peerName: el.getAttribute('data-peer') || 'Médecin ONMC',
            video: el.getAttribute('data-video') !== '0'
          });
        } else {
          notify('Module Audio/Vidéo indisponible.', 'error');
        }
      } else if (act === 'book-doc') {
        openBookApptModal(el.getAttribute('data-doc-id'), el.getAttribute('data-doc-name'));
      } else if (act === 'book-fac') {
        openFacilityBookModal(el.getAttribute('data-fac-id'));
      } else if (act === 'call') {
        if (window.App) App.callPharmacy(el.getAttribute('data-phone'));
      } else if (act === 'whatsapp') {
        if (window.App) App.openWhatsApp(el.getAttribute('data-phone'));
      } else if (act === 'route-fac') {
        if (window.App) App.getRoute(Number(el.getAttribute('data-lat')), Number(el.getAttribute('data-lng')), el.getAttribute('data-name'));
      } else if (act === 'focus-fac') {
        if (window.App && typeof App.focusActorOnMap === 'function') {
          App.focusActorOnMap(
            Number(el.getAttribute('data-lat')),
            Number(el.getAttribute('data-lng')),
            el.getAttribute('data-name'),
            el.getAttribute('data-actor') || 'hospital'
          );
        }
      } else if (act === 'expand-radius') {
        if (window.App && typeof App.setRadiusManual === 'function') {
          App.setRadiusManual(parseInt(el.getAttribute('data-radius'), 10) || 20);
        }
      } else if (act === 'more-docs') {
        docLimit += PAGE_SIZE;
        renderCarePanel();
      } else if (act === 'more-facs') {
        facLimit += PAGE_SIZE;
        renderCarePanel();
      }
    });

    host.addEventListener('change', (e) => {
      const flt = e.target.closest('[data-care-filter]');
      if (!flt || !host.contains(flt)) return;
      const type = flt.getAttribute('data-care-filter');
      setDocFilter(type, flt.type === 'checkbox' ? flt.checked : flt.value);
    });

    host.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'pat-chat-input' && activeConsultId) {
        chatDrafts[activeConsultId] = e.target.value;
      }
    });

    host.addEventListener('submit', (e) => {
      const form = e.target.closest('form[data-care-form="chat"]');
      if (!form || !host.contains(form)) return;
      e.preventDefault();
      sendPatientMessage(form.getAttribute('data-consult-id'));
    });
  }

  // ── MODALE REQUÊTE TÉLÉCONSULTATION 2 600 FCFA (urgence + consentement + wording exact) ──
  async function openTeleconsultModal(preferredDocId, specialty) {
    await ensureStoreLoaded('medecin');
    if (window.MedecinStore) {
      const isAdmin = window.PGAdmin && PGAdmin.isAdmin();
      const targetDoc = preferredDocId ? MedecinStore.getDoctors().find((d) => d.id === preferredDocId) : null;
      const realDocs = MedecinStore.getDoctors().filter((d) => !isDocDemo(d));
      if (!isAdmin && ((targetDoc && isDocDemo(targetDoc)) || realDocs.length === 0)) {
        notify('🧪 Aucun médecin inscrit réel n\'est encore disponible (fiches démo non facturables).', 'info');
        return;
      }
    }

    let modal = document.getElementById('patient-teleconsult-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'patient-teleconsult-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'tc-modal-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:480px;">
          <div class="modal-header">
            <h3 id="tc-modal-title" style="margin:0; font-size:16.5px; font-weight:900; color:#38bdf8;">🩺 Nouvelle Téléconsultation Médecin (48h)</h3>
            <button type="button" class="btn btn--icon" data-tc-close="1" aria-label="Fermer">✕</button>
          </div>
          <form id="tc-form" class="modal-body" style="padding:16px 20px;">
            <input type="hidden" id="tc-pref-doc">
            <div style="padding:9px 11px; border-radius:10px; background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.45); margin-bottom:10px; font-size:11.5px; color:#fecaca; line-height:1.45;">
              🚨 <strong>En cas d'urgence vitale</strong> (détresse respiratoire, douleur thoracique, hémorragie, perte de connaissance), appelez immédiatement le <strong>SAMU (119)</strong> ou rendez-vous aux urgences.
            </div>
            <div style="padding:10px 12px; border-radius:12px; background:rgba(16,185,129,0.1); border:1px solid rgba(52,211,153,0.35); margin-bottom:12px; font-size:12px; color:#cbd5e1;">
              💰 <strong style="color:#fbbf24;">Total : 2 600 FCFA</strong> encaissés par Pharma-Garde via NotchPay (<strong>2 500 FCFA</strong> reversés au médecin après prise en charge + <strong>100 FCFA</strong> de frais de service · <strong>Session 48h</strong>).
            </div>
            <div class="pa-grid-2" style="margin-bottom:10px;">
              <div class="form-group"><label class="form-label" for="tc-name">Votre nom / prénom *</label><input type="text" id="tc-name" class="form-input" autocomplete="name" maxlength="100" placeholder="Ex : Marie Ngo" required></div>
              <div class="form-group"><label class="form-label" for="tc-age">Âge</label><input type="number" id="tc-age" class="form-input" min="0" max="125" placeholder="Ex : 32"></div>
            </div>
            <div class="pa-grid-2" style="margin-bottom:10px;">
              <div class="form-group">
                <label class="form-label" for="tc-specialty">Spécialité</label>
                <select id="tc-specialty" class="form-input form-select">
                  <option value="any">🎲 Aléatoire — Premier Médecin Disponible</option>
                  ${(window.MedecinStore ? MedecinStore.SPECIALTIES : ['Médecine Générale']).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
                </select>
              </div>
              <div class="form-group">
                <label class="form-label" for="tc-region">Région / Couverture</label>
                <select id="tc-region" class="form-input form-select">
                  <option value="all">🇨🇲 Tout le Cameroun (Auto)</option>
                  <option value="capitals">⭐ Chefs-lieux</option>
                  ${(window.MedecinStore ? MedecinStore.CAMEROON_REGIONS : []).map((r) => `<option value="${esc(r.region)}">${esc(r.region)} (${esc(r.capital)})</option>`).join('')}
                </select>
              </div>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="tc-symptoms">Décrivez vos symptômes *</label>
              <textarea id="tc-symptoms" class="form-input" rows="3" maxlength="2000" placeholder="Fièvre depuis 2 jours, maux de tête, frissons..." required></textarea>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="tc-allergies">Allergies / Traitements en cours (confidentiel)</label>
              <input type="text" id="tc-allergies" class="form-input" maxlength="400" placeholder="Ex : Allergie pénicilline (ou Aucune)">
            </div>
            <div class="pa-grid-2" style="margin-bottom:12px;">
              <div class="form-group"><label class="form-label" for="tc-method">Paiement Mobile Money *</label>
                <select id="tc-method" class="form-input form-select">
                  <option value="momo">MTN MoMo</option>
                  <option value="om">Orange Money</option>
                </select>
              </div>
              <div class="form-group"><label class="form-label" for="tc-phone">Votre N° OM / MoMo *</label><input type="tel" id="tc-phone" class="form-input" autocomplete="tel" placeholder="6XX XXX XXX" required></div>
            </div>
            <label style="display:flex; align-items:flex-start; gap:8px; font-size:11.5px; color:#cbd5e1; margin-bottom:12px; cursor:pointer;">
              <input type="checkbox" id="tc-consent" style="margin-top:2px; accent-color:#10b981;">
              <span>J'accepte que mes données de santé (symptômes, âge, allergies) soient transmises au médecin assigné pour cette téléconsultation conformément à la <button type="button" data-open-legal="1" style="background:none;border:none;color:#38bdf8;text-decoration:underline;cursor:pointer;padding:0;font:inherit;">Politique de confidentialité</button>.</span>
            </label>
            <div id="tc-payment-feedback" style="display:none; padding:10px 12px; border-radius:10px; margin-bottom:12px; font-size:12px; line-height:1.45;"></div>
            <button type="submit" id="btn-submit-teleconsult" class="btn btn--primary btn--block">
              ✅ Payer 2 600 FCFA &amp; Trouver un Médecin Disponible
            </button>
          </form>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-tc-close]')) modal.classList.remove('active');
      });
      modal.querySelector('#tc-form').addEventListener('submit', (e) => {
        e.preventDefault();
        submitTeleconsult();
      });
      document.body.appendChild(modal);
    }

    document.getElementById('tc-pref-doc').value = preferredDocId || '';
    if (specialty) document.getElementById('tc-specialty').value = specialty;
    const fb = document.getElementById('tc-payment-feedback');
    const btn = document.getElementById('btn-submit-teleconsult');
    const pending = window.MedecinStore && MedecinStore.getPendingConsultPayment && MedecinStore.getPendingConsultPayment();
    if (fb) {
      if (pending) {
        fb.style.display = 'block';
        fb.style.background = 'rgba(245,158,11,0.16)';
        fb.style.color = '#fde68a';
        fb.innerHTML = `⏳ Paiement 2 600 FCFA en attente (Réf. <code>${esc(pending.reference)}</code>). Validez votre PIN puis cliquez ci-dessous pour ouvrir la téléconsultation sans repayer.`;
      } else {
        fb.style.display = 'none';
        fb.innerHTML = '';
      }
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = pending
        ? '🔄 J\'ai payé — Vérifier & Ouvrir ma Téléconsultation'
        : '✅ Payer 2 600 FCFA & Trouver un Médecin Disponible';
    }
    modal.classList.add('active');
  }

  async function submitTeleconsult() {
    const btn = document.getElementById('btn-submit-teleconsult');
    const fb = document.getElementById('tc-payment-feedback');
    const setFb = (html, bg, color) => {
      if (!fb) return;
      fb.style.display = 'block';
      fb.style.background = bg || 'rgba(59,130,246,0.15)';
      fb.style.color = color || '#93c5fd';
      fb.innerHTML = html;
    };

    const pending = window.MedecinStore && MedecinStore.getPendingConsultPayment && MedecinStore.getPendingConsultPayment();
    if (pending) {
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Vérification NotchPay...'; }
      try {
        const res = await MedecinStore.verifyPendingConsultationPayment();
        if (res.confirmed && res.consultation) {
          activeConsultId = res.consultation.id;
          document.getElementById('patient-teleconsult-modal').classList.remove('active');
          notify(`✅ Paiement confirmé ! ${res.consultation.doctor_name} assigné (Session 48h ouverte).`, 'success');
          renderCarePanel();
          return;
        }
        if (res.failed) {
          setFb('❌ ' + esc(res.error), 'rgba(239,68,68,0.16)', '#fca5a5');
          if (btn) { btn.disabled = false; btn.textContent = '✅ Réessayer (2 600 FCFA via NotchPay)'; }
          return;
        }
        setFb(esc(res.error), 'rgba(245,158,11,0.16)', '#fde68a');
        if (btn) { btn.disabled = false; btn.textContent = '🔄 Revérifier mon paiement NotchPay'; }
      } catch (err) {
        setFb('❌ ' + esc(err.message), 'rgba(239,68,68,0.16)', '#fca5a5');
        if (btn) { btn.disabled = false; btn.textContent = '🔄 Revérifier mon paiement NotchPay'; }
      }
      return;
    }

    const consent = document.getElementById('tc-consent');
    if (consent && !consent.checked) {
      notify('⚠️ Veuillez cocher votre consentement au partage de vos données de santé.', 'error');
      return;
    }
    const symptoms = (document.getElementById('tc-symptoms')?.value || '').trim();
    const alias = (document.getElementById('tc-name')?.value || '').trim() || 'Patient';
    if (!symptoms) { notify('⚠️ Veuillez décrire vos symptômes.', 'error'); return; }

    if (btn) { btn.disabled = true; btn.textContent = '⏳ Connexion NotchPay (2 600 FCFA)...'; }
    try {
      const result = await MedecinStore.initiatePatientConsultation({
        patient_alias: alias,
        patient_age: document.getElementById('tc-age')?.value,
        specialty: document.getElementById('tc-specialty')?.value || 'any',
        region: document.getElementById('tc-region')?.value || 'all',
        preferred_doctor_id: document.getElementById('tc-pref-doc')?.value || null,
        symptoms,
        allergies: document.getElementById('tc-allergies')?.value,
        payment_method: document.getElementById('tc-method')?.value,
        patient_phone: document.getElementById('tc-phone')?.value,
        consent_accepted: true
      }, {
        onStatus: (msg) => setFb(esc(msg), 'rgba(59,130,246,0.15)', '#93c5fd')
      });

      if (result && result.pending) {
        const checkoutLink = result.authorization_url
          ? `<a href="${esc(result.authorization_url)}" target="_blank" rel="noopener" class="btn btn--primary btn--sm btn--block" style="margin:8px 0; text-decoration:none;">🔐 Finaliser 2 600 FCFA sur NotchPay</a>`
          : '';
        setFb(`${esc(result.message)}${checkoutLink}`, 'rgba(245,158,11,0.16)', '#fde68a');
        if (btn) {
          btn.disabled = false;
          btn.textContent = '🔄 J\'ai payé — Vérifier & Ouvrir ma Téléconsultation';
        }
        if (result.redirect && result.authorization_url) {
          try { window.open(result.authorization_url, '_blank', 'noopener'); } catch (e) {}
        }
        return;
      }

      activeConsultId = result.id;
      document.getElementById('patient-teleconsult-modal').classList.remove('active');
      notify(`✅ ${result.doctor_name} assigné ! Session ouverte pendant 48h.`, 'success');
      renderCarePanel();
    } catch (err) {
      setFb('❌ ' + esc(err.message), 'rgba(239,68,68,0.16)', '#fca5a5');
      notify('❌ ' + err.message, 'error');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '✅ Payer 2 600 FCFA & Trouver un Médecin Disponible';
      }
    }
  }

  async function sendPatientMessage(consultId) {
    const inp = document.getElementById('pat-chat-input');
    const btn = document.getElementById('pat-chat-send-btn');
    if (!inp || !inp.value.trim()) return;
    const text = inp.value.trim();
    if (btn) { btn.disabled = true; btn.textContent = '⏳...'; }
    try {
      await MedecinStore.addConsultationMessage(consultId, 'patient', 'Patient', text);
      inp.value = '';
      chatDrafts[consultId] = '';
      refreshChatMessagesOnly(consultId);
    } catch (err) {
      notify('❌ Erreur d\'envoi du message : ' + (err && err.message ? err.message : 'réessayez'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer'; }
    }
  }

  // ── LIAISON DIRECTE 1-CLIC : ORDONNANCE MÉDECIN → RECHERCHE PHARMACIES ──
  async function searchRxInPharmacies(rxId) {
    await ensureStoreLoaded('medecin');
    if (!window.MedecinStore) return;
    const rx = MedecinStore.getPrescriptions().find((r) => r.id === rxId);
    if (!rx || !rx.medications || !rx.medications.length) return;
    switchMode('pharmacies');
    const searchBtn = document.getElementById('search-btn');
    if (searchBtn) searchBtn.click();
    if (window.App && typeof App.addMedicine === 'function') {
      rx.medications.forEach((m) => App.addMedicine(m.name));
    }
    notify(`💊 ${rx.medications.length} médicament(s) de l'ordonnance ${rx.rx_code} chargés pour recherche en pharmacie !`, 'success');
  }

  // ── MODALE DÉDIÉE RDV MÉDECIN (avec vrai sélecteur de date + heure + contrôle d'erreur) ──
  function defaultTomorrowDateStr() {
    const d = new Date(Date.now() + 24 * 3600 * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  async function openBookApptModal(docId, docName) {
    await ensureStoreLoaded('medecin');
    let modal = document.getElementById('patient-doc-rdv-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'patient-doc-rdv-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'doc-rdv-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:440px;">
          <div class="modal-header">
            <h3 id="doc-rdv-title" style="margin:0; font-size:16px; font-weight:800; color:#38bdf8;">📅 Prendre Rendez-Vous</h3>
            <button type="button" class="btn btn--icon" data-rdv-close="1" aria-label="Fermer">✕</button>
          </div>
          <form id="doc-rdv-form" class="modal-body" style="padding:16px 20px;">
            <input type="hidden" id="doc-rdv-id">
            <input type="hidden" id="doc-rdv-docname">
            <div id="doc-rdv-subtitle" style="font-size:13px; color:#cbd5e1; margin-bottom:12px;"></div>
            <div class="pa-grid-2" style="margin-bottom:10px;">
              <div class="form-group"><label class="form-label" for="doc-rdv-name">Votre nom *</label><input type="text" id="doc-rdv-name" class="form-input" autocomplete="name" required placeholder="Ex : Marie Ngo"></div>
              <div class="form-group"><label class="form-label" for="doc-rdv-phone">Téléphone *</label><input type="tel" id="doc-rdv-phone" class="form-input" autocomplete="tel" required placeholder="6XX XXX XXX"></div>
            </div>
            <div class="pa-grid-2" style="margin-bottom:10px;">
              <div class="form-group"><label class="form-label" for="doc-rdv-date">Date souhaitée *</label><input type="date" id="doc-rdv-date" class="form-input" required></div>
              <div class="form-group"><label class="form-label" for="doc-rdv-time">Heure *</label><input type="time" id="doc-rdv-time" class="form-input" value="09:00" required></div>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="doc-rdv-mode">Mode de consultation</label>
              <select id="doc-rdv-mode" class="form-input form-select">
                <option value="teleconsultation">📱 Téléconsultation</option>
                <option value="cabinet">🏥 En cabinet</option>
              </select>
            </div>
            <div class="form-group" style="margin-bottom:14px;">
              <label class="form-label" for="doc-rdv-reason">Motif (optionnel)</label>
              <input type="text" id="doc-rdv-reason" class="form-input" maxlength="200" placeholder="Ex : Suivi tension artérielle">
            </div>
            <button type="submit" id="doc-rdv-submit" class="btn btn--primary btn--block">✅ Envoyer la demande de RDV</button>
          </form>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-rdv-close]')) modal.classList.remove('active');
      });
      modal.querySelector('#doc-rdv-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const rawPhone = (document.getElementById('doc-rdv-phone').value || '').trim();
        const cleanedPhone = rawPhone.replace(/\D/g, '').replace(/^(00)?237/, '');
        if (!/^6\d{8}$/.test(cleanedPhone)) {
          notify('⚠️ Veuillez saisir un numéro mobile camerounais valide (9 chiffres, ex : 6XX XXX XXX).', 'error');
          return;
        }
        const btn = document.getElementById('doc-rdv-submit');
        const dateVal = document.getElementById('doc-rdv-date').value;
        const timeVal = document.getElementById('doc-rdv-time').value || '09:00';
        const scheduledIso = new Date(`${dateVal}T${timeVal}:00`).toISOString();
        if (btn) { btn.disabled = true; btn.textContent = '⏳ Envoi...'; }
        try {
          await MedecinStore.bookAppointment({
            doctor_id: document.getElementById('doc-rdv-id').value,
            doctor_name: document.getElementById('doc-rdv-docname').value,
            patient_name: document.getElementById('doc-rdv-name').value.trim(),
            patient_phone: cleanedPhone,
            scheduled_at: scheduledIso,
            mode: document.getElementById('doc-rdv-mode').value,
            reason: document.getElementById('doc-rdv-reason').value.trim() || 'Rendez-vous patient Pharma-Garde'
          });
          modal.classList.remove('active');
          notify(`📅 Demande de RDV enregistrée pour le ${dateVal} à ${timeVal} !`, 'success');
        } catch (err) {
          notify('❌ Impossible d\'enregistrer le RDV : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = '✅ Envoyer la demande de RDV'; }
        }
      });
      document.body.appendChild(modal);
    }

    document.getElementById('doc-rdv-id').value = docId || '';
    document.getElementById('doc-rdv-docname').value = docName || 'Médecin';
    document.getElementById('doc-rdv-subtitle').textContent = `Praticien : ${docName || 'Médecin'}`;
    const dateInput = document.getElementById('doc-rdv-date');
    const minDate = defaultTomorrowDateStr();
    dateInput.min = new Date().toISOString().slice(0, 10);
    if (!dateInput.value) dateInput.value = minDate;
    modal.classList.add('active');
  }

  // ── MODALE DÉDIÉE RDV EXAMEN LABO / HÔPITAL (respecte l'examen choisi/saisi !) ──
  async function openFacilityBookModal(facId) {
    await ensureStoreLoaded('facility');
    if (!window.FacilityStore) return;
    let fac = FacilityStore.getFacilities().find((f) => f.id === facId);
    if (!fac && window.App && typeof App.getLoadedHealthActors === 'function') {
      const a = App.getLoadedHealthActors();
      fac = (a.allLabs || []).concat(a.allHospitals || []).find((f) => f.id === facId);
    }
    if (!fac) return;
    if (isFacDemo(fac)) {
      notify('🧪 Fiche établissement de démonstration — prise de RDV désactivée.', 'info');
      return;
    }

    let modal = document.getElementById('patient-fac-rdv-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'patient-fac-rdv-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'fac-rdv-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:440px;">
          <div class="modal-header">
            <h3 id="fac-rdv-title" style="margin:0; font-size:16px; font-weight:800; color:#c4b5fd;">📅 Réserver un Examen</h3>
            <button type="button" class="btn btn--icon" data-frdv-close="1" aria-label="Fermer">✕</button>
          </div>
          <form id="fac-rdv-form" class="modal-body" style="padding:16px 20px;">
            <input type="hidden" id="fac-rdv-id">
            <input type="hidden" id="fac-rdv-facname">
            <div id="fac-rdv-subtitle" style="font-size:13px; color:#cbd5e1; margin-bottom:12px;"></div>
            <div class="pa-grid-2" style="margin-bottom:10px;">
              <div class="form-group"><label class="form-label" for="fac-rdv-name">Votre nom *</label><input type="text" id="fac-rdv-name" class="form-input" autocomplete="name" required placeholder="Ex : Jean Paul"></div>
              <div class="form-group"><label class="form-label" for="fac-rdv-phone">Téléphone *</label><input type="tel" id="fac-rdv-phone" class="form-input" autocomplete="tel" required placeholder="6XX XXX XXX"></div>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="fac-rdv-service">Examen / Service souhaité *</label>
              <select id="fac-rdv-service" class="form-input form-select"></select>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="fac-rdv-custom-svc">Autre examen précis (si non listé)</label>
              <input type="text" id="fac-rdv-custom-svc" class="form-input" maxlength="160" placeholder="Ex : Bilan thyroïdien TSH">
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="fac-rdv-date">Date souhaitée *</label>
              <input type="date" id="fac-rdv-date" class="form-input" required>
            </div>
            <label id="fac-rdv-home-wrap" style="display:flex; align-items:center; gap:8px; font-size:12px; color:#cbd5e1; margin-bottom:14px; cursor:pointer;">
              <input type="checkbox" id="fac-rdv-home" style="accent-color:#2dd4bf;">
              <span>🏠 Demander un prélèvement à domicile</span>
            </label>
            <button type="submit" id="fac-rdv-submit" class="btn btn--primary btn--block">✅ Confirmer la demande d'examen</button>
          </form>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-frdv-close]')) modal.classList.remove('active');
      });
      modal.querySelector('#fac-rdv-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const rawFacPhone = (document.getElementById('fac-rdv-phone').value || '').trim();
        const cleanedFacPhone = rawFacPhone.replace(/\D/g, '').replace(/^(00)?237/, '');
        if (!/^6\d{8}$/.test(cleanedFacPhone)) {
          notify('⚠️ Veuillez saisir un numéro mobile camerounais valide (9 chiffres, ex : 6XX XXX XXX).', 'error');
          return;
        }
        const customSvc = document.getElementById('fac-rdv-custom-svc').value.trim();
        const selEl = document.getElementById('fac-rdv-service');
        const chosenSvc = customSvc || (selEl && selEl.value) || 'Examen médical';
        const optEl = (!customSvc && selEl && selEl.options && selEl.selectedIndex >= 0) ? selEl.options[selEl.selectedIndex] : null;
        const chosenPrice = optEl ? (Number(optEl.getAttribute('data-price')) || 0) : 0;
        const btn = document.getElementById('fac-rdv-submit');
        if (btn) { btn.disabled = true; btn.textContent = '⏳ Envoi...'; }
        try {
          await FacilityStore.bookFacilityService({
            facility_id: document.getElementById('fac-rdv-id').value,
            facility_name: document.getElementById('fac-rdv-facname').value,
            patient_name: document.getElementById('fac-rdv-name').value.trim(),
            patient_phone: cleanedFacPhone,
            service_name: chosenSvc,
            service_price: chosenPrice,
            preferred_date: document.getElementById('fac-rdv-date').value,
            home_sampling: document.getElementById('fac-rdv-home').checked,
            exam_order_id: activeExamOrderForBooking ? activeExamOrderForBooking.id : null
          });
          if (activeExamOrderForBooking) {
            activeExamOrderForBooking = null;
            if (window.MedecinStore && MedecinStore.syncPatientExamOrders) {
              MedecinStore.syncPatientExamOrders().catch(() => {});
            }
          }
          modal.classList.remove('active');
          notify(`📅 Demande d'examen (« ${chosenSvc} ») enregistrée !`, 'success');
          if (currentMode === 'labs' || currentMode === 'hospitals') renderCarePanel();
        } catch (err) {
          notify('❌ Erreur réservation examen : ' + (err && err.message ? err.message : 'vérifiez les champs'), 'error');
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = '✅ Confirmer la demande d\'examen'; }
        }
      });
      document.body.appendChild(modal);
    }

    document.getElementById('fac-rdv-id').value = fac.id;
    document.getElementById('fac-rdv-facname').value = fac.name;
    document.getElementById('fac-rdv-subtitle').textContent = `${fac.name} · ${fac.address || fac.city}`;
    const sel = document.getElementById('fac-rdv-service');
    const svcs = Array.isArray(fac.services) && fac.services.length > 0
      ? fac.services.map((s) => ({ name: s.name, price: Number(s.price) || 0 }))
      : [{ name: 'Bilan / Examen Médical', price: 0 }];
    sel.innerHTML = svcs.map((s) => `<option value="${esc(s.name)}" data-price="${s.price}">${esc(s.name)}${s.price > 0 ? ' — ' + s.price.toLocaleString('fr-FR') + ' F' : ''}</option>`).join('');
    if (activeExamOrderForBooking) {
      const eoNames = (activeExamOrderForBooking.exams || []).map((x) => typeof x === 'string' ? x : (x && x.name ? x.name : '')).filter(Boolean).join(', ');
      document.getElementById('fac-rdv-custom-svc').value = eoNames ? `${eoNames} (${activeExamOrderForBooking.order_code || 'Bon médecin'})` : '';
      const nameInp = document.getElementById('fac-rdv-name');
      if (nameInp && !nameInp.value && activeExamOrderForBooking.patient_alias) {
        nameInp.value = activeExamOrderForBooking.patient_alias;
      }
    } else {
      document.getElementById('fac-rdv-custom-svc').value = '';
    }
    const dInp = document.getElementById('fac-rdv-date');
    dInp.min = new Date().toISOString().slice(0, 10);
    if (!dInp.value) dInp.value = defaultTomorrowDateStr();
    const homeWrap = document.getElementById('fac-rdv-home-wrap');
    if (homeWrap) homeWrap.style.display = fac.home_sampling ? 'flex' : 'none';
    modal.classList.add('active');
  }

  function mountPatientHub() {
    const tabs = document.getElementById('patient-hub-tabs');
    if (tabs && !tabs._pgHubBound) {
      tabs._pgHubBound = true;
      tabs.addEventListener('click', (e) => {
        const btn = e.target.closest('.patient-hub-tab[data-hub-mode]');
        if (btn) switchMode(btn.getAttribute('data-hub-mode'));
      });
    }
    if (window.PGPatientDmpUI) PGPatientDmpUI.updateUnreadBadge();

    document.querySelectorAll('.radius-pill').forEach((p) => {
      if (p._pgCareRadiusBound) return;
      p._pgCareRadiusBound = true;
      p.addEventListener('click', () => {
        setTimeout(() => {
          updateFacilityMarkersOnMap();
          if (currentMode === 'labs' || currentMode === 'hospitals') renderCarePanel();
        }, 160);
      });
    });

    if (!document._pgActorsListenerBound) {
      document._pgActorsListenerBound = true;
      document.addEventListener('pg:actors-updated', () => {
        if (currentMode === 'labs' || currentMode === 'hospitals') renderCarePanel();
      });
    }
  }

  window.PGPatientCare = {
    switchMode,
    getMode: () => currentMode,
    setDocFilter,
    openTeleconsultModal,
    submitTeleconsult,
    sendPatientMessage,
    searchRxInPharmacies,
    openBookApptModal,
    openFacilityBookModal,
    updateFacilityMarkersOnMap,
    ensureStoreLoaded
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountPatientHub);
  else mountPatientHub();
})(window);
