/**
 * Pharma-Garde v31.0 — Module Cabinet Médecin DPI Complet
 * ──────────────────────────────────────────────────────────────────────────────
 * 1. Dossier Patient Longitudinal Multi-Visites (`doctor_dpi_records`) :
 *    - Antécédents, allergies, traitements chroniques, constantes + calcul IMC auto
 *    - Notes cliniques structurées SOAP (Subjectif / Objectif / Analyse / Plan)
 *    - Historique regroupé par patient + publication optionnelle vers le DMP Patient
 * 2. Certificats Médicaux & Arrêts de Travail Signés (`doctor_certificates`) :
 *    - Arrêt de travail, Aptitude médicale, Dispense scolaire, Rapport médical, Vaccination
 *    - Signature manuscrite numérique + N° ONMC + Code vérification SHA-256 + PDF imprimable
 * 3. Agenda Créneaux Anti-Conflit (`doctor_get_booked_slots` + `doctor_book_slot_safe`) :
 *    - Visualisation en temps réel des créneaux libres / occupés (tranches 30 min)
 *    - Réservation garantie sans double-booking (verrou serveur PostgreSQL)
 *
 * Zéro `onclick`/`onchange` inline (100 % délégation `data-dpi-*`).
 * Expose : window.PGDoctorDPI
 */
