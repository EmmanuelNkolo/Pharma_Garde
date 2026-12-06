/**
 * Pharma-Garde v30.0 — Module SIL Laboratoire Complet (Pré-Analytique, Validation 2N & Caisse)
 * ──────────────────────────────────────────────────────────────────────────────────────────
 * 1. Pré-Analytique (`lab_specimens`) :
 *    - Enregistrement dossiers de prélèvement (tubes EDTA/Sec/Citrate/Héparine/Stérile, jeûne, domicile)
 *    - Génération locale 100 % hors-ligne de code-barres Code-39 SVG (`ECH-2026-XXXXXX`)
 *    - Impression d'étiquettes tubes (50×25 mm) via Blob URL sécurisé + suivi chaîne échantillon
 * 2. Validation Biologique à 2 Niveaux (`lab_analysis_orders` + `lab_validate_stage`) :
 *    - Niveau 1 : Validation Technique paillasse (technicien de laboratoire)
 *    - Niveau 2 : Validation Biologique signée (biologiste responsable) + code vérification `VER-*`
 *    - Compte-rendu officiel multi-paramètres imprimable/PDF avec double signature & code-barres
 * 3. Caisse, Facturation & Reçus Patients (`lab_invoices` + `lab_create_invoice`) :
 *    - Sélection examens catalogue établissement + tiers-payant CNPS / mutuelles
 *    - Encaissement (Espèces, MTN MoMo, Orange Money, TPE) + reçu officiel `FAC-LAB-*` + export CSV
 *
 * Zéro `onclick`/`onchange` inline (100 % délégation `data-sil-*`).
 * Expose : window.PGLabSIL
 */
