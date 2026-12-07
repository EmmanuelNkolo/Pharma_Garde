/**
 * Pharma-Garde v31.0 — Module Mini-SIH Hôpital & Clinique Intégral
 * ──────────────────────────────────────────────────────────────────────────────
 * 1. Accueil, Admissions & Tri Urgences (P1 Vital → P4 Non urgent)
 * 2. Plan des Services & Lits en Temps Réel (`available`, `occupied`, `cleaning`, `reserved`, `maintenance`)
 * 3. DPI Hospitalier : Constantes Vitales (alertes cliniques auto), Plan de Soins Infirmiers
 *    & Compte-Rendu d'Hospitalisation (CRH) publié automatiquement au DMP Patient + PDF
 * 4. Pharmacie Hospitalière Interne (PUI) : Stock médicaments/consommables, dispensation nominative
 *    imputée au séjour, et liaison réapprovisionnement Grossistes Pharma-Garde
 * 5. Facturation Séjour, Prises en Charge (PEC), Acomptes & Quitus de Sortie officiel (`QUI-*`)
 *
 * Zéro `onclick`/`onchange` inline (100 % délégation `data-sih-*`).
 * Expose : window.PGHospitalSIH
 */
(function (window) {
  'use strict';

  const WARDS = ['Urgences', 'Médecine Interne', 'Pédiatrie', 'Maternité', 'Chirurgie', 'Réanimation', 'VIP / Cabine'];
  const INSURERS_CM = ['CNPS', 'Ascoma Santé', 'Activa Assurances', 'AXA Cameroun', 'Sanlam / Saham', 'Chanas Assurances', 'Allianz Cameroun', 'WTW / Gras Savoye', 'Mutuelle Entreprise'];

  let sihSubtab = 'adt'; // adt | beds | dpi | pui_billing
  let selectedAdmissionId = null;
  let beds = [];
  let admissions = [];
  let careEntries = [];
  let puiStock = [];
  let stayInvoices = [];
  let wholesalersList = [];
  let delegatedBound = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function sb() {
    return (window.supabase && typeof window.supabase.rpc === 'function') ? window.supabase : null;
  }

  function getFac() {
    return (window.FacilityApp && typeof window.FacilityApp.getCurrentFacility === 'function')
      ? window.FacilityApp.getCurrentFacility()
      : null;
  }

  function toast(msg, type) {
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'success');
      m.textContent = msg;
      t.classList.add('show');
      clearTimeout(t._sihTimer);
      t._sihTimer = setTimeout(() => t.classList.remove('show'), 3800);
    }
  }

  function fmtMoney(n) {
    return (Math.round(Number(n) || 0)).toLocaleString('fr-FR') + ' FCFA';
  }

  function fmtDateTime(iso) {
    const d = new Date(iso || Date.now());
    return isNaN(d) ? '—' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // ── Fonctions pures (unit-testables en sandbox Node) ──────────
  function evaluateVitalAlerts(v) {
    const alerts = [];
    if (!v) return alerts;
    const sys = Number(v.bp_systolic);
    const dia = Number(v.bp_diastolic);
    const hr = Number(v.heart_rate);
    const temp = Number(v.temperature);
    const spo2 = Number(v.spo2);
    if (Number.isFinite(spo2) && spo2 > 0 && spo2 < 92) alerts.push(`Hypoxémie critique (SpO₂ ${spo2}%)`);
    if (Number.isFinite(temp) && temp >= 39.0) alerts.push(`Hyperthermie sévère (${temp} °C)`);
    if (Number.isFinite(temp) && temp > 0 && temp < 35.5) alerts.push(`Hypothermie (${temp} °C)`);
    if ((Number.isFinite(sys) && sys >= 180) || (Number.isFinite(dia) && dia >= 110)) alerts.push(`Crise hypertensive (${sys}/${dia})`);
    if (Number.isFinite(sys) && sys > 0 && sys < 85) alerts.push(`Hypotension sévère (TAS ${sys})`);
    if (Number.isFinite(hr) && hr > 0 && (hr < 45 || hr > 130)) alerts.push(`Fréquence cardiaque anormale (${hr} bpm)`);
    return alerts;
  }

  function computeBedStats(bedList) {
    const list = Array.isArray(bedList) ? bedList : [];
    const total = list.length;
    const occupied = list.filter((b) => b.status === 'occupied').length;
    const available = list.filter((b) => b.status === 'available').length;
    const cleaning = list.filter((b) => b.status === 'cleaning').length;
    const reserved = list.filter((b) => b.status === 'reserved').length;
    const occupancyRate = total > 0 ? Math.round((occupied / total) * 100) : 0;
    return { total, occupied, available, cleaning, reserved, occupancyRate };
  }

  function openSafePrintHtml(html) {
    try {
      const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const w = window.open(url, '_blank');
      if (!w) {
        toast('Autorisez les fenêtres pop-up pour imprimer le document.', 'warning');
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
      toast('Erreur lors de la génération de l\'impression.', 'error');
    }
  }

  function buildCrhHtml(adm, entries, fac) {
    const f = fac || getFac() || { name: 'Hôpital / Clinique Pharma-Garde' };
    const vitals = (entries || []).filter((e) => e.entry_type === 'vitals').slice(0, 8);
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>CRH ${esc(adm.admission_code)}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:780px;margin:0 auto;padding:26px;color:#0f172a;font-size:13px;}
        h1{margin:0 0 4px;font-size:19px;color:#0f172a;}
        .box{background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px;margin:10px 0;}
        table{width:100%;border-collapse:collapse;margin-top:8px;font-size:12px;}
        th,td{padding:6px;border:1px solid #e2e8f0;text-align:left;}
        th{background:#f1f5f9;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-sih-print-crh" data-pg-print-btn="1" style="padding:8px 16px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Imprimer CRH officiel / PDF</button>
      </div>
      <h1>🏥 COMPTE-RENDU D'HOSPITALISATION (CRH)</h1>
      <div style="color:#475569;"><strong>${esc(f.name)}</strong> · ${esc(f.city || 'Cameroun')}${f.license_number ? ' · Agrément ' + esc(f.license_number) : ''} · Séjour <code>${esc(adm.admission_code)}</code></div>
      <div class="box">
        <strong>Patient :</strong> ${esc(adm.patient_name)} (${esc(adm.patient_sex || 'U')}${adm.patient_age ? ', ' + esc(adm.patient_age) + ' ans' : ''})${adm.patient_code ? ' · DMP <code>' + esc(adm.patient_code) + '</code>' : ''}<br>
        <strong>Service :</strong> ${esc(adm.ward_name)}${adm.bed_code ? ' · Lit ' + esc(adm.bed_code) : ''} · <strong>Tri :</strong> ${esc(adm.triage_level)}<br>
        <strong>Entrée :</strong> ${esc(fmtDateTime(adm.admitted_at))} · <strong>Sortie :</strong> ${esc(adm.discharged_at ? fmtDateTime(adm.discharged_at) : 'En cours')}<br>
        <strong>Médecin référent :</strong> ${esc(adm.attending_doctor || 'Médecin Hospitalier')}
      </div>
      <div class="box"><strong>Motif d'admission :</strong> ${esc(adm.chief_complaint)}<br><strong>Diagnostic de sortie :</strong> ${esc(adm.discharge_diagnosis || '—')}</div>
      <div class="box"><strong>Évolution &amp; Résumé clinique :</strong><br>${esc(adm.discharge_summary || '—')}</div>
      ${adm.discharge_instructions ? `<div class="box"><strong>Consignes &amp; Traitement de sortie :</strong><br>${esc(adm.discharge_instructions)}</div>` : ''}
      ${vitals.length > 0 ? `
        <h3>Relevé des Constantes Vitales</h3>
        <table><thead><tr><th>Date</th><th>TA (mmHg)</th><th>Pouls</th><th>T° (°C)</th><th>SpO₂</th><th>Glycémie</th><th>Agent</th></tr></thead>
        <tbody>${vitals.map((v) => `<tr><td>${esc(fmtDateTime(v.recorded_at))}</td><td>${v.bp_systolic || '—'}/${v.bp_diastolic || '—'}</td><td>${v.heart_rate || '—'}</td><td>${v.temperature || '—'}</td><td>${v.spo2 ? v.spo2 + '%' : '—'}</td><td>${v.glycemia || '—'}</td><td>${esc(v.recorded_by)}</td></tr>`).join('')}</tbody></table>
      ` : ''}
      <div style="margin-top:34px;display:flex;justify-content:space-between;color:#475569;font-size:12px;">
        <div>Cachet de l'Établissement</div>
        <div>Signature Médecin Hospitalier : ${esc(adm.attending_doctor || '')}</div>
      </div>
    </body></html>`;
  }

  function buildStayInvoiceHtml(inv, fac) {
    const f = fac || getFac() || { name: 'Hôpital / Clinique Pharma-Garde' };
    const lines = Array.isArray(inv.lines_json) ? inv.lines_json : [];
    const rem = Math.max(0, (Number(inv.patient_due_fcfa) || 0) - (Number(inv.paid_fcfa) || 0));
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Facture Séjour ${esc(inv.invoice_number)}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:740px;margin:0 auto;padding:26px;color:#0f172a;font-size:13px;}
        table{width:100%;border-collapse:collapse;margin:12px 0;}
        th,td{padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:left;}
        th{background:#f1f5f9;}
        .r{text-align:right;}
        .quitus{padding:12px;border-radius:8px;margin-top:14px;font-weight:800;border:2px solid ${inv.quitus_granted ? '#059669' : '#d97706'};background:${inv.quitus_granted ? '#ecfdf5' : '#fffbeb'};color:${inv.quitus_granted ? '#065f46' : '#92400e'};}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-sih-print-inv" data-pg-print-btn="1" style="padding:8px 16px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">Imprimer facture &amp; quitus</button>
      </div>
      <h1 style="margin:0 0 4px;font-size:19px;">💳 FACTURE DE SÉJOUR HOSPITALIER</h1>
      <div style="color:#475569;"><strong>${esc(f.name)}</strong> · ${esc(f.city || 'Cameroun')} · N° <code>${esc(inv.invoice_number)}</code></div>
      <div style="margin:10px 0;"><strong>Patient :</strong> ${esc(inv.patient_name)}${inv.insurer_name ? ' · PEC ' + esc(inv.insurer_name) + ' (' + Number(inv.coverage_rate || 0) + '%, N° ' + esc(inv.pec_number || '—') + ')' : ''}</div>
      <table>
        <thead><tr><th>Acte / Nuitée / PUI</th><th class="r">Qté</th><th class="r">P.U.</th><th class="r">Montant</th></tr></thead>
        <tbody>${lines.map((l) => `<tr><td>${esc(l.label)}</td><td class="r">${Number(l.qty || 1)}</td><td class="r">${fmtMoney(l.unit_price)}</td><td class="r">${fmtMoney(l.total)}</td></tr>`).join('')}</tbody>
        <tfoot>
          <tr><td colspan="3"><strong>Total Séjour</strong></td><td class="r"><strong>${fmtMoney(inv.subtotal_fcfa)}</strong></td></tr>
          ${Number(inv.insurance_part_fcfa) > 0 ? `<tr><td colspan="3">Part Assureur (${esc(inv.insurer_name)})</td><td class="r">- ${fmtMoney(inv.insurance_part_fcfa)}</td></tr>` : ''}
          <tr><td colspan="3"><strong>Net Patient</strong></td><td class="r"><strong>${fmtMoney(inv.patient_due_fcfa)}</strong></td></tr>
          <tr><td colspan="3">Total Versé</td><td class="r"><strong>${fmtMoney(inv.paid_fcfa)}</strong></td></tr>
          <tr><td colspan="3">Reste à régler</td><td class="r"><strong>${fmtMoney(rem)}</strong></td></tr>
        </tfoot>
      </table>
      <div class="quitus">
        ${inv.quitus_granted
          ? `✅ QUITUS DE SORTIE ACCORDÉ — Code officiel : ${esc(inv.quitus_code || 'QUI')} (le ${esc(fmtDateTime(inv.quitus_at))})`
          : `⏳ QUITUS DE SORTIE EN ATTENTE — Solde patient restant : ${fmtMoney(rem)}`}
      </div>
    </body></html>`;
  }

  // ── Synchronisation Supabase ──────────────────────────────────
  async function syncAll() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const [bRes, aRes, pRes, iRes, wRes] = await Promise.all([
      client.from('hospital_beds').select('*').eq('facility_id', fac.id).order('ward_name').order('bed_code'),
      client.from('hospital_admissions').select('*').eq('facility_id', fac.id).order('admitted_at', { ascending: false }).limit(80),
      client.from('hospital_pui_stock').select('*').eq('facility_id', fac.id).order('product_name').limit(200),
      client.from('hospital_stay_invoices').select('*').eq('facility_id', fac.id).order('created_at', { ascending: false }).limit(80),
      client.from('wholesalers').select('id, company_name, city, phone').eq('is_verified', true).limit(20)
    ]);
    if (!bRes.error && Array.isArray(bRes.data)) beds = bRes.data;
    if (!aRes.error && Array.isArray(aRes.data)) admissions = aRes.data;
    if (!pRes.error && Array.isArray(pRes.data)) puiStock = pRes.data;
    if (!iRes.error && Array.isArray(iRes.data)) stayInvoices = iRes.data;
    if (!wRes.error && Array.isArray(wRes.data)) wholesalersList = wRes.data;

    const activeAdm = admissions.find((a) => a.id === selectedAdmissionId) || admissions.find((a) => a.status !== 'discharged') || admissions[0] || null;
    if (activeAdm) {
      selectedAdmissionId = activeAdm.id;
      const cRes = await client.from('hospital_vitals_and_care').select('*').eq('admission_id', activeAdm.id).order('recorded_at', { ascending: false }).limit(60);
      if (!cRes.error && Array.isArray(cRes.data)) careEntries = cRes.data;
    } else {
      careEntries = [];
    }
  }

  async function syncCareForSelected() {
    const client = sb();
    if (!client || !selectedAdmissionId) { careEntries = []; return; }
    const { data, error } = await client.from('hospital_vitals_and_care').select('*').eq('admission_id', selectedAdmissionId).order('recorded_at', { ascending: false }).limit(60);
    if (!error && Array.isArray(data)) careEntries = data;
  }

  // ── Actions Métier SIH ────────────────────────────────────────
  async function addBedAction() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const ward = document.getElementById('sih-bed-ward')?.value || WARDS[0];
    const code = (document.getElementById('sih-bed-code')?.value || '').trim().toUpperCase();
    const rate = Math.max(0, parseInt(document.getElementById('sih-bed-rate')?.value, 10) || 15000);
    const cat = (document.getElementById('sih-bed-cat')?.value || 'Standard').trim();
    if (!code) { toast('⚠️ Indiquez un code lit (ex: MED-01).', 'error'); return; }

    const { data: uData } = await client.auth.getUser();
    const uid = uData && uData.user ? uData.user.id : null;
    const { error } = await client.from('hospital_beds').insert([{
      facility_id: fac.id, facility_user_id: uid, ward_name: ward,
      bed_code: code, room_category: cat, daily_rate_fcfa: rate, status: 'available'
    }]);
    if (error) { toast('❌ ' + error.message, 'error'); return; }
    toast(`✅ Lit ${code} ajouté au service ${ward}.`, 'success');
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function admitPatientAction() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const patName = (document.getElementById('sih-adm-name')?.value || '').trim();
    const complaint = (document.getElementById('sih-adm-complaint')?.value || '').trim();
    if (!patName || !complaint) { toast('⚠️ Nom du patient et motif d\'admission requis.', 'error'); return; }

    const { data, error } = await client.rpc('hospital_admit_patient', {
      p_payload: {
        patient_name: patName,
        patient_code: (document.getElementById('sih-adm-patcode')?.value || '').trim().toUpperCase(),
        patient_phone: (document.getElementById('sih-adm-phone')?.value || '').trim(),
        patient_age: document.getElementById('sih-adm-age')?.value || null,
        patient_sex: document.getElementById('sih-adm-sex')?.value || 'U',
        companion_name: (document.getElementById('sih-adm-comp')?.value || '').trim(),
        triage_level: document.getElementById('sih-adm-triage')?.value || 'P3',
        ward_name: document.getElementById('sih-adm-ward')?.value || 'Urgences',
        bed_id: document.getElementById('sih-adm-bed')?.value || null,
        chief_complaint: complaint,
        attending_doctor: (document.getElementById('sih-adm-doc')?.value || '').trim() || (fac.director_name || 'Médecin de Garde')
      }
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Admission refusée'), 'error');
      return;
    }
    selectedAdmissionId = data.admission.id;
    toast(`✅ Admission ${data.admission.admission_code} créée & facture ${data.invoice.invoice_number} ouverte !`, 'success');
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function saveVitalsOrCareAction(entryType) {
    const client = sb();
    const fac = getFac();
    if (!client || !fac || !selectedAdmissionId) { toast('⚠️ Sélectionnez un patient hospitalisé.', 'error'); return; }
    const { data: uData } = await client.auth.getUser();
    const uid = uData && uData.user ? uData.user.id : null;

    if (entryType === 'vitals') {
      const payload = {
        facility_id: fac.id, facility_user_id: uid, admission_id: selectedAdmissionId, entry_type: 'vitals',
        bp_systolic: parseInt(document.getElementById('sih-v-sys')?.value, 10) || null,
        bp_diastolic: parseInt(document.getElementById('sih-v-dia')?.value, 10) || null,
        heart_rate: parseInt(document.getElementById('sih-v-hr')?.value, 10) || null,
        temperature: parseFloat(document.getElementById('sih-v-temp')?.value) || null,
        spo2: parseInt(document.getElementById('sih-v-spo2')?.value, 10) || null,
        glycemia: parseFloat(document.getElementById('sih-v-gly')?.value) || null,
        recorded_by: (document.getElementById('sih-v-by')?.value || '').trim() || 'Infirmier de Garde',
        notes: (document.getElementById('sih-v-notes')?.value || '').trim() || null
      };
      const alerts = evaluateVitalAlerts(payload);
      const { error } = await client.from('hospital_vitals_and_care').insert([payload]);
      if (error) { toast('❌ ' + error.message, 'error'); return; }
      toast(alerts.length > 0 ? '🚨 Constantes enregistrées — ALERTE : ' + alerts.join(' · ') : '✅ Constantes vitales enregistrées.', alerts.length > 0 ? 'error' : 'success');
    } else {
      const title = (document.getElementById('sih-care-title')?.value || '').trim();
      if (!title) { toast('⚠️ Précisez le soin infirmier administré.', 'error'); return; }
      const { error } = await client.from('hospital_vitals_and_care').insert([{
        facility_id: fac.id, facility_user_id: uid, admission_id: selectedAdmissionId, entry_type: 'nursing_task',
        task_title: title, task_status: 'done',
        notes: (document.getElementById('sih-care-notes')?.value || '').trim() || null,
        recorded_by: (document.getElementById('sih-v-by')?.value || '').trim() || 'Infirmier de Garde'
      }]);
      if (error) { toast('❌ ' + error.message, 'error'); return; }
      toast('✅ Soin infirmier tracé dans le DPI.', 'success');
    }
    await syncCareForSelected();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function dischargePatientAction(forceWithoutQuitus) {
    const client = sb();
    const fac = getFac();
    if (!client || !fac || !selectedAdmissionId) return;
    const diag = (document.getElementById('sih-crh-diag')?.value || '').trim();
    const sum = (document.getElementById('sih-crh-summary')?.value || '').trim();
    const inst = (document.getElementById('sih-crh-inst')?.value || '').trim();
    const doc = (document.getElementById('sih-crh-doc')?.value || '').trim() || (fac.director_name || 'Médecin Hospitalier');
    if (!diag || !sum) { toast('⚠️ Renseignez le diagnostic et le résumé CRH.', 'error'); return; }

    const { data, error } = await client.rpc('hospital_discharge_patient', {
      p_admission_id: selectedAdmissionId,
      p_diagnosis: diag,
      p_summary: sum,
      p_instructions: inst || null,
      p_doctor_name: doc,
      p_force_without_quitus: !!forceWithoutQuitus
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Sortie refusée'), 'error');
      return;
    }
    toast(data.dmp_delivered
      ? '✅ Sortie validée, lit passé en « À désinfecter » et CRH déposé au DMP Patient !'
      : '✅ Sortie validée et lit passé en « À désinfecter » !', 'success');
    openSafePrintHtml(buildCrhHtml(data.admission, careEntries, fac));
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function addPuiItemAction() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const name = (document.getElementById('sih-pui-name')?.value || '').trim();
    const qty = Math.max(0, parseInt(document.getElementById('sih-pui-qty')?.value, 10) || 0);
    const price = Math.max(0, parseInt(document.getElementById('sih-pui-price')?.value, 10) || 0);
    if (!name) { toast('⚠️ Nom du médicament/consommable requis.', 'error'); return; }
    const { data: uData } = await client.auth.getUser();
    const uid = uData && uData.user ? uData.user.id : null;
    const { error } = await client.from('hospital_pui_stock').insert([{
      facility_id: fac.id, facility_user_id: uid, product_name: name,
      category: document.getElementById('sih-pui-cat')?.value || 'Médicament',
      batch_no: (document.getElementById('sih-pui-batch')?.value || '').trim() || null,
      quantity: qty,
      min_threshold: Math.max(1, parseInt(document.getElementById('sih-pui-min')?.value, 10) || 10),
      unit_price_fcfa: price
    }]);
    if (error) { toast('❌ ' + error.message, 'error'); return; }
    toast(`✅ Article PUI « ${name} » enregistré.`, 'success');
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function dispensePuiAction(puiId) {
    const client = sb();
    const fac = getFac();
    const admId = document.getElementById('sih-pui-adm-select')?.value || selectedAdmissionId;
    if (!client || !fac || !admId) { toast('⚠️ Sélectionnez un patient hospitalisé à imputer.', 'error'); return; }
    const qtyInp = document.querySelector(`.sih-pui-dqty[data-id="${puiId}"]`);
    const qty = Math.max(1, parseInt(qtyInp && qtyInp.value, 10) || 1);
    const { data, error } = await client.rpc('hospital_dispense_pui', {
      p_pui_id: puiId, p_admission_id: admId, p_qty: qty, p_operator: 'Pharmacien PUI'
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Dispensation PUI refusée'), 'error');
      return;
    }
    toast('✅ Dispensation PUI enregistrée & imputée sur la facture séjour !', 'success');
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  async function recordStayPaymentAction(invId) {
    const client = sb();
    const fac = getFac();
    if (!client || !fac || !invId) return;
    const amt = Math.max(0, parseInt(document.getElementById('sih-pay-amt-' + invId)?.value, 10) || 0);
    const method = document.getElementById('sih-pay-meth-' + invId)?.value || 'cash';
    const ins = (document.getElementById('sih-pay-ins-' + invId)?.value || '').trim();
    const cov = parseInt(document.getElementById('sih-pay-cov-' + invId)?.value, 10);
    const pec = (document.getElementById('sih-pay-pec-' + invId)?.value || '').trim();
    const actLbl = (document.getElementById('sih-pay-actlbl-' + invId)?.value || '').trim();
    const actPrice = Math.max(0, parseInt(document.getElementById('sih-pay-actpx-' + invId)?.value, 10) || 0);

    const { data, error } = await client.rpc('hospital_record_stay_payment', {
      p_invoice_id: invId,
      p_amount_fcfa: amt,
      p_method: method,
      p_insurer: ins || null,
      p_pec: pec || null,
      p_coverage: Number.isFinite(cov) ? cov : null,
      p_extra_line: actLbl ? { label: actLbl, qty: 1, unit_price: actPrice, category: 'act' } : null
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Erreur encaissement séjour'), 'error');
      return;
    }
    toast(data.quitus_granted ? `✅ Facture soldée — QUITUS DE SORTIE ${data.quitus_code} accordé !` : '✅ Facture séjour mise à jour.', 'success');
    await syncAll();
    renderSihPanel(document.getElementById('fpanel-sih'), fac);
  }

  // ── Rendu Principal Mini-SIH ──────────────────────────────────
  function renderSihPanel(host, fac) {
    if (!host || !fac) return;
    bindDelegation();
    const bStats = computeBedStats(beds);
    const activeAdmissions = admissions.filter((a) => a.status !== 'discharged');
    const triageOrder = { P1: 1, P2: 2, P3: 3, P4: 4 };
    const sortedActive = activeAdmissions.slice().sort((a, b) => (triageOrder[a.triage_level] || 9) - (triageOrder[b.triage_level] || 9));
    const selAdm = admissions.find((a) => a.id === selectedAdmissionId) || sortedActive[0] || null;
    if (selAdm) selectedAdmissionId = selAdm.id;
    const availBeds = beds.filter((b) => b.status === 'available' || b.status === 'reserved');
    const lowPui = puiStock.filter((p) => Number(p.quantity || 0) <= Number(p.min_threshold || 10));

    const triMeta = {
      P1: { lbl: '🚨 P1 VITAL', bg: 'rgba(239,68,68,0.2)', col: '#f87171', bd: 'rgba(239,68,68,0.55)' },
      P2: { lbl: '🟠 P2 URGENT', bg: 'rgba(249,115,22,0.18)', col: '#fb923c', bd: 'rgba(249,115,22,0.5)' },
      P3: { lbl: '🟡 P3 MODÉRÉ', bg: 'rgba(251,191,36,0.16)', col: '#fbbf24', bd: 'rgba(251,191,36,0.45)' },
      P4: { lbl: '🟢 P4 STANDARD', bg: 'rgba(16,185,129,0.16)', col: '#34d399', bd: 'rgba(16,185,129,0.4)' }
    };

    const bedStatusMeta = {
      available: { lbl: '🟢 Libre', col: '#34d399', bg: 'rgba(16,185,129,0.12)' },
      occupied: { lbl: '🔴 Occupé', col: '#f87171', bg: 'rgba(239,68,68,0.14)' },
      cleaning: { lbl: '🧹 À désinfecter', col: '#fbbf24', bg: 'rgba(245,158,11,0.14)' },
      reserved: { lbl: '🔵 Réservé', col: '#38bdf8', bg: 'rgba(56,189,248,0.14)' },
      maintenance: { lbl: '🛠️ Hors service', col: '#94a3b8', bg: 'rgba(148,163,184,0.14)' }
    };

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; margin-bottom:14px;">
        <div class="pharm-card" style="text-align:center; padding:10px;"><div style="font-size:10px;color:#94a3b8;font-weight:800;">HOSPITALISÉS / TRI</div><div style="font-size:22px;font-weight:900;color:#38bdf8;">${activeAdmissions.length}</div></div>
        <div class="pharm-card" style="text-align:center; padding:10px;"><div style="font-size:10px;color:#94a3b8;font-weight:800;">TAUX OCCUPATION LITS</div><div style="font-size:22px;font-weight:900;color:${bStats.occupancyRate >= 85 ? '#f87171' : '#34d399'};">${bStats.occupancyRate}% <small style="font-size:12px;">(${bStats.occupied}/${bStats.total})</small></div></div>
        <div class="pharm-card" style="text-align:center; padding:10px;"><div style="font-size:10px;color:#94a3b8;font-weight:800;">LITS LIBRES / NETTOYAGE</div><div style="font-size:22px;font-weight:900;color:#fbbf24;">${bStats.available} / ${bStats.cleaning}</div></div>
        <div class="pharm-card" style="text-align:center; padding:10px;"><div style="font-size:10px;color:#94a3b8;font-weight:800;">ALERTES STOCK PUI</div><div style="font-size:22px;font-weight:900;color:${lowPui.length > 0 ? '#f87171' : '#34d399'};">${lowPui.length}</div></div>
      </div>

      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">
        <button type="button" class="btn btn--sm ${sihSubtab === 'adt' ? 'btn--primary' : 'btn--secondary'}" data-sih-action="subtab" data-tab="adt">🚑 Admissions &amp; Urgences P1→P4 (${activeAdmissions.length})</button>
        <button type="button" class="btn btn--sm ${sihSubtab === 'beds' ? 'btn--primary' : 'btn--secondary'}" data-sih-action="subtab" data-tab="beds">🛏️ Plan des Lits (${bStats.total})</button>
        <button type="button" class="btn btn--sm ${sihSubtab === 'dpi' ? 'btn--primary' : 'btn--secondary'}" data-sih-action="subtab" data-tab="dpi">📋 DPI, Constantes &amp; CRH → DMP</button>
        <button type="button" class="btn btn--sm ${sihSubtab === 'pui_billing' ? 'btn--primary' : 'btn--secondary'}" data-sih-action="subtab" data-tab="pui_billing">💊 PUI &amp; Facturation Séjour / Quitus</button>
        <button type="button" class="btn btn--sm btn--secondary" data-sih-action="refresh" style="margin-left:auto;">🔄 Actualiser SIH</button>
      </div>

      ${sihSubtab === 'adt' ? `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1.15fr; gap:16px;">
          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#38bdf8;">🚑 Accueil, Admission &amp; Tri Urgences</h3>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <input type="text" id="sih-adm-name" class="form-input" placeholder="Nom complet Patient *">
              <input type="text" id="sih-adm-patcode" class="form-input" placeholder="Code DMP PG-PAT-* (opt.)" style="text-transform:uppercase;font-family:monospace;">
            </div>
            <div style="display:grid; grid-template-columns:1.2fr 0.6fr 0.6fr; gap:8px; margin-bottom:8px;">
              <input type="tel" id="sih-adm-phone" class="form-input" placeholder="Téléphone">
              <select id="sih-adm-sex" class="form-input form-select"><option value="M">M</option><option value="F">F</option><option value="U">N/P</option></select>
              <input type="number" id="sih-adm-age" class="form-input" placeholder="Âge">
            </div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <select id="sih-adm-triage" class="form-input form-select">
                <option value="P1">🚨 P1 — Urgence Vitale (Rouge)</option>
                <option value="P2">🟠 P2 — Très Urgent (Orange)</option>
                <option value="P3" selected>🟡 P3 — Modéré (Jaune)</option>
                <option value="P4">🟢 P4 — Consultation / Programmé (Vert)</option>
              </select>
              <select id="sih-adm-ward" class="form-input form-select">${WARDS.map((w) => `<option value="${esc(w)}">${esc(w)}</option>`).join('')}</select>
            </div>
            <div class="form-group" style="margin-bottom:8px;">
              <label class="form-label" for="sih-adm-bed">Affectation Lit Temps Réel (optionnel en tri urgences)</label>
              <select id="sih-adm-bed" class="form-input form-select">
                <option value="">— File Tri Urgences (sans lit affecté) —</option>
                ${availBeds.map((b) => `<option value="${esc(b.id)}">${esc(b.ward_name)} · Lit ${esc(b.bed_code)} (${fmtMoney(b.daily_rate_fcfa)}/nuit)</option>`).join('')}
              </select>
            </div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <input type="text" id="sih-adm-doc" class="form-input" placeholder="Médecin référent" value="${esc(fac.director_name || '')}">
              <input type="text" id="sih-adm-comp" class="form-input" placeholder="Accompagnant / Proche">
            </div>
            <textarea id="sih-adm-complaint" class="form-input" rows="2" placeholder="Motif d'admission / Symptômes d'accueil *" style="margin-bottom:10px;"></textarea>
            <button type="button" class="btn btn--primary btn--block" data-sih-action="admit-patient" style="background:linear-gradient(135deg,#0ea5e9,#10b981); font-weight:800;">
              ✅ Enregistrer Admission &amp; Ouvrir Dossier Séjour
            </button>
          </div>

          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#fbbf24;">🚨 File Active Urgences &amp; Hospitalisations (${sortedActive.length})</h3>
            ${sortedActive.length === 0
              ? '<div style="text-align:center; padding:26px; color:#94a3b8; font-size:12.5px;">Aucun patient actuellement admis.</div>'
              : `<div style="display:flex; flex-direction:column; gap:8px; max-height:520px; overflow-y:auto;">
                  ${sortedActive.map((a) => {
                    const tm = triMeta[a.triage_level] || triMeta.P3;
                    return `
                      <div style="padding:11px; border-radius:11px; background:${tm.bg}; border:1px solid ${tm.bd}; font-size:12px;">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                          <span style="font-weight:900; color:${tm.col};">${tm.lbl} · <code>${esc(a.admission_code)}</code></span>
                          <span style="color:#cbd5e1; font-weight:700;">${esc(a.ward_name)}${a.bed_code ? ' · Lit ' + esc(a.bed_code) : ' (Tri)'}</span>
                        </div>
                        <div style="font-size:13.5px; font-weight:800; color:#fff;">👤 ${esc(a.patient_name)} ${a.patient_age ? '(' + esc(a.patient_age) + ' ans)' : ''}</div>
                        <div style="color:#e2e8f0; margin:3px 0 8px;">${esc(a.chief_complaint)} · ${a.discharge_quitus_ok ? '<strong style="color:#34d399;">✅ Quitus Caisse OK</strong>' : '<span style="color:#fbbf24;">⏳ Quitus en attente</span>'}</div>
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                          <button type="button" class="btn btn--sm btn--primary" data-sih-action="open-dpi" data-id="${esc(a.id)}">📋 Ouvrir DPI &amp; Constantes</button>
                          <button type="button" class="btn btn--sm btn--secondary" data-sih-action="subtab" data-tab="pui_billing">💊 PUI / Facture</button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>`}
          </div>
        </div>
      ` : sihSubtab === 'beds' ? `
        <div class="pharm-card" style="margin-bottom:14px;">
          <h4 style="margin:0 0 8px; font-size:14px; font-weight:800; color:#34d399;">➕ Configurer un Lit dans un Service</h4>
          <div style="display:grid; grid-template-columns:1.2fr 0.8fr 0.8fr 0.8fr auto; gap:8px; flex-wrap:wrap;">
            <select id="sih-bed-ward" class="form-input form-select">${WARDS.map((w) => `<option value="${esc(w)}">${esc(w)}</option>`).join('')}</select>
            <input type="text" id="sih-bed-code" class="form-input" placeholder="Code Lit (ex: MED-01)" style="text-transform:uppercase;">
            <input type="text" id="sih-bed-cat" class="form-input" value="Standard" placeholder="Standing">
            <input type="number" id="sih-bed-rate" class="form-input" value="15000" min="0" placeholder="Tarif/nuit F">
            <button type="button" class="btn btn--primary btn--sm" data-sih-action="add-bed">➕ Ajouter Lit</button>
          </div>
        </div>
        <div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(230px,1fr)); gap:10px;">
          ${beds.length === 0
            ? '<div class="pharm-card" style="grid-column:1/-1; text-align:center; color:#94a3b8; padding:26px;">Aucun lit configuré. Ajoutez les lits de vos services ci-dessus.</div>'
            : beds.map((b) => {
                const bm = bedStatusMeta[b.status] || bedStatusMeta.available;
                return `
                  <div class="pharm-card" style="background:${bm.bg}; border-color:${bm.col}; padding:12px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">
                      <strong style="font-size:15px; color:#fff;">🛏️ ${esc(b.bed_code)}</strong>
                      <span style="font-size:11px; font-weight:800; color:${bm.col};">${bm.lbl}</span>
                    </div>
                    <div style="font-size:12px; color:#cbd5e1; margin-bottom:8px;">${esc(b.ward_name)} · ${esc(b.room_category)} · <strong>${fmtMoney(b.daily_rate_fcfa)}/nuit</strong></div>
                    <div style="display:flex; gap:4px; flex-wrap:wrap;">
                      ${b.status !== 'available' ? `<button type="button" class="btn btn--sm btn--secondary" data-sih-action="bed-status" data-id="${esc(b.id)}" data-status="available" style="font-size:10.5px;">🟢 Libre</button>` : ''}
                      ${b.status !== 'cleaning' ? `<button type="button" class="btn btn--sm btn--secondary" data-sih-action="bed-status" data-id="${esc(b.id)}" data-status="cleaning" style="font-size:10.5px;">🧹 Nettoyer</button>` : ''}
                      ${b.status !== 'reserved' && b.status !== 'occupied' ? `<button type="button" class="btn btn--sm btn--secondary" data-sih-action="bed-status" data-id="${esc(b.id)}" data-status="reserved" style="font-size:10.5px;">🔵 Réserver</button>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
        </div>
      ` : sihSubtab === 'dpi' ? `
        <div class="pharm-card" style="margin-bottom:14px;">
          <label class="form-label" for="sih-dpi-adm-select">Dossier Patient Hospitalisé Sélectionné</label>
          <select id="sih-dpi-adm-select" class="form-input form-select" data-sih-change="select-adm">
            ${admissions.length === 0 ? '<option value="">Aucun dossier</option>' : admissions.map((a) => `<option value="${esc(a.id)}" ${selAdm && selAdm.id === a.id ? 'selected' : ''}>${esc(a.admission_code)} — ${esc(a.patient_name)} (${esc(a.ward_name)}${a.bed_code ? ' · ' + esc(a.bed_code) : ''}) [${esc(a.status)}]</option>`).join('')}
          </select>
        </div>
        ${!selAdm ? '<div class="pharm-card" style="text-align:center;color:#94a3b8;padding:24px;">Admettez un patient pour ouvrir son DPI hospitalier.</div>' : `
          <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:14px;">
            <div class="pharm-card">
              <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#38bdf8;">🩺 Feuille de Constantes Vitales &amp; Soins Infirmiers</h4>
              <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; margin-bottom:8px;">
                <input type="number" id="sih-v-sys" class="form-input" placeholder="TA Sys (120)">
                <input type="number" id="sih-v-dia" class="form-input" placeholder="TA Dia (80)">
                <input type="number" id="sih-v-hr" class="form-input" placeholder="Pouls (bpm)">
                <input type="number" step="0.1" id="sih-v-temp" class="form-input" placeholder="T° (37.2)">
                <input type="number" id="sih-v-spo2" class="form-input" placeholder="SpO₂ (%)">
                <input type="number" step="0.01" id="sih-v-gly" class="form-input" placeholder="Glycémie g/L">
              </div>
              <div class="pa-grid-2" style="margin-bottom:8px;">
                <input type="text" id="sih-v-by" class="form-input" value="Infirmier de Garde" placeholder="Infirmier / Médecin">
                <input type="text" id="sih-v-notes" class="form-input" placeholder="Observation constantes">
              </div>
              <button type="button" class="btn btn--primary btn--sm btn--block" data-sih-action="save-vitals" style="margin-bottom:12px;">➕ Enregistrer Constantes Vitales</button>

              <div style="border-top:1px solid rgba(148,163,184,0.2); padding-top:10px;">
                <div style="font-size:12px; font-weight:800; color:#34d399; margin-bottom:6px;">💉 Plan de Soins Infirmiers (Acte / Administration)</div>
                <input type="text" id="sih-care-title" class="form-input" placeholder="Ex : Perfusion Artésunate 60mg IV + Pansement" style="margin-bottom:6px;">
                <input type="text" id="sih-care-notes" class="form-input" placeholder="Tolérance / Remarque soin" style="margin-bottom:8px;">
                <button type="button" class="btn btn--secondary btn--sm btn--block" data-sih-action="save-care">✅ Valider Soin Infirmier</button>
              </div>
            </div>

            <div class="pharm-card">
              <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#c4b5fd;">🏥 Sortie Hospitalière &amp; Compte-Rendu (CRH → DMP)</h4>
              ${selAdm.status === 'discharged' ? `
                <div style="padding:10px; border-radius:10px; background:rgba(16,185,129,0.12); border:1px solid rgba(52,211,153,0.4); font-size:12px; margin-bottom:10px;">
                  <strong>✅ Patient sorti le ${esc(fmtDateTime(selAdm.discharged_at))}</strong><br>
                  Diagnostic : ${esc(selAdm.discharge_diagnosis || '—')}
                </div>
                <button type="button" class="btn btn--primary btn--block" data-sih-action="print-crh">🖨️ Réimprimer CRH Officiel (PDF)</button>
              ` : `
                <div style="font-size:12px; margin-bottom:8px; color:${selAdm.discharge_quitus_ok ? '#34d399' : '#fbbf24'};">
                  ${selAdm.discharge_quitus_ok ? '✅ Quitus de caisse validé — prêt pour sortie.' : '⚠️ Quitus de caisse non encore soldé (onglet PUI & Facturation).'}
                </div>
                <input type="text" id="sih-crh-diag" class="form-input" placeholder="Diagnostic principal de sortie *" style="margin-bottom:8px;">
                <textarea id="sih-crh-summary" class="form-input" rows="3" placeholder="Résumé clinique d'hospitalisation (CRH) *" style="margin-bottom:8px;"></textarea>
                <input type="text" id="sih-crh-inst" class="form-input" placeholder="Consignes / Suivi de sortie" style="margin-bottom:8px;">
                <input type="text" id="sih-crh-doc" class="form-input" value="${esc(selAdm.attending_doctor || fac.director_name || '')}" placeholder="Médecin signataire" style="margin-bottom:10px;">
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button type="button" class="btn btn--primary btn--sm" data-sih-action="discharge" data-force="0" style="flex:1; background:linear-gradient(135deg,#10b981,#059669); font-weight:800;">✅ Valider Sortie &amp; CRH → DMP</button>
                  ${!selAdm.discharge_quitus_ok ? `<button type="button" class="btn btn--secondary btn--sm" data-sih-action="discharge" data-force="1" title="Sortie exceptionnelle autorisée par la direction">⚠️ Forcer sans quitus</button>` : ''}
                </div>
              `}
            </div>
          </div>

          <div class="pharm-card">
            <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#fbbf24;">📜 Chronologie Constantes &amp; Soins (${careEntries.length})</h4>
            ${careEntries.length === 0
              ? '<div style="text-align:center; padding:16px; color:#94a3b8; font-size:12px;">Aucune constante ou soin enregistré sur ce séjour.</div>'
              : `<div style="display:flex; flex-direction:column; gap:6px; max-height:300px; overflow-y:auto;">
                  ${careEntries.map((c) => {
                    const vAlerts = c.entry_type === 'vitals' ? evaluateVitalAlerts(c) : [];
                    return `
                      <div style="padding:8px 10px; border-radius:9px; background:rgba(15,23,42,0.72); border:1px solid ${vAlerts.length > 0 ? 'rgba(239,68,68,0.55)' : 'rgba(148,163,184,0.2)'}; font-size:12px;">
                        <div style="display:flex; justify-content:space-between; gap:6px;">
                          <strong style="color:${c.entry_type === 'vitals' ? '#38bdf8' : '#34d399'};">${c.entry_type === 'vitals' ? '🩺 Constantes Vitales' : '💉 ' + esc(c.task_title)}</strong>
                          <span style="color:#94a3b8; font-size:11px;">${esc(fmtDateTime(c.recorded_at))} · ${esc(c.recorded_by)}</span>
                        </div>
                        ${c.entry_type === 'vitals' ? `<div style="color:#fff; margin-top:3px;">TA ${c.bp_systolic || '—'}/${c.bp_diastolic || '—'} · Pouls ${c.heart_rate || '—'} · T° ${c.temperature || '—'}°C · SpO₂ ${c.spo2 || '—'}% · Glyc ${c.glycemia || '—'}</div>` : ''}
                        ${vAlerts.length > 0 ? `<div style="color:#fca5a5; font-weight:800; margin-top:2px;">🚨 ${esc(vAlerts.join(' · '))}</div>` : ''}
                        ${c.notes ? `<div style="color:#cbd5e1; font-size:11.5px; margin-top:2px;">${esc(c.notes)}</div>` : ''}
                      </div>
                    `;
                  }).join('')}
                </div>`}
          </div>
        `}
      ` : `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1.05fr; gap:14px;">
          <div class="pharm-card">
            <h4 style="margin:0 0 8px; font-size:14.5px; font-weight:800; color:#34d399;">💊 Pharmacie Hospitalière Interne (PUI)</h4>
            <div style="display:grid; grid-template-columns:1.3fr 0.7fr 0.7fr; gap:6px; margin-bottom:6px;">
              <input type="text" id="sih-pui-name" class="form-input" placeholder="Médicament / Consommable">
              <input type="number" id="sih-pui-qty" class="form-input" placeholder="Qté" value="20" min="0">
              <input type="number" id="sih-pui-price" class="form-input" placeholder="Prix F" value="1500" min="0">
            </div>
            <div style="display:grid; grid-template-columns:1fr 0.8fr 0.6fr auto; gap:6px; margin-bottom:10px;">
              <select id="sih-pui-cat" class="form-input form-select" style="font-size:12px;"><option>Médicament</option><option>Consommable</option><option>Perfusion / Soluté</option><option>Kit Chirurgie</option></select>
              <input type="text" id="sih-pui-batch" class="form-input" placeholder="N° Lot" style="font-size:12px;">
              <input type="number" id="sih-pui-min" class="form-input" value="10" min="1" title="Seuil min" style="font-size:12px;">
              <button type="button" class="btn btn--primary btn--sm" data-sih-action="add-pui">➕</button>
            </div>
            <div class="form-group" style="margin-bottom:8px;">
              <label class="form-label" for="sih-pui-adm-select">Patient hospitalisé à imputer (Dispensation nominative)</label>
              <select id="sih-pui-adm-select" class="form-input form-select" style="font-size:12px;">
                ${activeAdmissions.length === 0 ? '<option value="">Aucun patient admis</option>' : activeAdmissions.map((a) => `<option value="${esc(a.id)}" ${selAdm && selAdm.id === a.id ? 'selected' : ''}>${esc(a.patient_name)} (${esc(a.ward_name)}${a.bed_code ? ' · ' + esc(a.bed_code) : ''})</option>`).join('')}
              </select>
            </div>
            ${puiStock.length === 0
              ? '<div style="text-align:center; padding:16px; color:#94a3b8; font-size:12px;">Stock PUI vide. Ajoutez vos médicaments et consommables ci-dessus.</div>'
              : `<div style="display:flex; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto; margin-bottom:10px;">
                  ${puiStock.map((p) => {
                    const isLow = Number(p.quantity || 0) <= Number(p.min_threshold || 10);
                    return `
                      <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; padding:8px 10px; border-radius:9px; background:rgba(15,23,42,0.72); border:1px solid ${isLow ? 'rgba(239,68,68,0.5)' : 'rgba(148,163,184,0.2)'}; font-size:12px;">
                        <div><strong style="color:#fff;">${esc(p.product_name)}</strong> <span style="color:${isLow ? '#f87171' : '#34d399'}; font-weight:800;">(${Number(p.quantity || 0)} u)</span><div style="font-size:11px; color:#94a3b8;">${esc(p.category)} · ${fmtMoney(p.unit_price_fcfa)}/u</div></div>
                        <div style="display:flex; gap:4px; align-items:center;">
                          <input type="number" class="form-input sih-pui-dqty" data-id="${esc(p.id)}" value="1" min="1" style="width:54px; min-height:28px; padding:2px 6px; font-size:12px;">
                          <button type="button" class="btn btn--sm btn--primary" data-sih-action="dispense-pui" data-id="${esc(p.id)}" ${activeAdmissions.length === 0 ? 'disabled' : ''}>Imput.</button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>`}
            ${wholesalersList.length > 0 ? `
              <div style="padding:9px; border-radius:9px; background:rgba(251,191,36,0.08); border:1px solid rgba(251,191,36,0.35); font-size:11.5px;">
                <strong style="color:#fbbf24;">🏭 Réapprovisionnement PUI auprès des Grossistes Vérifiés :</strong>
                <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
                  ${wholesalersList.slice(0, 4).map((w) => `<button type="button" class="btn btn--sm btn--secondary" data-sih-action="chat-wholesaler" data-wh-id="${esc(w.id)}" data-wh-name="${esc(w.company_name)}" style="font-size:11px;">💬 ${esc(w.company_name)}</button>`).join('')}
                </div>
              </div>
            ` : ''}
          </div>

          <div class="pharm-card">
            <h4 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#fbbf24;">💳 Facturation Séjour, PEC &amp; Quitus de Sortie (${stayInvoices.length})</h4>
            ${stayInvoices.length === 0
              ? '<div style="text-align:center; padding:22px; color:#94a3b8; font-size:12.5px;">Aucune facture séjour en cours.</div>'
              : `<div style="display:flex; flex-direction:column; gap:10px; max-height:520px; overflow-y:auto;">
                  ${stayInvoices.slice(0, 12).map((inv) => {
                    const rem = Math.max(0, (Number(inv.patient_due_fcfa) || 0) - (Number(inv.paid_fcfa) || 0));
                    return `
                      <div style="padding:11px; border-radius:11px; background:rgba(15,23,42,0.75); border:1px solid ${inv.quitus_granted ? 'rgba(52,211,153,0.45)' : 'rgba(251,191,36,0.4)'}; font-size:12px;">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
                          <strong style="color:#fbbf24; font-family:monospace;">${esc(inv.invoice_number)}</strong>
                          <span style="font-weight:900; color:${inv.quitus_granted ? '#34d399' : '#fbbf24'};">${inv.quitus_granted ? '✅ QUITUS ' + esc(inv.quitus_code || '') : '⏳ Reste ' + fmtMoney(rem)}</span>
                        </div>
                        <div style="font-weight:800; color:#fff; margin-top:2px;">👤 ${esc(inv.patient_name)} · Total ${fmtMoney(inv.subtotal_fcfa)} · Versé <strong style="color:#34d399;">${fmtMoney(inv.paid_fcfa)}</strong></div>
                        <div style="display:grid; grid-template-columns:1.2fr 0.8fr; gap:5px; margin-top:7px;">
                          <input type="text" id="sih-pay-actlbl-${esc(inv.id)}" class="form-input" placeholder="+ Acte / Nuitée (opt.)" style="font-size:11.5px; min-height:32px;">
                          <input type="number" id="sih-pay-actpx-${esc(inv.id)}" class="form-input" placeholder="Prix acte F" min="0" style="font-size:11.5px; min-height:32px;">
                        </div>
                        <div style="display:grid; grid-template-columns:1fr 0.6fr 0.9fr; gap:5px; margin-top:5px;">
                          <select id="sih-pay-ins-${esc(inv.id)}" class="form-input form-select" style="font-size:11px; min-height:32px;"><option value="">PEC Assurance</option>${INSURERS_CM.map((i) => `<option value="${esc(i)}" ${inv.insurer_name === i ? 'selected' : ''}>${esc(i)}</option>`).join('')}</select>
                          <input type="number" id="sih-pay-cov-${esc(inv.id)}" class="form-input" value="${Number(inv.coverage_rate || 0)}" min="0" max="100" placeholder="%" style="font-size:11px; min-height:32px;">
                          <input type="text" id="sih-pay-pec-${esc(inv.id)}" class="form-input" value="${esc(inv.pec_number || '')}" placeholder="N° PEC" style="font-size:11px; min-height:32px;">
                        </div>
                        <div style="display:grid; grid-template-columns:1fr 1fr auto auto; gap:5px; margin-top:6px;">
                          <input type="number" id="sih-pay-amt-${esc(inv.id)}" class="form-input" value="${rem}" min="0" placeholder="Acompte F" style="font-size:11.5px; min-height:32px;">
                          <select id="sih-pay-meth-${esc(inv.id)}" class="form-input form-select" style="font-size:11px; min-height:32px;"><option value="cash">Espèces</option><option value="momo">MTN MoMo</option><option value="om">Orange Money</option><option value="card">TPE</option></select>
                          <button type="button" class="btn btn--sm btn--primary" data-sih-action="record-stay-pay" data-id="${esc(inv.id)}">💳 Valider</button>
                          <button type="button" class="btn btn--sm btn--secondary" data-sih-action="print-stay-inv" data-id="${esc(inv.id)}">🖨️</button>
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>`}
          </div>
        </div>
      `}
    `;
  }

  function bindDelegation() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-sih-action]');
      if (!el) return;
      const act = el.getAttribute('data-sih-action');
      if (act === 'subtab') {
        sihSubtab = el.getAttribute('data-tab') || 'adt';
        renderSihPanel(document.getElementById('fpanel-sih'), getFac());
      } else if (act === 'refresh') {
        syncAll().then(() => renderSihPanel(document.getElementById('fpanel-sih'), getFac())).catch(() => {});
      } else if (act === 'admit-patient') {
        admitPatientAction();
      } else if (act === 'open-dpi') {
        selectedAdmissionId = el.getAttribute('data-id');
        sihSubtab = 'dpi';
        syncCareForSelected().then(() => renderSihPanel(document.getElementById('fpanel-sih'), getFac())).catch(() => {});
      } else if (act === 'add-bed') {
        addBedAction();
      } else if (act === 'bed-status') {
        const client = sb();
        if (client) {
          client.rpc('hospital_update_bed_status', { p_bed_id: el.getAttribute('data-id'), p_status: el.getAttribute('data-status') })
            .then(() => syncAll())
            .then(() => renderSihPanel(document.getElementById('fpanel-sih'), getFac()))
            .catch(() => {});
        }
      } else if (act === 'save-vitals') {
        saveVitalsOrCareAction('vitals');
      } else if (act === 'save-care') {
        saveVitalsOrCareAction('nursing_task');
      } else if (act === 'discharge') {
        dischargePatientAction(el.getAttribute('data-force') === '1');
      } else if (act === 'print-crh') {
        const adm = admissions.find((a) => a.id === selectedAdmissionId);
        if (adm) openSafePrintHtml(buildCrhHtml(adm, careEntries, getFac()));
      } else if (act === 'add-pui') {
        addPuiItemAction();
      } else if (act === 'dispense-pui') {
        dispensePuiAction(el.getAttribute('data-id'));
      } else if (act === 'record-stay-pay') {
        recordStayPaymentAction(el.getAttribute('data-id'));
      } else if (act === 'print-stay-inv') {
        const inv = stayInvoices.find((i) => String(i.id) === String(el.getAttribute('data-id')));
        if (inv) openSafePrintHtml(buildStayInvoiceHtml(inv, getFac()));
      } else if (act === 'chat-wholesaler') {
        if (window.PGMessaging && typeof window.PGMessaging.openThread === 'function') {
          window.PGMessaging.openThread({
            contextType: 'direct_pro',
            contextRef: 'PUI-' + (getFac()?.id || 'HOP'),
            title: 'Réappro PUI — ' + (el.getAttribute('data-wh-name') || 'Grossiste'),
            myRole: 'facility',
            peerRole: 'wholesaler',
            peerActorId: el.getAttribute('data-wh-id') || '',
            peerName: el.getAttribute('data-wh-name') || 'Grossiste',
            quickReplies: ['Bonjour, notre pharmacie hospitalière (PUI) souhaite commander des solutés/médicaments en urgence.']
          });
        }
      }
    });

    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-sih-change="select-adm"]');
      if (!el) return;
      selectedAdmissionId = el.value;
      syncCareForSelected().then(() => renderSihPanel(document.getElementById('fpanel-sih'), getFac())).catch(() => {});
    });
  }

  function mountSihTab(host, fac) {
    renderSihPanel(host, fac);
    syncAll().then(() => {
      const h = document.getElementById('fpanel-sih');
      if (h && h.style.display !== 'none') renderSihPanel(h, fac);
    }).catch(() => {});
  }

  function cleanup() {
    selectedAdmissionId = null;
    beds = [];
    admissions = [];
    careEntries = [];
    puiStock = [];
    stayInvoices = [];
    const h = document.getElementById('fpanel-sih');
    if (h) h.innerHTML = '';
  }

  window.PGHospitalSIH = {
    mountSihTab,
    evaluateVitalAlerts,
    computeBedStats,
    buildCrhHtml,
    buildStayInvoiceHtml,
    cleanup
  };
})(window);