(function (window) {
  'use strict';

  const CERT_TYPES = {
    sick_leave:      { label: '🩺 Arrêt de Travail (Maladie)', title: 'CERTIFICAT D\'ARRÊT DE TRAVAIL' },
    medical_fitness: { label: '🏃 Certificat d\'Aptitude Médicale / Sport', title: 'CERTIFICAT MÉDICAL D\'APTITUDE' },
    school_excuse:   { label: '🎓 Dispense Scolaire / Universitaire', title: 'CERTIFICAT DE DISPENSE SCOLAIRE' },
    medical_report:  { label: '📋 Certificat Médical Descriptif', title: 'CERTIFICAT MÉDICAL DESCRIPTIF' },
    vaccination:     { label: '💉 Attestation de Vaccination', title: 'ATTESTATION MÉDICALE DE VACCINATION' }
  };

  const DAILY_SLOTS = [
    '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
    '12:00', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30', '18:00'
  ];

  let dpiSubtab = 'soap'; // soap | certs | slots
  let dpiRecords = [];
  let certificates = [];
  let bookedSlots = [];
  let selectedSlotDate = new Date().toISOString().slice(0, 10);
  let selectedSlotTime = '09:00';
  let patientSearch = '';
  let delegatedBound = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function sb() {
    return (window.supabase && typeof window.supabase.rpc === 'function') ? window.supabase : null;
  }

  function getDoc() {
    if (window.MedecinStore && typeof window.MedecinStore.getSession === 'function') {
      return window.MedecinStore.getSession();
    }
    return null;
  }

  function toast(msg, type) {
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'success');
      m.textContent = msg;
      t.classList.add('show');
      clearTimeout(t._dpiTimer);
      t._dpiTimer = setTimeout(() => t.classList.remove('show'), 3800);
    }
  }

  function fmtDateTime(iso) {
    const d = new Date(iso || Date.now());
    return isNaN(d) ? '—' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // ── Fonctions pures (testables en sandbox Node) ───────────────
  function computeBmi(weightKg, heightCm) {
    const w = Number(weightKg);
    const h = Number(heightCm);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h < 40) return null;
    const hm = h / 100;
    const bmi = Math.round((w / (hm * hm)) * 10) / 10;
    let category = 'Corpulence normale';
    if (bmi < 18.5) category = 'Insuffisance pondérale';
    else if (bmi >= 30) category = 'Obésité';
    else if (bmi >= 25) category = 'Surpoids';
    return { bmi, category };
  }

  function isSlotOccupied(slotHHMM, dateIso, bookedList) {
    if (!slotHHMM || !dateIso || !Array.isArray(bookedList)) return false;
    const startMs = new Date(`${dateIso}T${slotHHMM}:00+01:00`).getTime();
    const endMs = startMs + 30 * 60000;
    if (!Number.isFinite(startMs)) return false;
    return bookedList.some((b) => {
      const bStart = new Date(b.scheduled_at).getTime();
      const bDur = Number(b.duration_minutes) || 30;
      const bEnd = bStart + bDur * 60000;
      return bStart < endMs && bEnd > startMs;
    });
  }

  function openSafePrintHtml(html) {
    try {
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const w = window.open(url, '_blank');
      if (!w) {
        toast('Autorisez les fenêtres pop-up pour imprimer le certificat.', 'warning');
      } else {
        w.addEventListener('load', () => {
          try {
            w.document.querySelectorAll('[data-pg-print-btn]').forEach((btn) => {
              btn.addEventListener('click', () => w.print());
            });
          } catch (e) {}
        });
      }
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
    } catch (e) {
      toast('Erreur lors de l\'impression du certificat.', 'error');
    }
  }

  function buildCertificateHtml(cert, doc) {
    const d = doc || getDoc() || { full_name: cert.doctor_name || 'Médecin', city: 'Cameroun' };
    const meta = CERT_TYPES[cert.cert_type] || CERT_TYPES.medical_report;
    const sigImg = (d.signature_data_url && /^data:image\/(png|jpeg|webp);base64,/i.test(d.signature_data_url))
      ? `<img src="${d.signature_data_url}" alt="Signature" style="max-height:70px;display:block;margin-top:6px;">`
      : '<div style="font-style:italic;color:#64748b;margin-top:8px;">Signature électronique validée</div>';
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>${esc(meta.title)} ${esc(cert.cert_code)}</title>
      <style>
        body{font-family:Georgia,serif;max-width:720px;margin:0 auto;padding:34px;color:#0f172a;font-size:14px;line-height:1.65;}
        .hdr{border-bottom:2px solid #0284c7;padding-bottom:12px;margin-bottom:22px;display:flex;justify-content:space-between;align-items:flex-start;}
        h1{text-align:center;font-size:20px;letter-spacing:1px;color:#0369a1;margin:18px 0 22px;text-transform:uppercase;}
        .box{border:1px solid #cbd5e1;border-radius:8px;padding:16px;background:#f8fafc;margin:16px 0;}
        .foot{margin-top:34px;display:flex;justify-content:space-between;align-items:flex-end;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:12px;">
        <button type="button" id="pg-dpi-print-cert" data-pg-print-btn="1" style="padding:8px 16px;background:#0284c7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;font-family:Arial,sans-serif;">Imprimer / Enregistrer PDF signé</button>
      </div>
      <div class="hdr">
        <div>
          <strong style="font-size:16px;">${esc(cert.doctor_name)}</strong><br>
          <span style="font-size:12.5px;color:#475569;">${esc(d.specialty || 'Médecin')} · ONMC : <strong>${esc(cert.doctor_onmc || d.onmc_number || 'Inscrit')}</strong></span><br>
          <span style="font-size:12px;color:#64748b;">${esc(d.clinic_name || 'Cabinet Médical')} · ${esc(d.city || 'Cameroun')}</span>
        </div>
        <div style="text-align:right;font-family:monospace;font-size:12px;color:#475569;">
          Réf. <strong>${esc(cert.cert_code)}</strong><br>
          Vérif. ${esc(cert.verification_code)}<br>
          Le ${esc(new Date(cert.created_at || Date.now()).toLocaleDateString('fr-FR'))}
        </div>
      </div>
      <h1>${esc(meta.title)}</h1>
      <p>Je soussigné(e), <strong>${esc(cert.doctor_name)}</strong>, Docteur en Médecine inscrit(e) au Tableau de l'Ordre National des Médecins du Cameroun (ONMC), certifie avoir examiné ce jour :</p>
      <div class="box">
        <strong>Patient(e) :</strong> ${esc(cert.patient_name)}${cert.patient_age ? ' · Âge : ' + esc(cert.patient_age) + ' ans' : ''}${cert.patient_code ? ' · DMP : <code>' + esc(cert.patient_code) + '</code>' : ''}<br>
        ${Number(cert.days_count) > 0 ? `<strong>Durée prescrite :</strong> <strong>${Number(cert.days_count)} jour(s)</strong> à compter du <strong>${esc(cert.start_date || '')}</strong><br>` : ''}
        <div style="margin-top:8px;">${esc(cert.findings)}</div>
      </div>
      <p>Certificat établi à la demande de l'intéressé(e) et remis en main propre pour servir et valoir ce que de droit.</p>
      <div class="foot">
        <div style="font-size:11.5px;color:#64748b;">Document numérique signé · Pharma-Garde ONMC Cameroun<br>Code d'authenticité : <code>${esc(cert.verification_code)}</code></div>
        <div style="text-align:center;">
          <div style="font-size:12px;color:#475569;">Fait à ${esc(d.city || 'Douala')}, le ${esc(new Date(cert.created_at || Date.now()).toLocaleDateString('fr-FR'))}</div>
          <strong>${esc(cert.doctor_name)}</strong>
          ${sigImg}
        </div>
      </div>
    </body></html>`;
  }

  // ── Synchronisation Supabase ──────────────────────────────────
  async function syncAll() {
    const client = sb();
    const doc = getDoc();
    if (!client || !doc) return;
    const [rRes, cRes, sRes] = await Promise.all([
      client.from('doctor_dpi_records').select('*').eq('doctor_id', doc.id).order('created_at', { ascending: false }).limit(100),
      client.from('doctor_certificates').select('*').eq('doctor_id', doc.id).order('created_at', { ascending: false }).limit(60),
      client.rpc('doctor_get_booked_slots', { p_doctor_id: doc.id, p_date: selectedSlotDate })
    ]);
    if (!rRes.error && Array.isArray(rRes.data)) dpiRecords = rRes.data;
    if (!cRes.error && Array.isArray(cRes.data)) certificates = cRes.data;
    if (!sRes.error && Array.isArray(sRes.data)) bookedSlots = sRes.data;
  }

  async function syncSlotsForDate(dateStr) {
    const client = sb();
    const doc = getDoc();
    if (!client || !doc) return;
    selectedSlotDate = dateStr || selectedSlotDate;
    const { data, error } = await client.rpc('doctor_get_booked_slots', { p_doctor_id: doc.id, p_date: selectedSlotDate });
    if (!error && Array.isArray(data)) bookedSlots = data;
  }

  // ── Actions Métier DPI / Certificats / Créneaux ───────────────
  async function saveDpiVisitAction() {
    const client = sb();
    if (!client) { toast('❌ Connexion Supabase requise.', 'error'); return; }
    const patName = (document.getElementById('dpi-pat-name')?.value || '').trim();
    if (!patName) { toast('⚠️ Renseignez le nom du patient.', 'error'); return; }

    const weight = document.getElementById('dpi-v-weight')?.value || '';
    const height = document.getElementById('dpi-v-height')?.value || '';
    const bmiObj = computeBmi(weight, height);

    const { data, error } = await client.rpc('doctor_save_dpi_visit', {
      p_payload: {
        patient_name: patName,
        patient_code: (document.getElementById('dpi-pat-code')?.value || '').trim().toUpperCase(),
        patient_phone: (document.getElementById('dpi-pat-phone')?.value || '').trim(),
        patient_age: document.getElementById('dpi-pat-age')?.value || null,
        patient_sex: document.getElementById('dpi-pat-sex')?.value || 'U',
        antecedents: (document.getElementById('dpi-antecedents')?.value || '').trim(),
        allergies: (document.getElementById('dpi-allergies')?.value || '').trim(),
        chronic_treatments: (document.getElementById('dpi-chronic')?.value || '').trim(),
        vitals: {
          bp: (document.getElementById('dpi-v-bp')?.value || '').trim(),
          hr: (document.getElementById('dpi-v-hr')?.value || '').trim(),
          temp: (document.getElementById('dpi-v-temp')?.value || '').trim(),
          spo2: (document.getElementById('dpi-v-spo2')?.value || '').trim(),
          weight_kg: weight,
          height_cm: height,
          bmi: bmiObj ? bmiObj.bmi : null
        },
        soap_subjective: (document.getElementById('dpi-soap-s')?.value || '').trim(),
        soap_objective: (document.getElementById('dpi-soap-o')?.value || '').trim(),
        soap_assessment: (document.getElementById('dpi-soap-a')?.value || '').trim(),
        soap_plan: (document.getElementById('dpi-soap-p')?.value || '').trim(),
        push_to_dmp: !!document.getElementById('dpi-push-dmp')?.checked
      }
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Enregistrement DPI refusé'), 'error');
      return;
    }
    toast(data.dmp_delivered ? '✅ Consultation SOAP archivée & publiée au Carnet DMP Patient !' : '✅ Consultation SOAP enregistrée dans le DPI.', 'success');
    await syncAll();
    renderDpiPanel(document.getElementById('dpanel-dpi'));
  }

  async function issueCertificateAction() {
    const client = sb();
    const doc = getDoc();
    if (!client || !doc) return;
    const patName = (document.getElementById('dpi-cert-patname')?.value || '').trim();
    const findings = (document.getElementById('dpi-cert-findings')?.value || '').trim();
    if (!patName || !findings) { toast('⚠️ Nom du patient et constatations requis.', 'error'); return; }

    const { data, error } = await client.rpc('doctor_issue_certificate', {
      p_payload: {
        cert_type: document.getElementById('dpi-cert-type')?.value || 'sick_leave',
        patient_name: patName,
        patient_code: (document.getElementById('dpi-cert-patcode')?.value || '').trim().toUpperCase(),
        patient_age: document.getElementById('dpi-cert-age')?.value || null,
        start_date: document.getElementById('dpi-cert-start')?.value || new Date().toISOString().slice(0, 10),
        days_count: parseInt(document.getElementById('dpi-cert-days')?.value, 10) || 0,
        findings
      }
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Erreur création certificat'), 'error');
      return;
    }
    toast(`✅ Certificat ${data.certificate.cert_code} signé (${data.certificate.verification_code}) !`, 'success');
    openSafePrintHtml(buildCertificateHtml(data.certificate, doc));
    await syncAll();
    renderDpiPanel(document.getElementById('dpanel-dpi'));
  }

  async function bookSlotSafeAction() {
    const client = sb();
    const doc = getDoc();
    if (!client || !doc) return;
    const patName = (document.getElementById('dpi-slot-patname')?.value || '').trim();
    const patPhone = (document.getElementById('dpi-slot-phone')?.value || '').trim();
    const reason = (document.getElementById('dpi-slot-reason')?.value || '').trim() || 'Consultation cabinet';
    const mode = document.getElementById('dpi-slot-mode')?.value || 'cabinet';
    if (!patName) { toast('⚠️ Saisissez le nom du patient.', 'error'); return; }

    const scheduledIso = new Date(`${selectedSlotDate}T${selectedSlotTime}:00+01:00`).toISOString();
    const { data, error } = await client.rpc('doctor_book_slot_safe', {
      p_doctor_id: doc.id,
      p_doctor_name: `${doc.title || 'Dr'} ${doc.full_name}`,
      p_patient_name: patName,
      p_patient_phone: patPhone,
      p_scheduled_at: scheduledIso,
      p_duration_minutes: 30,
      p_mode: mode,
      p_reason: reason,
      p_session_id: null
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Conflit de créneau détecté'), 'error');
      return;
    }
    toast(`✅ Créneau ${selectedSlotDate} à ${selectedSlotTime} réservé sans conflit !`, 'success');
    await syncSlotsForDate(selectedSlotDate);
    if (window.MedecinStore && MedecinStore.syncAppointments) {
      MedecinStore.syncAppointments(doc.id).catch(() => {});
    }
    renderDpiPanel(document.getElementById('dpanel-dpi'));
  }

  // ── Rendu Panel DPI Cabinet ───────────────────────────────────
  function renderDpiPanel(host) {
    if (!host) return;
    bindDelegation();
    const filteredDpi = patientSearch
      ? dpiRecords.filter((r) => String(r.patient_name || '').toLowerCase().includes(patientSearch) || String(r.patient_code || '').toLowerCase().includes(patientSearch))
      : dpiRecords;

    host.innerHTML = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">
        <button type="button" class="btn btn--sm ${dpiSubtab === 'soap' ? 'btn--primary' : 'btn--secondary'}" data-dpi-action="subtab" data-tab="soap">📋 Dossier Longitudinal SOAP (${dpiRecords.length})</button>
        <button type="button" class="btn btn--sm ${dpiSubtab === 'certs' ? 'btn--primary' : 'btn--secondary'}" data-dpi-action="subtab" data-tab="certs">📜 Certificats &amp; Arrêts de Travail (${certificates.length})</button>
        <button type="button" class="btn btn--sm ${dpiSubtab === 'slots' ? 'btn--primary' : 'btn--secondary'}" data-dpi-action="subtab" data-tab="slots">🗓️ Agenda Créneaux Anti-Conflit</button>
        <button type="button" class="btn btn--sm btn--secondary" data-dpi-action="refresh" style="margin-left:auto;">🔄 Actualiser</button>
      </div>

      ${dpiSubtab === 'soap' ? `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1.1fr 0.9fr; gap:16px;">
          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#38bdf8;">📋 Nouvelle Visite DPI — Notes SOAP &amp; Constantes</h3>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <input type="text" id="dpi-pat-name" class="form-input" placeholder="Nom complet Patient *">
              <input type="text" id="dpi-pat-code" class="form-input" placeholder="Code DMP PG-PAT-* (opt.)" style="text-transform:uppercase;font-family:monospace;">
            </div>
            <div style="display:grid; grid-template-columns:1.2fr 0.6fr 0.6fr; gap:6px; margin-bottom:8px;">
              <input type="tel" id="dpi-pat-phone" class="form-input" placeholder="Téléphone">
              <select id="dpi-pat-sex" class="form-input form-select"><option value="M">M</option><option value="F">F</option><option value="U">N/P</option></select>
              <input type="number" id="dpi-pat-age" class="form-input" placeholder="Âge">
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; margin-bottom:8px;">
              <input type="text" id="dpi-v-bp" class="form-input" placeholder="TA (120/80)">
              <input type="number" id="dpi-v-hr" class="form-input" placeholder="Pouls (bpm)">
              <input type="number" step="0.1" id="dpi-v-temp" class="form-input" placeholder="T° (37.0)">
              <input type="number" id="dpi-v-spo2" class="form-input" placeholder="SpO₂ (%)">
              <input type="number" step="0.1" id="dpi-v-weight" class="form-input" data-dpi-input="bmi" placeholder="Poids (kg)">
              <input type="number" id="dpi-v-height" class="form-input" data-dpi-input="bmi" placeholder="Taille (cm)">
            </div>
            <div id="dpi-bmi-preview" style="font-size:11.5px; color:#2dd4bf; margin-bottom:8px;"></div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <input type="text" id="dpi-antecedents" class="form-input" placeholder="Antécédents médicaux / chirurgicaux">
              <input type="text" id="dpi-allergies" class="form-input" placeholder="Allergies connues">
            </div>
            <input type="text" id="dpi-chronic" class="form-input" placeholder="Traitements chroniques en cours" style="margin-bottom:8px;">
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
              <textarea id="dpi-soap-s" class="form-input" rows="2" placeholder="S — Subjectif (Plaintes, histoire maladie)"></textarea>
              <textarea id="dpi-soap-o" class="form-input" rows="2" placeholder="O — Objectif (Examen clinique)"></textarea>
              <textarea id="dpi-soap-a" class="form-input" rows="2" placeholder="A — Analyse / Hypothèses diagnostiques"></textarea>
              <textarea id="dpi-soap-p" class="form-input" rows="2" placeholder="P — Plan thérapeutique &amp; Suivi"></textarea>
            </div>
            <label style="display:flex; align-items:center; gap:8px; font-size:12px; color:#cbd5e1; margin-bottom:10px; cursor:pointer;">
              <input type="checkbox" id="dpi-push-dmp" checked style="accent-color:#10b981;">
              <span>📂 Déposer le compte-rendu dans le Carnet Médical Patient (si code DMP renseigné)</span>
            </label>
            <button type="button" class="btn btn--primary btn--block" data-dpi-action="save-visit" style="background:linear-gradient(135deg,#0ea5e9,#10b981); font-weight:800;">
              ✅ Enregistrer dans le DPI Longitudinal
            </button>
          </div>

          <div class="pharm-card">
            <h3 style="margin:0 0 8px; font-size:15px; font-weight:800; color:#34d399;">🗂️ Historique Multi-Visites Patients (${filteredDpi.length})</h3>
            <input type="search" class="form-input" data-dpi-input="search-patient" value="${esc(patientSearch)}" placeholder="Filtrer par nom patient ou code DMP..." style="margin-bottom:10px; font-size:12.5px;">
            ${filteredDpi.length === 0
              ? '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:12.5px;">Aucune visite DPI archivée pour ce filtre.</div>'
              : `<div style="display:flex; flex-direction:column; gap:8px; max-height:520px; overflow-y:auto;">
                  ${filteredDpi.map((r) => `
                    <div style="padding:10px; border-radius:10px; background:rgba(15,23,42,0.72); border:1px solid rgba(56,189,248,0.28); font-size:12px;">
                      <div style="display:flex; justify-content:space-between; gap:6px; flex-wrap:wrap;">
                        <strong style="color:#fff;">👤 ${esc(r.patient_name)} ${r.patient_age ? '(' + esc(r.patient_age) + ' ans)' : ''}</strong>
                        <span style="color:#94a3b8; font-size:11px;">${esc(fmtDateTime(r.created_at))}</span>
                      </div>
                      ${r.allergies ? `<div style="color:#fca5a5; font-size:11px; margin-top:2px;">⚠️ Allergies : ${esc(r.allergies)}</div>` : ''}
                      ${r.soap_assessment ? `<div style="color:#38bdf8; font-weight:700; margin-top:3px;">Diag : ${esc(r.soap_assessment)}</div>` : ''}
                      ${r.soap_plan ? `<div style="color:#cbd5e1; font-size:11.5px; margin-top:2px;">Plan : ${esc(r.soap_plan)}</div>` : ''}
                      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:6px;">
                        <span style="font-size:10.5px; color:${r.pushed_to_dmp ? '#34d399' : '#94a3b8'};">${r.pushed_to_dmp ? '✓ Transmis DMP' : 'Archive Cabinet'}</span>
                        <button type="button" class="btn btn--sm btn--secondary" data-dpi-action="prefill-patient" data-id="${esc(r.id)}" style="font-size:11px;">🔄 Nouvelle visite ce patient</button>
                      </div>
                    </div>
                  `).join('')}
                </div>`}
          </div>
        </div>
      ` : dpiSubtab === 'certs' ? `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1fr; gap:16px;">
          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#fbbf24;">📜 Émettre un Certificat Médical / Arrêt de Travail Signé</h3>
            <div class="form-group" style="margin-bottom:8px;">
              <label class="form-label" for="dpi-cert-type">Type de document officiel</label>
              <select id="dpi-cert-type" class="form-input form-select">
                ${Object.entries(CERT_TYPES).map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}</option>`).join('')}
              </select>
            </div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <input type="text" id="dpi-cert-patname" class="form-input" placeholder="Nom complet Patient *">
              <input type="text" id="dpi-cert-patcode" class="form-input" placeholder="Code DMP (opt.)" style="text-transform:uppercase;font-family:monospace;">
            </div>
            <div style="display:grid; grid-template-columns:0.7fr 1.1fr 0.8fr; gap:6px; margin-bottom:8px;">
              <input type="number" id="dpi-cert-age" class="form-input" placeholder="Âge">
              <input type="date" id="dpi-cert-start" class="form-input" value="${new Date().toISOString().slice(0, 10)}">
              <input type="number" id="dpi-cert-days" class="form-input" value="3" min="0" max="365" placeholder="Nb jours">
            </div>
            <textarea id="dpi-cert-findings" class="form-input" rows="3" placeholder="Constatation médicale / motif d'arrêt ou aptitude (ex : État de santé nécessitant un repos médical complet de 3 jours) *" style="margin-bottom:10px;"></textarea>
            <button type="button" class="btn btn--primary btn--block" data-dpi-action="issue-cert" style="background:linear-gradient(135deg,#f59e0b,#d97706); color:#000; font-weight:900;">
              ✍️ Signer &amp; Générer le Certificat PDF
            </button>
          </div>

          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#34d399;">📄 Certificats Signés (${certificates.length})</h3>
            ${certificates.length === 0
              ? '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:12.5px;">Aucun certificat délivré.</div>'
              : `<div style="display:flex; flex-direction:column; gap:8px; max-height:460px; overflow-y:auto;">
                  ${certificates.map((c) => `
                    <div style="padding:10px; border-radius:10px; background:rgba(15,23,42,0.72); border:1px solid rgba(251,191,36,0.35); font-size:12px;">
                      <div style="display:flex; justify-content:space-between; gap:6px;">
                        <strong style="color:#fbbf24; font-family:monospace;">${esc(c.cert_code)}</strong>
                        <span style="color:#94a3b8; font-size:11px;">${esc(fmtDateTime(c.created_at))}</span>
                      </div>
                      <div style="font-weight:800; color:#fff; margin-top:2px;">${esc((CERT_TYPES[c.cert_type] || {}).label || c.cert_type)} — ${esc(c.patient_name)}</div>
                      <div style="color:#cbd5e1; font-size:11.5px; margin:3px 0 8px;">${Number(c.days_count) > 0 ? Number(c.days_count) + ' jour(s) · ' : ''}${esc(c.findings)}</div>
                      <button type="button" class="btn btn--sm btn--secondary" data-dpi-action="print-cert" data-id="${esc(c.id)}">🖨️ Imprimer PDF Signé</button>
                    </div>
                  `).join('')}
                </div>`}
          </div>
        </div>
      ` : `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1.1fr 0.9fr; gap:16px;">
          <div class="pharm-card">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
              <h3 style="margin:0; font-size:15px; font-weight:800; color:#38bdf8;">🗓️ Créneaux Journaliers (Anti-Conflit Serveur)</h3>
              <input type="date" id="dpi-slot-date" class="form-input" data-dpi-change="slot-date" value="${esc(selectedSlotDate)}" style="width:auto; min-height:36px;">
            </div>
            <div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(92px,1fr)); gap:8px;">
              ${DAILY_SLOTS.map((hhmm) => {
                const occ = isSlotOccupied(hhmm, selectedSlotDate, bookedSlots);
                const sel = !occ && selectedSlotTime === hhmm;
                return `
                  <button type="button" data-dpi-action="pick-slot" data-time="${hhmm}" ${occ ? 'disabled' : ''}
                    style="padding:9px 6px; border-radius:10px; font-weight:800; font-size:12.5px; cursor:${occ ? 'not-allowed' : 'pointer'}; border:1px solid ${occ ? 'rgba(239,68,68,0.45)' : sel ? '#10b981' : 'rgba(56,189,248,0.35)'}; background:${occ ? 'rgba(239,68,68,0.14)' : sel ? 'rgba(16,185,129,0.28)' : 'rgba(15,23,42,0.75)'}; color:${occ ? '#f87171' : sel ? '#34d399' : '#e2e8f0'};">
                    ${hhmm}<br><small style="font-size:10px;">${occ ? '🔴 Occupé' : sel ? '✅ Choisi' : '🟢 Libre'}</small>
                  </button>
                `;
              }).join('')}
            </div>
          </div>

          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#34d399;">📅 Bloquer / Réserver ce Créneau</h3>
            <div style="padding:9px 12px; border-radius:10px; background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.4); font-size:12.5px; color:#a7f3d0; margin-bottom:10px;">
              Créneau sélectionné : <strong>${esc(selectedSlotDate)} à ${esc(selectedSlotTime)}</strong> (30 min · Verrou PostgreSQL anti-doublon)
            </div>
            <input type="text" id="dpi-slot-patname" class="form-input" placeholder="Nom du Patient *" style="margin-bottom:8px;">
            <input type="tel" id="dpi-slot-phone" class="form-input" placeholder="Téléphone patient (6XX XXX XXX)" style="margin-bottom:8px;">
            <select id="dpi-slot-mode" class="form-input form-select" style="margin-bottom:8px;">
              <option value="cabinet">🏥 Consultation au Cabinet</option>
              <option value="teleconsultation">📹 Téléconsultation Audio/Vidéo</option>
            </select>
            <input type="text" id="dpi-slot-reason" class="form-input" placeholder="Motif du rendez-vous" style="margin-bottom:10px;">
            <button type="button" class="btn btn--primary btn--block" data-dpi-action="book-slot" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:800;">
              ✅ Confirmer ce Créneau (Garanti Sans Conflit)
            </button>
          </div>
        </div>
      `}
    `;
  }

  function bindDelegation() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-dpi-action]');
      if (!el) return;
      const act = el.getAttribute('data-dpi-action');
      if (act === 'subtab') {
        dpiSubtab = el.getAttribute('data-tab') || 'soap';
        renderDpiPanel(document.getElementById('dpanel-dpi'));
      } else if (act === 'refresh') {
        syncAll().then(() => renderDpiPanel(document.getElementById('dpanel-dpi'))).catch(() => {});
      } else if (act === 'save-visit') {
        saveDpiVisitAction();
      } else if (act === 'prefill-patient') {
        const rec = dpiRecords.find((r) => String(r.id) === String(el.getAttribute('data-id')));
        if (rec) {
          const set = (id, v) => { const n = document.getElementById(id); if (n) n.value = v || ''; };
          set('dpi-pat-name', rec.patient_name);
          set('dpi-pat-code', rec.patient_code);
          set('dpi-pat-phone', rec.patient_phone);
          set('dpi-pat-age', rec.patient_age);
          set('dpi-pat-sex', rec.patient_sex);
          set('dpi-antecedents', rec.antecedents);
          set('dpi-allergies', rec.allergies);
          set('dpi-chronic', rec.chronic_treatments);
          toast(`📋 Antécédents & profil de ${rec.patient_name} pré-remplis !`, 'info');
        }
      } else if (act === 'issue-cert') {
        issueCertificateAction();
      } else if (act === 'print-cert') {
        const cert = certificates.find((c) => String(c.id) === String(el.getAttribute('data-id')));
        if (cert) openSafePrintHtml(buildCertificateHtml(cert, getDoc()));
      } else if (act === 'pick-slot') {
        selectedSlotTime = el.getAttribute('data-time') || '09:00';
        renderDpiPanel(document.getElementById('dpanel-dpi'));
      } else if (act === 'book-slot') {
        bookSlotSafeAction();
      }
    });

    document.addEventListener('input', (e) => {
      const el = e.target.closest('[data-dpi-input]');
      if (!el) return;
      const act = el.getAttribute('data-dpi-input');
      if (act === 'bmi') {
        const out = document.getElementById('dpi-bmi-preview');
        const res = computeBmi(document.getElementById('dpi-v-weight')?.value, document.getElementById('dpi-v-height')?.value);
        if (out) out.textContent = res ? `⚖️ IMC calculé : ${res.bmi} kg/m² (${res.category})` : '';
      } else if (act === 'search-patient') {
        patientSearch = String(el.value || '').trim().toLowerCase();
        renderDpiPanel(document.getElementById('dpanel-dpi'));
      }
    });

    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-dpi-change="slot-date"]');
      if (!el) return;
      syncSlotsForDate(el.value).then(() => renderDpiPanel(document.getElementById('dpanel-dpi'))).catch(() => {});
    });
  }

  function mountDpiTab(host) {
    renderDpiPanel(host);
    syncAll().then(() => {
      const h = document.getElementById('dpanel-dpi');
      if (h && h.style.display !== 'none') renderDpiPanel(h);
    }).catch(() => {});
  }

  function cleanup() {
    dpiRecords = [];
    certificates = [];
    bookedSlots = [];
    patientSearch = '';
    const h = document.getElementById('dpanel-dpi');
    if (h) h.innerHTML = '';
  }

  window.PGDoctorDPI = {
    mountDpiTab,
    computeBmi,
    isSlotOccupied,
    buildCertificateHtml,
    cleanup
  };
})(window);