(function (window) {
  'use strict';

  const CODE39_MAP = {
    '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn',
    '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw',
    '8': 'wnnwnnwnn', '9': 'nnwwnnwnn', 'A': 'wnnnnwnnw', 'B': 'nnwnnwnnw',
    'C': 'wnwnnwnnn', 'D': 'nnnnwwnnw', 'E': 'wnnnwwnnn', 'F': 'nnwnwwnnn',
    'G': 'nnnnnwwnw', 'H': 'wnnnnwwnn', 'I': 'nnwnnwwnn', 'J': 'nnnnwwwnn',
    'K': 'wnnnnnnww', 'L': 'nnwnnnnww', 'M': 'wnwnnnnwn', 'N': 'nnnnwnnww',
    'O': 'wnnnwnnwn', 'P': 'nnwnwnnwn', 'Q': 'nnnnnnwww', 'R': 'wnnnnnwwn',
    'S': 'nnwnnnwwn', 'T': 'nnnnwnwwn', 'U': 'wwnnnnnnw', 'V': 'nwwnnnnnw',
    'W': 'wwwnnnnnn', 'X': 'nwnnwnnnw', 'Y': 'wwnnwnnnn', 'Z': 'nwwnwnnnn',
    '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '*': 'nwnnwnwnn'
  };

  const TUBE_TYPES = [
    'EDTA (Mauve — Hématologie / NFS)',
    'Sec / Gel (Rouge/Jaune — Biochimie / Sérologie)',
    'Citrate (Bleu — Coagulation / TP-TCA)',
    'Héparine (Vert — Ionogramme / Gaz)',
    'Fluorure (Gris — Glycémie)',
    'Flacon stérile (ECBU / Selles / Crachats)',
    'Frottis / Lame (Parasitologie / Cytologie)'
  ];

  const INSURERS_CM = [
    'CNPS', 'Ascoma Santé', 'Activa Assurances', 'AXA Cameroun',
    'Sanlam / Saham', 'Chanas Assurances', 'Allianz Cameroun',
    'WTW / Gras Savoye', 'Zenithe Insurance', 'Mutuelle Entreprise'
  ];

  let silSubtab = 'specimens'; // specimens | validation
  let specimens = [];
  let cloudOrders = [];
  let invoices = [];
  let invoiceCart = [];
  let delegatedBound = false;
  let submittingSpec = false;
  let submittingInv = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function csvSafeCell(v) {
    let s = String(v == null ? '' : v).replace(/\r?\n/g, ' ');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    if (/[",;]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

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
      clearTimeout(t._silTimer);
      t._silTimer = setTimeout(() => t.classList.remove('show'), 3800);
    }
  }

  function fmtMoney(n) {
    return (Math.round(Number(n) || 0)).toLocaleString('fr-FR') + ' FCFA';
  }

  function fmtDateTime(iso) {
    const d = new Date(iso || Date.now());
    return isNaN(d) ? '—' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  // ── Générateur local Code-39 SVG (100 % hors-ligne, zéro API tiers) ──
  function buildCode39Svg(rawCode, opts) {
    const o = opts || {};
    const clean = String(rawCode || 'ECH-0000').toUpperCase().replace(/[^0-9A-Z\-. ]/g, '').slice(0, 28) || 'ECH-0000';
    const full = '*' + clean + '*';
    const narrow = Number(o.narrow) || 2;
    const wide = narrow * 2.5;
    const height = Number(o.height) || 44;
    const showLabel = o.showLabel !== false;
    let x = 10;
    const rects = [];

    for (let i = 0; i < full.length; i++) {
      const pattern = CODE39_MAP[full[i]] || CODE39_MAP['-'];
      for (let j = 0; j < pattern.length; j++) {
        const w = pattern[j] === 'w' ? wide : narrow;
        if (j % 2 === 0) {
          rects.push(`<rect x="${x.toFixed(1)}" y="4" width="${w.toFixed(1)}" height="${height}" fill="#0f172a"/>`);
        }
        x += w;
      }
      x += narrow; // inter-character gap
    }
    const totalW = Math.ceil(x + 10);
    const totalH = height + (showLabel ? 22 : 8);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="100%" style="max-width:${Math.min(totalW, 280)}px;height:auto;background:#ffffff;border-radius:6px;display:block;">` +
      `<rect x="0" y="0" width="${totalW}" height="${totalH}" fill="#ffffff"/>` +
      rects.join('') +
      (showLabel ? `<text x="${(totalW / 2).toFixed(1)}" y="${height + 18}" text-anchor="middle" font-family="monospace" font-size="12" font-weight="700" fill="#0f172a">${esc(clean)}</text>` : '') +
      '</svg>';
  }

  function computeInvoiceTotals(items, insurerName, coverageRate, paidInput) {
    let subtotal = 0;
    (items || []).forEach((it) => {
      subtotal += Math.max(1, parseInt(it.qty, 10) || 1) * Math.max(0, Math.round(Number(it.unit_price) || 0));
    });
    const hasIns = !!(insurerName && String(insurerName).trim());
    const cov = hasIns ? Math.min(100, Math.max(0, parseInt(coverageRate, 10) || 0)) : 0;
    const insPart = hasIns && cov > 0 ? Math.round((subtotal * cov) / 100) : 0;
    const patDue = Math.max(0, subtotal - insPart);
    const paid = paidInput != null && paidInput !== '' ? Math.max(0, Math.round(Number(paidInput) || 0)) : patDue;
    const balance = Math.max(0, patDue - paid);
    return { subtotal, cov, insPart, patDue, paid, balance };
  }

  function openSafePrintHtml(htmlContent) {
    try {
      const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const w = window.open(url, '_blank', 'noopener,noreferrer');
      if (!w) toast('⚠️ Autorisez les pop-ups pour imprimer le document.', 'warning');
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
    } catch (e) {
      toast('❌ Erreur lors de la génération d\'impression.', 'error');
    }
  }

  function downloadCsvFile(filename, headers, rows) {
    const lines = [headers.map(csvSafeCell).join(';')];
    (rows || []).forEach((r) => lines.push(r.map(csvSafeCell).join(';')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 10000);
  }

  function buildTubeLabelsHtml(spec, fac) {
    const f = fac || getFac() || { name: 'Laboratoire Pharma-Garde' };
    const count = Math.min(Math.max(Number(spec.tube_count) || 1, 1), 10);
    const bc = buildCode39Svg(spec.specimen_code, { narrow: 1.8, height: 38 });
    const labels = [];
    for (let i = 1; i <= count; i++) {
      labels.push(`
        <div class="label">
          <div class="top"><strong>${esc(f.name)}</strong><span>Tube ${i}/${count}</span></div>
          <div class="pat">${esc(spec.patient_name)} (${esc(spec.patient_sex || 'U')}${spec.patient_age ? ', ' + esc(spec.patient_age) + ' ans' : ''})</div>
          <div class="meta">${esc(spec.tube_type)} · ${esc(fmtDateTime(spec.collected_at))}</div>
          <div class="bc">${bc}</div>
          <div class="ex">${esc(spec.requested_exams)}</div>
        </div>
      `);
    }
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Étiquettes ${esc(spec.specimen_code)}</title>
      <style>
        body{font-family:Arial,sans-serif;padding:16px;color:#0f172a;background:#f8fafc;}
        .wrap{display:flex;flex-wrap:wrap;gap:12px;}
        .label{width:280px;background:#fff;border:1.5px solid #0f172a;border-radius:8px;padding:10px;page-break-inside:avoid;}
        .top{display:flex;justify-content:space-between;font-size:10px;color:#334155;margin-bottom:3px;}
        .pat{font-weight:800;font-size:12.5px;margin-bottom:2px;}
        .meta{font-size:10px;color:#475569;margin-bottom:6px;}
        .bc{margin:4px 0;}
        .ex{font-size:10px;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
        @media print{.noprint{display:none!important;} body{background:#fff;padding:0;}}
      </style></head><body>
      <div class="noprint" style="margin-bottom:14px;">
        <button type="button" id="pg-sil-print-lbl" style="padding:8px 16px;background:#6d28d9;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer ${count} étiquette(s) code-barres</button>
      </div>
      <script>document.getElementById('pg-sil-print-lbl')?.addEventListener('click',function(){window.print();});</script>
      <div class="wrap">${labels.join('')}</div>
    </body></html>`;
  }

  function buildMultiParamReportHtml(ord, fac) {
    const f = fac || getFac() || { name: 'Laboratoire d\'Analyses Médicales' };
    const params = Array.isArray(ord.parameters_json) ? ord.parameters_json : [];
    const bc = buildCode39Svg(ord.verification_code || ord.order_code, { narrow: 1.6, height: 36 });
    const flagLbl = { normal: 'Normal', low: 'BAS', high: 'ÉLEVÉ', critical: 'CRITIQUE' };
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Compte-Rendu ${esc(ord.order_code)}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:780px;margin:0 auto;padding:24px;color:#0f172a;font-size:13px;}
        .hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #4c1d95;padding-bottom:10px;margin-bottom:14px;}
        .patbox{display:grid;grid-template-columns:1fr 1fr;gap:10px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:12px;margin-bottom:14px;}
        table{width:100%;border-collapse:collapse;margin-bottom:14px;}
        th,td{padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:left;}
        th{background:#f1f5f9;}
        .crit{color:#dc2626;font-weight:900;}
        .abn{color:#d97706;font-weight:800;}
        .ok{color:#047857;font-weight:700;}
        .sig{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:16px;padding-top:12px;border-top:1px dashed #94a3b8;font-size:12px;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-sil-print-rep" style="padding:8px 16px;background:#6d28d9;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer / Enregistrer PDF Officiel</button>
      </div>
      <script>document.getElementById('pg-sil-print-rep')?.addEventListener('click',function(){window.print();});</script>
      <div class="hdr">
        <div>
          <h1 style="margin:0;font-size:19px;color:#4c1d95;">🔬 ${esc(f.name)}</h1>
          <div style="color:#475569;font-size:12px;">${esc(f.address || '')} ${esc(f.city || 'Cameroun')}${f.license_number ? ' · Agrément MINSANTE ' + esc(f.license_number) : ''}</div>
          <div style="font-size:12px;margin-top:4px;"><strong>COMPTE-RENDU D'ANALYSES MÉDICALES</strong> · Réf. <code>${esc(ord.order_code)}</code></div>
        </div>
        <div style="width:190px;">${bc}</div>
      </div>
      <div class="patbox">
        <div><strong>Patient :</strong> ${esc(ord.patient_name)}<br><strong>DMP :</strong> <code>${esc(ord.patient_code || 'Non renseigné')}</code>${ord.specimen_code ? '<br><strong>Échantillon :</strong> <code>' + esc(ord.specimen_code) + '</code>' : ''}</div>
        <div><strong>Examen :</strong> ${esc(ord.exam_name)}<br><strong>Date dossier :</strong> ${esc(fmtDateTime(ord.created_at))}${ord.prescribing_doctor_name ? '<br><strong>Prescripteur :</strong> ' + esc(ord.prescribing_doctor_name) : ''}</div>
      </div>
      <table>
        <thead><tr><th>Paramètre</th><th>Résultat</th><th>Unité</th><th>Valeurs de Référence</th><th>Interprétation</th></tr></thead>
        <tbody>
          ${params.map((p) => {
            const fl = String(p.flag || 'normal').toLowerCase();
            const cls = fl === 'critical' ? 'crit' : (fl === 'high' || fl === 'low' ? 'abn' : 'ok');
            return `<tr><td><strong>${esc(p.name)}</strong></td><td class="${cls}">${esc(p.value)}</td><td>${esc(p.unit || '—')}</td><td>${esc(p.ref_range || '—')}</td><td class="${cls}">${esc(flagLbl[fl] || 'Normal')}</td></tr>`;
          }).join('')}
        </tbody>
      </table>
      ${ord.conclusion ? `<div style="background:#f5f3ff;border:1px solid #c4b5fd;border-radius:8px;padding:10px;"><strong>Conclusion Biologiste :</strong> ${esc(ord.conclusion)}</div>` : ''}
      <div class="sig">
        <div><strong>Validation Technique (Niveau 1) :</strong><br>${esc(ord.tech_validator_name || '—')}<br><span style="color:#64748b;">${ord.tech_validated_at ? esc(fmtDateTime(ord.tech_validated_at)) : 'Validation directe biologiste'}</span></div>
        <div><strong>Validation Biologique Signée (Niveau 2) :</strong><br>${esc(ord.bio_validator_name || ord.validator_name || 'Biologiste Responsable')}<br><span style="color:#64748b;">${esc(fmtDateTime(ord.bio_validated_at || ord.published_at || ord.updated_at))} · Code ${esc(ord.verification_code || 'SIL')}</span></div>
      </div>
    </body></html>`;
  }

  function buildLabInvoiceHtml(inv, fac) {
    const f = fac || getFac() || { name: 'Laboratoire Pharma-Garde' };
    const items = Array.isArray(inv.items_json) ? inv.items_json : [];
    const bc = buildCode39Svg(inv.invoice_number, { narrow: 1.5, height: 34 });
    const payLbl = { cash: 'Espèces FCFA', momo: 'MTN MoMo', om: 'Orange Money', card: 'Carte / TPE', insurance_only: 'Tiers-Payant 100%' };
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Reçu ${esc(inv.invoice_number)}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:700px;margin:0 auto;padding:24px;color:#0f172a;font-size:13px;}
        .hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #059669;padding-bottom:10px;margin-bottom:14px;}
        table{width:100%;border-collapse:collapse;margin:10px 0;}
        th,td{padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:left;}
        th{background:#f1f5f9;}
        .r{text-align:right;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-sil-print-inv" style="padding:8px 16px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer Reçu / Facture</button>
      </div>
      <script>document.getElementById('pg-sil-print-inv')?.addEventListener('click',function(){window.print();});</script>
      <div class="hdr">
        <div>
          <h1 style="margin:0;font-size:19px;color:#065f46;">🧾 REÇU &amp; FACTURE LABORATOIRE</h1>
          <div><strong>${esc(f.name)}</strong> · ${esc(f.city || 'Cameroun')}</div>
          <div style="color:#475569;font-size:12px;">N° <code>${esc(inv.invoice_number)}</code> · ${esc(fmtDateTime(inv.created_at))}</div>
        </div>
        <div style="width:180px;">${bc}</div>
      </div>
      <div style="margin-bottom:10px;">
        <strong>Patient :</strong> ${esc(inv.patient_name)}${inv.patient_code ? ' · DMP <code>' + esc(inv.patient_code) + '</code>' : ''}${inv.specimen_code ? ' · Échantillon <code>' + esc(inv.specimen_code) + '</code>' : ''}
        ${inv.insurer_name ? `<br><strong>Tiers-Payant :</strong> ${esc(inv.insurer_name)} (${Number(inv.coverage_rate || 0)}%)${inv.pec_number ? ' · PEC ' + esc(inv.pec_number) : ''}` : ''}
      </div>
      <table>
        <thead><tr><th>Acte / Examen</th><th class="r">Qté</th><th class="r">P.U.</th><th class="r">Montant</th></tr></thead>
        <tbody>
          ${items.map((it) => `<tr><td>${esc(it.name)}</td><td class="r">${Number(it.qty || 1)}</td><td class="r">${fmtMoney(it.unit_price)}</td><td class="r">${fmtMoney(it.line_total)}</td></tr>`).join('')}
        </tbody>
        <tfoot>
          <tr><td colspan="3"><strong>Total Brut</strong></td><td class="r"><strong>${fmtMoney(inv.subtotal_fcfa)}</strong></td></tr>
          ${Number(inv.insurance_part_fcfa) > 0 ? `<tr><td colspan="3">Prise en charge ${esc(inv.insurer_name)}</td><td class="r">- ${fmtMoney(inv.insurance_part_fcfa)}</td></tr>` : ''}
          <tr style="background:#ecfdf5;"><td colspan="3"><strong>NET À PAYER PATIENT</strong></td><td class="r"><strong>${fmtMoney(inv.patient_due_fcfa)}</strong></td></tr>
          <tr><td colspan="3">Réglé (${esc(payLbl[inv.payment_method] || inv.payment_method)}) · Statut : <strong>${esc(inv.payment_status === 'paid' ? 'SOLDÉ' : inv.payment_status === 'partial' ? 'ACOMPTE PARTIEL' : 'IMPAYÉ')}</strong></td><td class="r"><strong>${fmtMoney(inv.paid_fcfa)}</strong></td></tr>
        </tfoot>
      </table>
      <div style="margin-top:24px;color:#64748b;font-size:12px;">Caissier : ${esc(inv.cashier_name || 'Accueil')} · Pharma-Garde SIL Cameroun</div>
    </body></html>`;
  }

  // ── Synchronisation Supabase ──────────────────────────────────
  async function syncSpecimensAndOrders() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const [spRes, ordRes] = await Promise.all([
      client.from('lab_specimens').select('*').eq('facility_id', fac.id).order('created_at', { ascending: false }).limit(80),
      client.from('lab_analysis_orders').select('*').eq('facility_id', fac.id).order('created_at', { ascending: false }).limit(80)
    ]);
    if (!spRes.error && Array.isArray(spRes.data)) specimens = spRes.data;
    if (!ordRes.error && Array.isArray(ordRes.data)) cloudOrders = ordRes.data;
  }

  async function syncInvoices() {
    const client = sb();
    const fac = getFac();
    if (!client || !fac) return;
    const { data, error } = await client.from('lab_invoices').select('*').eq('facility_id', fac.id).order('created_at', { ascending: false }).limit(80);
    if (!error && Array.isArray(data)) invoices = data;
  }

  // ── Actions Métier SIL ────────────────────────────────────────
  async function registerSpecimenAction() {
    if (submittingSpec) return;
    const client = sb();
    if (!client) { toast('❌ Connexion Supabase requise.', 'error'); return; }
    const patName = (document.getElementById('sil-spec-patname')?.value || '').trim();
    const exams = (document.getElementById('sil-spec-exams')?.value || '').trim();
    if (!patName || !exams) { toast('⚠️ Renseignez le nom du patient et les examens demandés.', 'error'); return; }

    submittingSpec = true;
    const btn = document.getElementById('sil-spec-submit');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Génération code-barres...'; }
    try {
      const { data, error } = await client.rpc('lab_register_specimen', {
        p_payload: {
          patient_name: patName,
          patient_code: (document.getElementById('sil-spec-patcode')?.value || '').trim().toUpperCase(),
          patient_phone: (document.getElementById('sil-spec-phone')?.value || '').trim(),
          patient_sex: document.getElementById('sil-spec-sex')?.value || 'U',
          patient_age: document.getElementById('sil-spec-age')?.value || null,
          requested_exams: exams,
          tube_type: document.getElementById('sil-spec-tube')?.value || TUBE_TYPES[0],
          tube_count: parseInt(document.getElementById('sil-spec-count')?.value, 10) || 1,
          fasting_respected: !!document.getElementById('sil-spec-fasting')?.checked,
          collection_mode: document.getElementById('sil-spec-mode')?.value || 'on_site',
          collector_name: (document.getElementById('sil-spec-collector')?.value || '').trim() || 'Préleveur Labo',
          notes: (document.getElementById('sil-spec-notes')?.value || '').trim()
        }
      });
      if (error || !data || !data.ok) throw new Error((data && data.error) || (error && error.message) || 'Erreur enregistrement prélèvement');
      toast(`✅ Prélèvement ${data.specimen.specimen_code} enregistré ! Étiquette code-barres prête.`, 'success');
      await syncSpecimensAndOrders();
      renderSilPanel(document.getElementById('fpanel-sil'), getFac());
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur serveur'), 'error');
    } finally {
      submittingSpec = false;
      if (btn) { btn.disabled = false; btn.textContent = '✅ Enregistrer Prélèvement & Générer Code-Barres'; }
    }
  }

  async function updateSpecimenStatusAction(specId, status) {
    const client = sb();
    if (!client || !specId) return;
    const { data, error } = await client.rpc('lab_update_specimen_status', {
      p_specimen_id: specId,
      p_status: status,
      p_reason: status === 'rejected' ? 'Tube hémolysé / volume insuffisant' : null
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Mise à jour refusée'), 'error');
      return;
    }
    toast(`✅ Statut échantillon ${data.specimen.specimen_code} mis à jour.`, 'success');
    await syncSpecimensAndOrders();
    renderSilPanel(document.getElementById('fpanel-sil'), getFac());
  }

  async function validateOrderStageAction(orderId, stage) {
    const client = sb();
    const fac = getFac();
    if (!client || !fac || !orderId) return;
    const valInp = document.getElementById(stage === 'tech_validated' ? 'sil-tech-validator' : 'sil-bio-validator');
    const validatorName = (valInp && valInp.value.trim()) || (stage === 'tech_validated' ? 'Technicien Paillasse' : (fac.director_name || 'Dr Biologiste'));

    const { data, error } = await client.rpc('lab_validate_stage', {
      p_order_id: orderId,
      p_stage: stage,
      p_validator_name: validatorName,
      p_conclusion: null,
      p_parameters: null
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Validation refusée'), 'error');
      return;
    }
    const labels = {
      tech_validated: '🔬 Validation Technique (Niveau 1) enregistrée ! Prêt pour signature biologiste.',
      bio_validated: `✍️ Validation Biologique (Niveau 2) signée ! Code ${data.verification_code || ''}`,
      published: `🔔 Validation N2 signée & Compte-rendu publié au DMP + Médecin (${data.verification_code || ''}) !`
    };
    toast(labels[stage] || '✅ Validé !', 'success');
    await syncSpecimensAndOrders();
    renderSilPanel(document.getElementById('fpanel-sil'), fac);
  }

  async function createInvoiceAction() {
    if (submittingInv) return;
    const client = sb();
    const fac = getFac();
    if (!client || !fac) { toast('❌ Connexion Supabase requise.', 'error'); return; }
    const patName = (document.getElementById('sil-inv-patname')?.value || '').trim();
    if (!patName) { toast('⚠️ Renseignez le nom du patient.', 'error'); return; }
    if (invoiceCart.length === 0) { toast('⚠️ Ajoutez au moins un examen à facturer.', 'error'); return; }

    const insName = (document.getElementById('sil-inv-insurer')?.value || '').trim();
    const covRate = parseInt(document.getElementById('sil-inv-covrate')?.value, 10) || 0;
    const paidRaw = document.getElementById('sil-inv-paid')?.value;
    const totals = computeInvoiceTotals(invoiceCart, insName, covRate, paidRaw);

    submittingInv = true;
    const btn = document.getElementById('sil-inv-submit');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Émission reçu...'; }
    try {
      const { data, error } = await client.rpc('lab_create_invoice', {
        p_payload: {
          patient_name: patName,
          patient_code: (document.getElementById('sil-inv-patcode')?.value || '').trim().toUpperCase(),
          patient_phone: (document.getElementById('sil-inv-phone')?.value || '').trim(),
          specimen_code: (document.getElementById('sil-inv-spec')?.value || '').trim().toUpperCase(),
          insurer_name: insName || null,
          pec_number: (document.getElementById('sil-inv-pec')?.value || '').trim(),
          coverage_rate: totals.cov,
          payment_method: document.getElementById('sil-inv-paymethod')?.value || 'cash',
          paid_fcfa: totals.paid,
          cashier_name: (document.getElementById('sil-inv-cashier')?.value || '').trim() || 'Accueil / Caisse',
          items: invoiceCart
        }
      });
      if (error || !data || !data.ok) throw new Error((data && data.error) || (error && error.message) || 'Facturation refusée');
      invoiceCart = [];
      toast(`✅ Reçu ${data.invoice.invoice_number} émis (${fmtMoney(data.invoice.paid_fcfa)}) !`, 'success');
      openSafePrintHtml(buildLabInvoiceHtml(data.invoice, fac));
      await syncInvoices();
      renderBillingPanel(document.getElementById('fpanel-billing'), fac);
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur facturation'), 'error');
    } finally {
      submittingInv = false;
      if (btn) { btn.disabled = false; btn.textContent = '✅ Encaisser & Émettre Reçu Patient'; }
    }
  }

  // ── Rendu Onglet SIL (Prélèvements + Validation 2 Niveaux) ────
  function renderSilPanel(host, fac) {
    if (!host || !fac) return;
    bindDelegation();
    const n1Pending = cloudOrders.filter((o) => !o.validation_stage || o.validation_stage === 'draft');
    const n2Pending = cloudOrders.filter((o) => o.validation_stage === 'tech_validated');
    const doneOrders = cloudOrders.filter((o) => o.validation_stage === 'bio_validated' || o.validation_stage === 'published');
    const isVerified = fac.verification_status === 'verified';

    const stMeta = {
      registered: { lbl: '📝 Enregistré', col: '#94a3b8' },
      collected: { lbl: '🩸 Prélevé', col: '#fbbf24' },
      received_bench: { lbl: '🧪 Paillasse', col: '#38bdf8' },
      in_analysis: { lbl: '⚙️ En analyse', col: '#c4b5fd' },
      archived: { lbl: '✅ Archivé', col: '#34d399' },
      rejected: { lbl: '❌ Rejeté', col: '#f87171' }
    };

    host.innerHTML = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:14px;">
        <button type="button" class="btn btn--sm ${silSubtab === 'specimens' ? 'btn--primary' : 'btn--secondary'}" data-sil-action="switch-subtab" data-subtab="specimens">
          🩸 Pré-Analytique &amp; Tubes Code-Barres (${specimens.length})
        </button>
        <button type="button" class="btn btn--sm ${silSubtab === 'validation' ? 'btn--primary' : 'btn--secondary'}" data-sil-action="switch-subtab" data-subtab="validation">
          ✅ Validation Biologique 2 Niveaux (N1: ${n1Pending.length} · N2: ${n2Pending.length})
        </button>
        <button type="button" class="btn btn--sm btn--secondary" data-sil-action="refresh-sil" style="margin-left:auto;">🔄 Actualiser SIL</button>
      </div>

      ${silSubtab === 'specimens' ? `
        <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1.1fr; gap:16px;">
          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#c4b5fd;">🩸 Enregistrer un Dossier de Prélèvement</h3>
            <p style="font-size:12px; color:#94a3b8; margin-bottom:12px;">Génère instantanément un numéro d'échantillon unique (<code>ECH-YYYY-XXXXXX</code>) et une étiquette code-barres Code-39 100 % locale.</p>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <div class="form-group"><label class="form-label" for="sil-spec-patname">Nom complet Patient *</label><input type="text" id="sil-spec-patname" class="form-input" placeholder="Ex : Paul Biya Ndjock"></div>
              <div class="form-group"><label class="form-label" for="sil-spec-patcode">Code Carnet DMP (opt.)</label><input type="text" id="sil-spec-patcode" class="form-input" placeholder="PG-PAT-XXXXXX" style="text-transform:uppercase;font-family:monospace;"></div>
            </div>
            <div style="display:grid; grid-template-columns:1.2fr 0.6fr 0.6fr; gap:8px; margin-bottom:8px;">
              <div class="form-group"><label class="form-label" for="sil-spec-phone">Téléphone</label><input type="tel" id="sil-spec-phone" class="form-input" placeholder="6XX XXX XXX"></div>
              <div class="form-group"><label class="form-label" for="sil-spec-sex">Sexe</label><select id="sil-spec-sex" class="form-input form-select"><option value="M">M</option><option value="F">F</option><option value="U">N/P</option></select></div>
              <div class="form-group"><label class="form-label" for="sil-spec-age">Âge</label><input type="number" id="sil-spec-age" class="form-input" min="0" max="125" placeholder="Ans"></div>
            </div>
            <div class="form-group" style="margin-bottom:8px;">
              <label class="form-label" for="sil-spec-exams">Examens / Analyses prescrits *</label>
              <input type="text" id="sil-spec-exams" class="form-input" placeholder="Ex : NFS, Glycémie à jeun, Goutte Épaisse, Créatinine">
            </div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <div class="form-group"><label class="form-label" for="sil-spec-tube">Type de Tube / Flacon</label><select id="sil-spec-tube" class="form-input form-select">${TUBE_TYPES.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></div>
              <div class="form-group"><label class="form-label" for="sil-spec-count">Nb Tubes</label><input type="number" id="sil-spec-count" class="form-input" value="2" min="1" max="20"></div>
            </div>
            <div class="pa-grid-2" style="margin-bottom:8px;">
              <div class="form-group"><label class="form-label" for="sil-spec-mode">Mode Prélèvement</label><select id="sil-spec-mode" class="form-input form-select"><option value="on_site">🏥 Au laboratoire</option><option value="home_sampling">🏠 Prélèvement à domicile</option></select></div>
              <div class="form-group"><label class="form-label" for="sil-spec-collector">Préleveur</label><input type="text" id="sil-spec-collector" class="form-input" value="Infirmier / Tech. Labo"></div>
            </div>
            <label style="display:flex; align-items:center; gap:8px; font-size:12px; color:#cbd5e1; margin-bottom:10px; cursor:pointer;">
              <input type="checkbox" id="sil-spec-fasting" checked style="accent-color:#10b981;">
              <span>Patient à jeun conforme (si requis)</span>
            </label>
            <input type="hidden" id="sil-spec-notes" value="">
            <button type="button" id="sil-spec-submit" class="btn btn--primary btn--block" data-sil-action="register-specimen" style="background:linear-gradient(135deg,#8b5cf6,#6366f1); font-weight:800;">
              ✅ Enregistrer Prélèvement &amp; Générer Code-Barres
            </button>
          </div>

          <div class="pharm-card">
            <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#34d399;">🏷️ File Pré-Analytique &amp; Échantillons (${specimens.length})</h3>
            ${specimens.length === 0
              ? '<div style="text-align:center; padding:26px; color:#94a3b8; font-size:12.5px;">Aucun échantillon enregistré pour le moment.</div>'
              : `<div style="display:flex; flex-direction:column; gap:10px; max-height:600px; overflow-y:auto;">
                  ${specimens.map((sp) => {
                    const sm = stMeta[sp.status] || stMeta.collected;
                    return `
                      <div style="padding:11px; border-radius:12px; background:rgba(15,23,42,0.72); border:1px solid rgba(167,139,250,0.35);">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                          <strong style="color:#fbbf24; font-family:monospace; font-size:13px;">${esc(sp.specimen_code)}</strong>
                          <span style="font-size:11px; font-weight:800; color:${sm.col};">${sm.lbl}</span>
                        </div>
                        <div style="margin-bottom:8px;">${buildCode39Svg(sp.specimen_code, { narrow: 1.5, height: 32 })}</div>
                        <div style="font-size:13px; font-weight:800; color:#fff;">👤 ${esc(sp.patient_name)} (${esc(sp.patient_sex || 'U')}${sp.patient_age ? ', ' + esc(sp.patient_age) + ' ans' : ''})</div>
                        <div style="font-size:11.5px; color:#cbd5e1; margin:3px 0 8px;">🧪 ${esc(sp.requested_exams)}<br>🧫 ${esc(sp.tube_type)} × ${Number(sp.tube_count || 1)} · ${sp.collection_mode === 'home_sampling' ? '🏠 Domicile' : '🏥 Labo'} · ${esc(fmtDateTime(sp.collected_at))}</div>
                        <div style="display:flex; gap:6px; flex-wrap:wrap;">
                          <button type="button" class="btn btn--sm btn--secondary" data-sil-action="print-labels" data-id="${esc(sp.id)}">🏷️ Étiquettes (${Number(sp.tube_count || 1)})</button>
                          <button type="button" class="btn btn--sm btn--primary" data-sil-action="open-in-bench" data-id="${esc(sp.id)}">🧪 Saisir Résultats</button>
                          ${sp.status === 'collected' ? `<button type="button" class="btn btn--sm btn--secondary" data-sil-action="spec-status" data-id="${esc(sp.id)}" data-status="received_bench">📥 Réception Paillasse</button>` : ''}
                          ${sp.status === 'received_bench' ? `<button type="button" class="btn btn--sm btn--secondary" data-sil-action="spec-status" data-id="${esc(sp.id)}" data-status="in_analysis">⚙️ En Analyse</button>` : ''}
                          ${sp.status !== 'archived' && sp.status !== 'rejected' ? `<button type="button" class="btn btn--sm" data-sil-action="spec-status" data-id="${esc(sp.id)}" data-status="rejected" style="background:rgba(239,68,68,0.14);color:#f87171;border:1px solid rgba(239,68,68,0.35);">❌ Rejeter</button>` : ''}
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>`}
          </div>
        </div>
      ` : `
        <div class="pharm-card" style="margin-bottom:14px;">
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
            <div class="form-group"><label class="form-label" for="sil-tech-validator">🔬 Technicien Paillasse (Niveau 1)</label><input type="text" id="sil-tech-validator" class="form-input" value="Technicien de Laboratoire"></div>
            <div class="form-group"><label class="form-label" for="sil-bio-validator">✍️ Biologiste Responsable (Niveau 2)</label><input type="text" id="sil-bio-validator" class="form-input" value="${esc(fac.director_name || 'Dr Biologiste Responsable')}"></div>
          </div>
        </div>

        <div class="pg-two-col" style="display:grid; grid-template-columns:1fr 1fr; gap:14px; margin-bottom:14px;">
          <div class="pharm-card" style="border-color:rgba(251,191,36,0.4);">
            <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#fbbf24;">1️⃣ En attente Validation Technique (${n1Pending.length})</h4>
            ${n1Pending.length === 0
              ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12px;">Aucun brouillon en attente de validation technique N1.</div>'
              : n1Pending.map((o) => `
                <div style="padding:10px; border-radius:10px; background:rgba(15,23,42,0.72); border:1px solid rgba(251,191,36,0.35); margin-bottom:8px; font-size:12px;">
                  <div style="display:flex; justify-content:space-between; gap:6px;"><strong style="color:#fbbf24;font-family:monospace;">${esc(o.order_code)}</strong>${o.has_critical_flag ? '<span style="color:#f87171;font-weight:900;">🚨 CRITIQUE</span>' : ''}</div>
                  <div style="font-weight:800;color:#fff;margin-top:2px;">${esc(o.exam_name)} — ${esc(o.patient_name)}</div>
                  <div style="color:#94a3b8;font-size:11px;margin:3px 0 8px;">${(o.parameters_json || []).length} paramètre(s) · ${esc(fmtDateTime(o.created_at))}</div>
                  <button type="button" class="btn btn--sm btn--primary btn--block" data-sil-action="validate-stage" data-id="${esc(o.id)}" data-stage="tech_validated">🔬 Valider Niveau 1 (Technicien)</button>
                </div>
              `).join('')}
          </div>

          <div class="pharm-card" style="border-color:rgba(56,189,248,0.45);">
            <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#38bdf8;">2️⃣ Validé Technique → Signature Biologiste (${n2Pending.length})</h4>
            ${n2Pending.length === 0
              ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12px;">Aucun dossier en attente de validation biologique N2.</div>'
              : n2Pending.map((o) => `
                <div style="padding:10px; border-radius:10px; background:rgba(14,165,233,0.08); border:1px solid rgba(56,189,248,0.4); margin-bottom:8px; font-size:12px;">
                  <div style="display:flex; justify-content:space-between; gap:6px;"><strong style="color:#38bdf8;font-family:monospace;">${esc(o.order_code)}</strong>${o.has_critical_flag ? '<span style="color:#f87171;font-weight:900;">🚨 CRITIQUE</span>' : ''}</div>
                  <div style="font-weight:800;color:#fff;margin-top:2px;">${esc(o.exam_name)} — ${esc(o.patient_name)}</div>
                  <div style="color:#a7f3d0;font-size:11px;margin:3px 0 8px;">✓ N1 par ${esc(o.tech_validator_name || 'Technicien')} (${esc(fmtDateTime(o.tech_validated_at))})</div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button type="button" class="btn btn--sm btn--secondary" data-sil-action="validate-stage" data-id="${esc(o.id)}" data-stage="bio_validated">✍️ Signer N2 (Interne)</button>
                    <button type="button" class="btn btn--sm btn--primary" data-sil-action="validate-stage" data-id="${esc(o.id)}" data-stage="published" ${isVerified ? '' : 'disabled title="Agrément MINSANTE requis"'} style="flex:1;background:linear-gradient(135deg,#10b981,#059669);font-weight:800;">🔔 Signer N2 &amp; Publier DMP</button>
                  </div>
                </div>
              `).join('')}
          </div>
        </div>

        <div class="pharm-card">
          <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#34d399;">📄 Comptes-Rendus Multi-Paramètres Validés N2 &amp; Publiés (${doneOrders.length})</h4>
          ${doneOrders.length === 0
            ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12px;">Aucun compte-rendu signé pour le moment.</div>'
            : `<div style="display:flex; flex-direction:column; gap:8px; max-height:360px; overflow-y:auto;">
                ${doneOrders.slice(0, 25).map((o) => `
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:9px 11px; border-radius:10px; background:rgba(15,23,42,0.7); border:1px solid rgba(52,211,153,0.35); font-size:12px;">
                    <div>
                      <strong style="color:#34d399;font-family:monospace;">${esc(o.order_code)}</strong> · <strong style="color:#fff;">${esc(o.exam_name)}</strong> (${esc(o.patient_name)})
                      <div style="color:#94a3b8;font-size:11px;margin-top:2px;">N1: ${esc(o.tech_validator_name || 'Direct')} · N2: ${esc(o.bio_validator_name || o.validator_name || 'Biologiste')} ${o.verification_code ? '· <code>' + esc(o.verification_code) + '</code>' : ''}</div>
                    </div>
                    <button type="button" class="btn btn--sm btn--secondary" data-sil-action="print-report" data-id="${esc(o.id)}">📄 CR Multi-Paramètres PDF</button>
                  </div>
                `).join('')}
              </div>`}
        </div>
      `}
    `;
  }

  // ── Rendu Onglet Facturation & Reçus Patients ─────────────────
  function renderInvoiceCartSummary() {
    const listEl = document.getElementById('sil-inv-cart-list');
    const sumEl = document.getElementById('sil-inv-summary');
    const ins = document.getElementById('sil-inv-insurer')?.value || '';
    const cov = document.getElementById('sil-inv-covrate')?.value || 0;
    const paid = document.getElementById('sil-inv-paid')?.value;
    const t = computeInvoiceTotals(invoiceCart, ins, cov, paid);

    if (listEl) {
      listEl.innerHTML = invoiceCart.length === 0
        ? '<div style="text-align:center; padding:14px; color:#94a3b8; font-size:12px;">Sélectionnez un examen du catalogue ou ajoutez un acte libre.</div>'
        : invoiceCart.map((it, idx) => `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 9px; border-radius:8px; background:rgba(0,0,0,0.22); margin-bottom:5px; font-size:12px;">
              <span><strong>${esc(it.name)}</strong> × ${Number(it.qty || 1)}</span>
              <div style="display:flex; align-items:center; gap:8px;">
                <strong style="color:#34d399;">${fmtMoney(it.qty * it.unit_price)}</strong>
                <button type="button" class="btn btn--sm" data-sil-action="inv-del" data-idx="${idx}" style="padding:2px 6px;background:rgba(239,68,68,0.16);color:#f87171;border:none;">✕</button>
              </div>
            </div>
          `).join('');
    }
    if (sumEl) {
      sumEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#cbd5e1;"><span>Total actes :</span><strong>${fmtMoney(t.subtotal)}</strong></div>
        ${t.insPart > 0 ? `<div style="display:flex; justify-content:space-between; font-size:12px; color:#38bdf8;"><span>Part tiers-payant (${t.cov}%) :</span><strong>− ${fmtMoney(t.insPart)}</strong></div>` : ''}
        <div style="display:flex; justify-content:space-between; font-size:15px; font-weight:900; color:#34d399; margin-top:4px; padding-top:4px; border-top:1px dashed rgba(255,255,255,0.15);"><span>NET PATIENT :</span><span>${fmtMoney(t.patDue)}</span></div>
        ${t.balance > 0 ? `<div style="display:flex; justify-content:space-between; font-size:12px; color:#fbbf24;"><span>Reste dû :</span><strong>${fmtMoney(t.balance)}</strong></div>` : ''}
      `;
    }
  }

  function renderBillingPanel(host, fac) {
    if (!host || !fac) return;
    bindDelegation();
    const svcs = Array.isArray(fac.services) ? fac.services : [];
    const totalPaid = invoices.reduce((acc, i) => acc + (Number(i.paid_fcfa) || 0), 0);
    const totalIns = invoices.reduce((acc, i) => acc + (Number(i.insurance_part_fcfa) || 0), 0);

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:10px; margin-bottom:14px;">
        <div class="pharm-card" style="text-align:center; padding:12px;"><div style="font-size:10.5px;color:#94a3b8;font-weight:800;">REÇUS ÉMIS</div><div style="font-size:22px;font-weight:900;color:#c4b5fd;">${invoices.length}</div></div>
        <div class="pharm-card" style="text-align:center; padding:12px;"><div style="font-size:10.5px;color:#94a3b8;font-weight:800;">ENCAISSÉ PATIENTS</div><div style="font-size:22px;font-weight:900;color:#34d399;">${fmtMoney(totalPaid)}</div></div>
        <div class="pharm-card" style="text-align:center; padding:12px;"><div style="font-size:10.5px;color:#94a3b8;font-weight:800;">TIERS-PAYANT ASSURANCES</div><div style="font-size:22px;font-weight:900;color:#38bdf8;">${fmtMoney(totalIns)}</div></div>
      </div>

      <div class="pg-two-col" style="display:grid; grid-template-columns:1.05fr 0.95fr; gap:16px;">
        <div class="pharm-card">
          <h3 style="margin:0 0 10px; font-size:15px; font-weight:800; color:#34d399;">💳 Facturer un Patient &amp; Émettre Reçu</h3>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="text" id="sil-inv-patname" class="form-input" placeholder="Nom complet patient *">
            <input type="text" id="sil-inv-spec" class="form-input" placeholder="Code Échantillon ECH-* (opt.)" style="text-transform:uppercase;font-family:monospace;">
          </div>
          <div class="pa-grid-2" style="margin-bottom:10px;">
            <input type="text" id="sil-inv-patcode" class="form-input" placeholder="Code DMP PG-PAT-* (opt.)" style="text-transform:uppercase;font-family:monospace;">
            <input type="tel" id="sil-inv-phone" class="form-input" placeholder="Téléphone patient">
          </div>

          ${svcs.length > 0 ? `
            <div style="margin-bottom:8px;">
              <div style="font-size:11.5px; font-weight:800; color:#c4b5fd; margin-bottom:5px;">⚡ Ajouter depuis votre catalogue d'examens</div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                ${svcs.slice(0, 12).map((s) => `<button type="button" class="btn btn--sm btn--secondary" data-sil-action="inv-add-svc" data-name="${esc(s.name)}" data-price="${Number(s.price) || 0}" style="font-size:11px;">+ ${esc(s.name)} (${Number(s.price || 0).toLocaleString('fr-FR')} F)</button>`).join('')}
              </div>
            </div>
          ` : ''}

          <div style="display:grid; grid-template-columns:1.5fr 0.8fr auto; gap:6px; margin-bottom:10px;">
            <input type="text" id="sil-inv-custom-name" class="form-input" placeholder="Acte / Examen libre">
            <input type="number" id="sil-inv-custom-price" class="form-input" placeholder="Tarif FCFA" min="0">
            <button type="button" class="btn btn--sm btn--secondary" data-sil-action="inv-add-custom">➕</button>
          </div>

          <div id="sil-inv-cart-list" style="margin-bottom:10px;"></div>

          <div style="display:grid; grid-template-columns:1.2fr 0.6fr 1fr; gap:6px; margin-bottom:8px;">
            <select id="sil-inv-insurer" class="form-input form-select" data-sil-change="inv-recalc" style="font-size:12px;">
              <option value="">Sans tiers-payant</option>
              ${INSURERS_CM.map((i) => `<option value="${esc(i)}">${esc(i)}</option>`).join('')}
            </select>
            <select id="sil-inv-covrate" class="form-input form-select" data-sil-change="inv-recalc" style="font-size:12px;">
              <option value="0">0%</option><option value="70">70%</option><option value="80" selected>80%</option><option value="90">90%</option><option value="100">100%</option>
            </select>
            <input type="text" id="sil-inv-pec" class="form-input" placeholder="N° PEC (opt.)" style="font-size:12px;">
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; margin-bottom:10px;">
            <select id="sil-inv-paymethod" class="form-input form-select" style="font-size:12px;">
              <option value="cash">💵 Espèces FCFA</option>
              <option value="momo">📱 MTN MoMo</option>
              <option value="om">🟠 Orange Money</option>
              <option value="card">💳 Carte / TPE</option>
              <option value="insurance_only">🛡️ Tiers-Payant 100%</option>
            </select>
            <input type="number" id="sil-inv-paid" class="form-input" data-sil-input="inv-recalc" placeholder="Montant versé F" min="0" style="font-size:12px;">
            <input type="text" id="sil-inv-cashier" class="form-input" value="Accueil / Caisse" style="font-size:12px;">
          </div>

          <div id="sil-inv-summary" style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.28); margin-bottom:10px;"></div>
          <button type="button" id="sil-inv-submit" class="btn btn--primary btn--block" data-sil-action="create-invoice" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:900;">
            ✅ Encaisser &amp; Émettre Reçu Patient
          </button>
        </div>

        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
            <h3 style="margin:0; font-size:15px; font-weight:800; color:#fbbf24;">🧾 Historique Reçus &amp; Factures (${invoices.length})</h3>
            <button type="button" class="btn btn--sm btn--secondary" data-sil-action="export-inv-csv">📥 Export CSV</button>
          </div>
          ${invoices.length === 0
            ? '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:12.5px;">Aucune facture émise pour le moment.</div>'
            : `<div style="display:flex; flex-direction:column; gap:8px; max-height:540px; overflow-y:auto;">
                ${invoices.map((inv) => `
                  <div style="padding:10px; border-radius:10px; background:rgba(15,23,42,0.72); border:1px solid rgba(148,163,184,0.25); font-size:12px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
                      <strong style="color:#fbbf24; font-family:monospace;">${esc(inv.invoice_number)}</strong>
                      <span style="font-weight:800; color:${inv.payment_status === 'paid' ? '#34d399' : '#fbbf24'};">${inv.payment_status === 'paid' ? '✅ Soldé' : inv.payment_status === 'partial' ? '⏳ Acompte' : '⚠️ Impayé'}</span>
                    </div>
                    <div style="font-weight:800; color:#fff; margin-top:2px;">👤 ${esc(inv.patient_name)}${inv.specimen_code ? ' · <code>' + esc(inv.specimen_code) + '</code>' : ''}</div>
                    <div style="color:#cbd5e1; font-size:11.5px; margin:3px 0 8px;">Net patient : <strong style="color:#34d399;">${fmtMoney(inv.patient_due_fcfa)}</strong> (Versé ${fmtMoney(inv.paid_fcfa)})${Number(inv.insurance_part_fcfa) > 0 ? ' · Assureur : <strong style="color:#38bdf8;">' + fmtMoney(inv.insurance_part_fcfa) + '</strong>' : ''} · ${esc(fmtDateTime(inv.created_at))}</div>
                    <button type="button" class="btn btn--sm btn--secondary" data-sil-action="print-invoice" data-id="${esc(inv.id)}">🖨️ Imprimer Reçu PDF</button>
                  </div>
                `).join('')}
              </div>`}
        </div>
      </div>
    `;
    renderInvoiceCartSummary();
  }

  function bindDelegation() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-sil-action]');
      if (!el) return;
      const act = el.getAttribute('data-sil-action');

      if (act === 'switch-subtab') {
        silSubtab = el.getAttribute('data-subtab') || 'specimens';
        renderSilPanel(document.getElementById('fpanel-sil'), getFac());
      } else if (act === 'refresh-sil') {
        syncSpecimensAndOrders().then(() => renderSilPanel(document.getElementById('fpanel-sil'), getFac())).catch(() => {});
      } else if (act === 'register-specimen') {
        registerSpecimenAction();
      } else if (act === 'print-labels') {
        const sp = specimens.find((s) => String(s.id) === String(el.getAttribute('data-id')));
        if (sp) openSafePrintHtml(buildTubeLabelsHtml(sp, getFac()));
      } else if (act === 'open-in-bench') {
        const sp = specimens.find((s) => String(s.id) === String(el.getAttribute('data-id')));
        if (sp && window.PGLabManager && typeof window.PGLabManager.prefillFromBooking === 'function') {
          window.PGLabManager.prefillFromBooking(sp.patient_name, sp.patient_phone || '', sp.requested_exams, sp.exam_order_id || '');
          setTimeout(() => {
            const pc = document.getElementById('lab-pat-code');
            if (pc && sp.patient_code) pc.value = sp.patient_code;
            const sc = document.getElementById('lab-specimen-code');
            if (sc) sc.value = sp.specimen_code;
          }, 120);
        }
      } else if (act === 'spec-status') {
        updateSpecimenStatusAction(el.getAttribute('data-id'), el.getAttribute('data-status'));
      } else if (act === 'validate-stage') {
        validateOrderStageAction(el.getAttribute('data-id'), el.getAttribute('data-stage'));
      } else if (act === 'print-report') {
        const ord = cloudOrders.find((o) => String(o.id) === String(el.getAttribute('data-id')));
        if (ord) openSafePrintHtml(buildMultiParamReportHtml(ord, getFac()));
      } else if (act === 'inv-add-svc') {
        invoiceCart.push({ name: el.getAttribute('data-name') || 'Examen', qty: 1, unit_price: Number(el.getAttribute('data-price') || 0) });
        renderInvoiceCartSummary();
      } else if (act === 'inv-add-custom') {
        const nm = (document.getElementById('sil-inv-custom-name')?.value || '').trim();
        const pr = Number(document.getElementById('sil-inv-custom-price')?.value || 0);
        if (!nm) { toast('⚠️ Indiquez l\'intitulé de l\'examen.', 'error'); return; }
        invoiceCart.push({ name: nm, qty: 1, unit_price: Math.max(0, pr) });
        if (document.getElementById('sil-inv-custom-name')) document.getElementById('sil-inv-custom-name').value = '';
        if (document.getElementById('sil-inv-custom-price')) document.getElementById('sil-inv-custom-price').value = '';
        renderInvoiceCartSummary();
      } else if (act === 'inv-del') {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        if (invoiceCart[idx]) { invoiceCart.splice(idx, 1); renderInvoiceCartSummary(); }
      } else if (act === 'create-invoice') {
        createInvoiceAction();
      } else if (act === 'print-invoice') {
        const inv = invoices.find((i) => String(i.id) === String(el.getAttribute('data-id')));
        if (inv) openSafePrintHtml(buildLabInvoiceHtml(inv, getFac()));
      } else if (act === 'export-inv-csv') {
        downloadCsvFile(
          `recus-labo-${new Date().toISOString().slice(0, 10)}.csv`,
          ['N° Facture', 'Date', 'Patient', 'Échantillon', 'Assureur', 'Total Brut', 'Part Assureur', 'Net Patient', 'Versé', 'Statut'],
          invoices.map((i) => [i.invoice_number, fmtDateTime(i.created_at), i.patient_name, i.specimen_code || '', i.insurer_name || '', i.subtotal_fcfa, i.insurance_part_fcfa, i.patient_due_fcfa, i.paid_fcfa, i.payment_status])
        );
      }
    });

    document.addEventListener('input', (e) => {
      if (e.target && e.target.closest('[data-sil-input="inv-recalc"]')) renderInvoiceCartSummary();
    });
    document.addEventListener('change', (e) => {
      if (e.target && e.target.closest('[data-sil-change="inv-recalc"]')) renderInvoiceCartSummary();
    });
  }

  function mountSilTab(host, fac) {
    renderSilPanel(host, fac);
    syncSpecimensAndOrders().then(() => {
      const h = document.getElementById('fpanel-sil');
      if (h && h.style.display !== 'none') renderSilPanel(h, fac);
    }).catch(() => {});
  }

  function mountBillingTab(host, fac) {
    renderBillingPanel(host, fac);
    syncInvoices().then(() => {
      const h = document.getElementById('fpanel-billing');
      if (h && h.style.display !== 'none') renderBillingPanel(h, fac);
    }).catch(() => {});
  }

  function cleanup() {
    specimens = [];
    cloudOrders = [];
    invoices = [];
    invoiceCart = [];
    const s = document.getElementById('fpanel-sil');
    const b = document.getElementById('fpanel-billing');
    if (s) s.innerHTML = '';
    if (b) b.innerHTML = '';
  }

  window.PGLabSIL = {
    mountSilTab,
    mountBillingTab,
    buildCode39Svg,
    computeInvoiceTotals,
    buildTubeLabelsHtml,
    buildMultiParamReportHtml,
    buildLabInvoiceHtml,
    csvSafeCell,
    cleanup
  };
})(window);
