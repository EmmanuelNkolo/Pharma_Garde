/**
 * Pharma-Garde v30.0 — Module ERP Officine Intégral (Pharmacie)
 * ──────────────────────────────────────────────────────────────────────────────
 * 1. Caisse / Vente Comptoir (POS) :
 *    - Recherche rapide stock + code-barres (douchette USB : Entrée ajoute)
 *    - Déduction automatique stock + lots FEFO (premier périmé = premier sorti)
 *    - Tiers-Payant CNPS & Mutuelles Cameroun (split Part Assureur / Ticket Modérateur)
 *    - Détection produits contrôlés / stupéfiants (saisie CNI + prescripteur obligatoire)
 *    - Impression Ticket Thermique 80 mm & Facture A4 via Blob URL sécurisé
 * 2. Clôture de Caisse X / Z-Journalier :
 *    - Ouverture session avec fond de caisse, suivi temps réel par mode d'encaissement
 *    - Clôture Z avec comptage tiroir, calcul automatique d'écart et rapport Z officiel
 * 3. Ordonnancier Stupéfiants (immuable DPML/ONPC) & Bordereaux Tiers-Payant :
 *    - Registre légal consultable/imprimable/CSV (anti-injection CWE-1236)
 *    - Bordereau mensuel CNPS & Assurances imprimable/CSV
 * 4. Réapprovisionnement Automatique Grossistes :
 *    - Calcul serveur (stock sous seuil + vitesse de vente 30j) croisé avec catalogues HT
 *    - Génération en 1 clic de commandes B2B serveur (`create_b2b_order`) + journal mouvements
 *
 * Zéro `onclick`/`onchange` inline (100 % délégation `data-erp-*`).
 * Expose : window.PGPharmacyERP
 */
(function (window) {
  'use strict';

  const INSURERS_CM = [
    'CNPS (Caisse Nationale de Prévoyance Sociale)',
    'Ascoma Santé',
    'Activa Assurances',
    'AXA Cameroun',
    'Sanlam / Saham Assurance',
    'Chanas Assurances',
    'Allianz Cameroun',
    'WTW / Gras Savoye',
    'Zenithe Insurance',
    'Area Assurances',
    'Beneficial Life',
    'Pro Assur',
    'Mutuelle Entreprise / Autre'
  ];

  let activeSubtab = 'pos'; // pos | cash | compliance | replenishment
  let delegatedBound = false;
  let cart = [];
  let activeSession = null;
  let closedSessions = [];
  let recentSales = [];
  let narcoticsRows = [];
  let bordereauData = null;
  let replenishSuggestions = [];
  let stockMovements = [];
  let saleInFlight = false;
  let reorderInFlight = false;
  let lastReceiptSale = null;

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

  function getPharm() {
    if (window.PharmDash && typeof window.PharmDash.getCurrentPharmacy === 'function') {
      return window.PharmDash.getCurrentPharmacy();
    }
    try {
      const s = sessionStorage.getItem('pharmagarde_pharmacy_session');
      return s ? JSON.parse(s) : null;
    } catch (e) {
      return null;
    }
  }

  function getStock() {
    if (window.PharmDash && typeof window.PharmDash.getStock === 'function') {
      return window.PharmDash.getStock() || [];
    }
    return Array.isArray(window.pharmacyStock) ? window.pharmacyStock : [];
  }

  function toast(msg, type) {
    if (window.PG && typeof window.PG.toast === 'function') { window.PG.toast(msg, type || 'info'); return; }
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'info');
      m.textContent = msg;
      t.classList.add('show');
      clearTimeout(t._erpTimer);
      t._erpTimer = setTimeout(() => t.classList.remove('show'), 3800);
    }
  }

  function fmtMoney(n) {
    return (Math.round(Number(n) || 0)).toLocaleString('fr-FR') + ' FCFA';
  }

  function fmtDateTime(iso) {
    const d = new Date(iso || Date.now());
    return isNaN(d) ? '—' : d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function currentMonthStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  // ── Calcul pur POS (testable en sandbox Node) ─────────────────
  function computePosTotals(items, opts) {
    const o = opts || {};
    let subtotal = 0;
    let tva = 0;
    let hasControlled = false;
    (items || []).forEach((it) => {
      const q = Math.max(1, parseInt(it.qty, 10) || 1);
      const p = Math.max(0, Math.round(Number(it.unit_price) || 0));
      const line = q * p;
      subtotal += line;
      const rate = Math.max(0, Number(it.tva_rate) || 0);
      if (rate > 0) tva += Math.round(line * (rate / (100 + rate)));
      if (it.is_controlled) hasControlled = true;
    });
    const discount = Math.min(Math.max(0, Math.round(Number(o.discount_fcfa) || 0)), subtotal);
    const net = Math.max(0, subtotal - discount);
    const hasInsurer = !!(o.insurer_name && String(o.insurer_name).trim());
    const covRate = hasInsurer ? Math.min(100, Math.max(0, parseInt(o.coverage_rate, 10) || 0)) : 0;
    const insurancePart = hasInsurer && covRate > 0 ? Math.round((net * covRate) / 100) : 0;
    const patientDue = Math.max(0, net - insurancePart);
    const tendered = o.amount_tendered_fcfa != null && o.amount_tendered_fcfa !== ''
      ? Math.max(0, Math.round(Number(o.amount_tendered_fcfa) || 0))
      : patientDue;
    const change = (o.payment_method || 'cash') === 'cash' ? Math.max(0, tendered - patientDue) : 0;
    return { subtotal, discount, net, tva, covRate, insurancePart, patientDue, tendered, change, hasControlled };
  }

  function openSafePrintHtml(htmlContent) {
    try {
      const blob = new Blob([htmlContent], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const w = window.open(url, '_blank', 'noopener,noreferrer');
      if (!w) {
        toast('⚠️ Pop-up bloqué : autorisez les fenêtres pour imprimer le document.', 'warning');
      }
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 60000);
    } catch (e) {
      toast('❌ Impossible de préparer l\'impression.', 'error');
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

  // ── Générateurs HTML Ticket 80mm / Facture A4 / Rapport Z ─────
  function buildReceiptHtml(sale, pharm, format) {
    const p = pharm || getPharm() || { name: 'Pharmacie Partenaire', city: 'Cameroun' };
    const is80mm = format !== 'a4';
    const items = Array.isArray(sale.items_json) ? sale.items_json : [];
    const fefo = Array.isArray(sale.fefo_allocations) ? sale.fefo_allocations : [];
    const payLabels = { cash: 'Espèces FCFA', momo: 'MTN MoMo', om: 'Orange Money', card: 'Carte / TPE', mixed: 'Mixte', credit: 'Crédit Client' };
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Ticket ${esc(sale.sale_number)}</title>
      <style>
        body{font-family:${is80mm ? "'Courier New',monospace" : 'Arial,sans-serif'};max-width:${is80mm ? '310px' : '740px'};margin:0 auto;padding:${is80mm ? '10px' : '28px'};color:#0f172a;font-size:${is80mm ? '12px' : '13px'};}
        h1{font-size:${is80mm ? '15px' : '20px'};margin:0 0 4px;text-align:center;}
        .muted{color:#475569;font-size:${is80mm ? '11px' : '12px'};}
        .center{text-align:center;}
        hr{border:none;border-top:1px dashed #64748b;margin:8px 0;}
        table{width:100%;border-collapse:collapse;margin:6px 0;}
        th,td{padding:4px 2px;text-align:left;border-bottom:1px dotted #cbd5e1;}
        .r{text-align:right;}
        .tot{font-weight:800;font-size:${is80mm ? '13.5px' : '15px'};}
        .box{background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;padding:8px;margin:8px 0;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-print-doc-btn" style="padding:7px 14px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer / Enregistrer PDF</button>
      </div>
      <script>document.getElementById('pg-print-doc-btn')?.addEventListener('click',function(){window.print();});</script>
      <h1>✚ ${esc(p.name || 'Pharmacie')}</h1>
      <div class="center muted">${esc(p.address || '')} ${esc(p.city || 'Cameroun')}${p.phone ? ' · Tél : ' + esc(p.phone) : ''}</div>
      ${p.license_number ? `<div class="center muted">Agrément ONPC : ${esc(p.license_number)}</div>` : ''}
      <hr>
      <div><strong>${is80mm ? 'TICKET DE CAISSE' : 'FACTURE OFFICINE'} N° ${esc(sale.sale_number)}</strong></div>
      <div class="muted">Date : ${esc(fmtDateTime(sale.created_at))} · Opérateur : ${esc(sale.operator_name || 'Comptoir')}</div>
      ${sale.customer_name ? `<div>Client : <strong>${esc(sale.customer_name)}</strong>${sale.patient_code ? ' (' + esc(sale.patient_code) + ')' : ''}</div>` : ''}
      ${sale.rx_code ? `<div>Ordonnance : <strong>${esc(sale.rx_code)}</strong></div>` : ''}
      <hr>
      <table>
        <thead><tr><th>Désignation</th><th class="r">Qté</th><th class="r">P.U.</th><th class="r">Total</th></tr></thead>
        <tbody>
          ${items.map((it) => `<tr><td>${esc(it.product_name)}${it.is_controlled ? ' [CTRL]' : ''}</td><td class="r">${Number(it.qty || 1)}</td><td class="r">${Number(it.unit_price || 0).toLocaleString('fr-FR')}</td><td class="r">${Number(it.line_total || 0).toLocaleString('fr-FR')}</td></tr>`).join('')}
        </tbody>
      </table>
      <hr>
      <table>
        <tr><td>Sous-total brut</td><td class="r">${fmtMoney(sale.subtotal_fcfa)}</td></tr>
        ${Number(sale.discount_fcfa) > 0 ? `<tr><td>Remise</td><td class="r">- ${fmtMoney(sale.discount_fcfa)}</td></tr>` : ''}
        ${Number(sale.tva_fcfa) > 0 ? `<tr><td>Dont TVA (parapharmacie)</td><td class="r">${fmtMoney(sale.tva_fcfa)}</td></tr>` : ''}
        ${sale.insurer_name && Number(sale.insurance_part_fcfa) > 0 ? `
          <tr><td><strong>Tiers-Payant ${esc(sale.insurer_name)} (${Number(sale.coverage_rate || 0)}%)</strong></td><td class="r">- ${fmtMoney(sale.insurance_part_fcfa)}</td></tr>
          ${sale.pec_number ? `<tr><td class="muted">N° PEC / Police</td><td class="r muted">${esc(sale.pec_number)}${sale.policy_number ? ' / ' + esc(sale.policy_number) : ''}</td></tr>` : ''}
        ` : ''}
        <tr class="tot"><td>NET À PAYER PATIENT</td><td class="r">${fmtMoney(sale.patient_due_fcfa)}</td></tr>
        <tr><td>Mode : ${esc(payLabels[sale.payment_method] || sale.payment_method)}</td><td class="r">Reçu : ${fmtMoney(sale.amount_tendered_fcfa)}</td></tr>
        ${Number(sale.change_given_fcfa) > 0 ? `<tr><td>Monnaie rendue</td><td class="r"><strong>${fmtMoney(sale.change_given_fcfa)}</strong></td></tr>` : ''}
      </table>
      ${fefo.length > 0 ? `
        <div class="box muted">
          <strong>Traçabilité Lots FEFO :</strong><br>
          ${fefo.map((f) => `${esc(f.product_name)} · Lot ${esc(f.batch_no)} (Exp. ${esc(f.expiry_date || '—')}) × ${Number(f.qty_taken || 0)}`).join('<br>')}
        </div>
      ` : ''}
      <hr>
      <div class="center muted">Merci de votre confiance · Pharma-Garde Cameroun ERP</div>
    </body></html>`;
  }

  function buildZReportHtml(sess, pharm) {
    const p = pharm || getPharm() || { name: 'Pharmacie Partenaire' };
    const variance = Number(sess.cash_variance || 0);
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Rapport Z ${esc(sess.z_report_number || 'CAISSE')}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:680px;margin:0 auto;padding:26px;color:#0f172a;font-size:13px;}
        h1{margin:0 0 4px;font-size:20px;color:#065f46;}
        .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0;}
        .card{border:1px solid #cbd5e1;border-radius:8px;padding:12px;background:#f8fafc;}
        table{width:100%;border-collapse:collapse;margin-top:10px;}
        th,td{padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:left;}
        .r{text-align:right;font-weight:700;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-print-z-btn" style="padding:8px 16px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer / PDF Officiel</button>
      </div>
      <script>document.getElementById('pg-print-z-btn')?.addEventListener('click',function(){window.print();});</script>
      <h1>🔐 RAPPORT DE CLÔTURE Z-JOURNALIER</h1>
      <div style="color:#475569;"><strong>${esc(p.name)}</strong> · ${esc(p.city || 'Cameroun')} · N° Z : <code>${esc(sess.z_report_number || 'EN COURS')}</code></div>
      <div class="grid">
        <div class="card"><strong>Opérateur :</strong> ${esc(sess.operator_name)}<br><strong>Ouverture :</strong> ${esc(fmtDateTime(sess.opened_at))}<br><strong>Clôture :</strong> ${esc(sess.closed_at ? fmtDateTime(sess.closed_at) : 'Session ouverte')}</div>
        <div class="card"><strong>Nombre de ventes :</strong> ${Number(sess.total_sales_count || 0)}<br><strong>Chiffre d'Affaires Net :</strong> ${fmtMoney(sess.total_gross_fcfa)}<br><strong>Créances Tiers-Payant :</strong> ${fmtMoney(sess.total_insurance_fcfa)}</div>
      </div>
      <table>
        <thead><tr><th>Ventilation des encaissements</th><th class="r">Montant</th></tr></thead>
        <tbody>
          <tr><td>Fond de caisse initial</td><td class="r">${fmtMoney(sess.opening_float)}</td></tr>
          <tr><td>Encaissements Espèces FCFA</td><td class="r">${fmtMoney(sess.total_cash_fcfa)}</td></tr>
          <tr><td>Encaissements MTN Mobile Money</td><td class="r">${fmtMoney(sess.total_momo_fcfa)}</td></tr>
          <tr><td>Encaissements Orange Money</td><td class="r">${fmtMoney(sess.total_om_fcfa)}</td></tr>
          <tr><td>Encaissements Carte / TPE / Mixte</td><td class="r">${fmtMoney(sess.total_card_fcfa)}</td></tr>
          <tr><td>Part Assureurs &amp; CNPS (à facturer)</td><td class="r">${fmtMoney(sess.total_insurance_fcfa)}</td></tr>
          <tr style="background:#f1f5f9;"><td><strong>Espèces théoriques en tiroir</strong></td><td class="r">${fmtMoney(sess.expected_cash)}</td></tr>
          <tr><td><strong>Espèces comptées physiquement</strong></td><td class="r">${sess.counted_cash != null ? fmtMoney(sess.counted_cash) : '—'}</td></tr>
          <tr style="background:${variance === 0 ? '#ecfdf5' : '#fef2f2'};"><td><strong>Écart de caisse</strong></td><td class="r" style="color:${variance === 0 ? '#047857' : '#dc2626'};">${variance > 0 ? '+' : ''}${fmtMoney(variance)}</td></tr>
        </tbody>
      </table>
      ${sess.notes ? `<p style="margin-top:14px;"><strong>Observations :</strong> ${esc(sess.notes)}</p>` : ''}
      <div style="margin-top:34px;display:flex;justify-content:space-between;color:#475569;font-size:12px;">
        <div>Signature Caissier : ______________________</div>
        <div>Visa Pharmacien Titulaire : ______________________</div>
      </div>
    </body></html>`;
  }

  function buildBordereauHtml(data, pharm) {
    const p = pharm || getPharm() || { name: 'Pharmacie Partenaire' };
    const rows = (data && Array.isArray(data.rows)) ? data.rows : [];
    return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Bordereau Tiers-Payant ${esc(data.insurer)} ${esc(data.month)}</title>
      <style>
        body{font-family:Arial,sans-serif;max-width:860px;margin:0 auto;padding:24px;color:#0f172a;font-size:12.5px;}
        h1{margin:0 0 4px;font-size:19px;color:#0f172a;}
        table{width:100%;border-collapse:collapse;margin-top:12px;}
        th,td{padding:6px 8px;border:1px solid #cbd5e1;text-align:left;}
        th{background:#f1f5f9;}
        .r{text-align:right;}
        @media print{.noprint{display:none!important;}}
      </style></head><body>
      <div class="noprint" style="text-align:right;margin-bottom:10px;">
        <button type="button" id="pg-print-bd-btn" style="padding:8px 16px;background:#059669;color:#fff;border:none;border-radius:6px;cursor:pointer;font-weight:700;">🖨️ Imprimer / Enregistrer PDF</button>
      </div>
      <script>document.getElementById('pg-print-bd-btn')?.addEventListener('click',function(){window.print();});</script>
      <h1>🛡️ BORDEREAU MENSUEL TIERS-PAYANT — ${esc(data.insurer || 'Tous Assureurs')}</h1>
      <div style="color:#475569;margin-bottom:10px;"><strong>${esc(p.name)}</strong> (${esc(p.city || 'Cameroun')}) · Période : <strong>${esc(data.month || '')}</strong> · ${Number(data.count || 0)} dossier(s)</div>
      <table>
        <thead><tr><th>Date</th><th>N° Vente</th><th>Patient Assuré</th><th>Assureur</th><th>Police / PEC</th><th class="r">Taux</th><th class="r">Part Assureur</th><th class="r">Ticket Mod.</th></tr></thead>
        <tbody>
          ${rows.map((r) => `<tr><td>${esc(fmtDateTime(r.created_at))}</td><td><code>${esc(r.sale_number)}</code></td><td>${esc(r.customer_name)}</td><td>${esc(r.insurer_name)}</td><td>${esc([r.policy_number, r.pec_number].filter(Boolean).join(' / ') || '—')}</td><td class="r">${Number(r.coverage_rate || 0)}%</td><td class="r"><strong>${fmtMoney(r.insurance_part_fcfa)}</strong></td><td class="r">${fmtMoney(r.patient_due_fcfa)}</td></tr>`).join('')}
        </tbody>
        <tfoot>
          <tr style="background:#ecfdf5;font-weight:800;"><td colspan="6">TOTAL À RÉGLER PAR L'ORGANISME TIERS-PAYANT</td><td class="r">${fmtMoney(data.total_insurance_fcfa)}</td><td class="r">${fmtMoney(data.total_patient_fcfa)}</td></tr>
        </tfoot>
      </table>
      <div style="margin-top:32px;display:flex;justify-content:space-between;color:#475569;">
        <div>Cachet &amp; Signature Pharmacien Titulaire</div>
        <div>Visa Réception Organisme / CNPS</div>
      </div>
    </body></html>`;
  }

  // ── Synchronisation Supabase ──────────────────────────────────
  async function syncCashAndSales() {
    const client = sb();
    const pharm = getPharm();
    if (!client || !pharm || !pharm.id) return;
    const [sessRes, salesRes] = await Promise.all([
      client.from('pharmacy_cash_sessions').select('*').eq('pharmacy_id', pharm.id).order('opened_at', { ascending: false }).limit(20),
      client.from('pharmacy_sales').select('*').eq('pharmacy_id', pharm.id).order('created_at', { ascending: false }).limit(40)
    ]);
    if (!sessRes.error && Array.isArray(sessRes.data)) {
      activeSession = sessRes.data.find((s) => s.status === 'open') || null;
      closedSessions = sessRes.data.filter((s) => s.status === 'closed');
    }
    if (!salesRes.error && Array.isArray(salesRes.data)) {
      recentSales = salesRes.data;
    }
  }

  async function syncCompliance(insurer, month) {
    const client = sb();
    const pharm = getPharm();
    if (!client || !pharm || !pharm.id) return;
    const [narcRes, bordRes] = await Promise.all([
      client.from('pharmacy_narcotics_register').select('*').eq('pharmacy_id', pharm.id).order('created_at', { ascending: false }).limit(100),
      client.rpc('pharmacy_get_third_party_bordereau', { p_insurer: insurer || null, p_month: month || currentMonthStr() })
    ]);
    if (!narcRes.error && Array.isArray(narcRes.data)) narcoticsRows = narcRes.data;
    if (!bordRes.error && bordRes.data && bordRes.data.ok) bordereauData = bordRes.data;
  }

  async function syncReplenishment() {
    const client = sb();
    const pharm = getPharm();
    if (!client || !pharm || !pharm.id) return;
    const [sugRes, mvtRes] = await Promise.all([
      client.rpc('pharmacy_get_replenishment_suggestions', { p_days: 30 }),
      client.from('pharmacy_stock_movements').select('*').eq('pharmacy_id', pharm.id).order('created_at', { ascending: false }).limit(50)
    ]);
    if (!sugRes.error && Array.isArray(sugRes.data)) replenishSuggestions = sugRes.data;
    if (!mvtRes.error && Array.isArray(mvtRes.data)) stockMovements = mvtRes.data;
  }

  // ── Actions Métier POS ────────────────────────────────────────
  function addProductToCart(prod) {
    if (!prod || !prod.product_name) return;
    const key = String(prod.product_name).trim().toLowerCase();
    const existing = cart.find((c) => c.product_name.toLowerCase() === key && !!c.is_controlled === !!prod.is_controlled);
    if (existing) {
      existing.qty += Math.max(1, parseInt(prod.qty, 10) || 1);
    } else {
      cart.push({
        stock_id: prod.stock_id || prod.id || null,
        product_name: String(prod.product_name).trim(),
        dci: prod.dci || '',
        qty: Math.max(1, parseInt(prod.qty, 10) || 1),
        unit_price: Math.max(0, Math.round(Number(prod.unit_price) || 0)),
        is_controlled: !!prod.is_controlled,
        tva_rate: Number(prod.tva_rate) || 0
      });
    }
    renderPosCartAndSummary();
  }

  function readPosFormOptions() {
    return {
      operator_name: (document.getElementById('erp-pos-operator')?.value || '').trim() || (getPharm()?.manager_name || 'Comptoir'),
      customer_name: (document.getElementById('erp-pos-customer')?.value || '').trim(),
      patient_code: (document.getElementById('erp-pos-patcode')?.value || '').trim().toUpperCase(),
      rx_code: (document.getElementById('erp-pos-rxcode')?.value || '').trim().toUpperCase(),
      insurer_name: (document.getElementById('erp-pos-insurer')?.value || '').trim(),
      coverage_rate: parseInt(document.getElementById('erp-pos-covrate')?.value, 10) || 0,
      policy_number: (document.getElementById('erp-pos-policy')?.value || '').trim(),
      pec_number: (document.getElementById('erp-pos-pec')?.value || '').trim(),
      discount_fcfa: parseInt(document.getElementById('erp-pos-discount')?.value, 10) || 0,
      payment_method: document.getElementById('erp-pos-paymethod')?.value || 'cash',
      amount_tendered_fcfa: document.getElementById('erp-pos-tendered')?.value,
      patient_id_doc: (document.getElementById('erp-pos-narcdoc')?.value || '').trim(),
      prescriber_name: (document.getElementById('erp-pos-narcpresc')?.value || '').trim(),
      prescriber_onmc: (document.getElementById('erp-pos-narconmc')?.value || '').trim(),
      notes: (document.getElementById('erp-pos-notes')?.value || '').trim()
    };
  }

  async function submitPosSale() {
    if (saleInFlight) return;
    if (cart.length === 0) { toast('⚠️ Ajoutez au moins un produit au panier comptoir.', 'error'); return; }
    const client = sb();
    if (!client) { toast('❌ Connexion Supabase requise pour enregistrer la vente.', 'error'); return; }

    const opts = readPosFormOptions();
    const totals = computePosTotals(cart, opts);
    if (totals.hasControlled && (!opts.customer_name || !opts.patient_id_doc || !opts.prescriber_name)) {
      toast('⚖️ Produit stupéfiant/contrôlé : renseignez le nom patient, CNI/Passeport et médecin prescripteur.', 'error');
      const narcBox = document.getElementById('erp-pos-narc-box');
      if (narcBox) narcBox.style.display = 'block';
      return;
    }

    const btn = document.getElementById('erp-pos-submit-btn');
    saleInFlight = true;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Encaissement & Déduction FEFO...'; }
    try {
      const payload = Object.assign({}, opts, {
        amount_tendered_fcfa: totals.tendered,
        items: cart.map((it) => ({
          stock_id: it.stock_id,
          product_name: it.product_name,
          dci: it.dci,
          qty: it.qty,
          unit_price: it.unit_price,
          is_controlled: !!it.is_controlled,
          tva_rate: Number(it.tva_rate) || 0
        }))
      });
      const { data, error } = await client.rpc('pharmacy_record_pos_sale', { p_payload: payload });
      if (error) throw error;
      if (!data || !data.ok) throw new Error((data && data.error) || 'Encaissement refusé.');

      lastReceiptSale = data.sale;
      cart = [];
      const fefoCount = Array.isArray(data.fefo_allocations) ? data.fefo_allocations.length : 0;
      const narcCount = Array.isArray(data.narcotics_entries) ? data.narcotics_entries.length : 0;
      toast(`✅ Vente ${data.sale.sale_number} encaissée (${fmtMoney(data.sale.patient_due_fcfa)})${fefoCount ? ' · ' + fefoCount + ' lot(s) FEFO déduits' : ''}${narcCount ? ' · inscrit à l\'ordonnancier' : ''} !`, 'success');

      await syncCashAndSales();
      if (window.PharmDash && typeof window.PharmDash.refreshStockFromSupabase === 'function') {
        window.PharmDash.refreshStockFromSupabase().catch(() => {});
      }
      renderActiveSubpanel();
    } catch (err) {
      toast('❌ ' + (err && err.message ? err.message : 'Erreur lors de la vente'), 'error');
    } finally {
      saleInFlight = false;
      if (btn) { btn.disabled = false; btn.textContent = '✅ Encaisser & Déduire Stock FEFO'; }
    }
  }

  async function openCashSessionAction() {
    const client = sb();
    if (!client) { toast('❌ Connexion Supabase requise.', 'error'); return; }
    const op = (document.getElementById('erp-cash-op')?.value || '').trim() || (getPharm()?.manager_name || 'Titulaire');
    const fl = parseInt(document.getElementById('erp-cash-float')?.value, 10) || 0;
    const { data, error } = await client.rpc('pharmacy_open_cash_session', { p_operator_name: op, p_opening_float: Math.max(0, fl) });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Erreur ouverture caisse'), 'error');
      return;
    }
    toast(data.reused ? 'ℹ️ Session caisse déjà ouverte et rechargée.' : '✅ Caisse ouverte ! Prête pour les encaissements.', 'success');
    await syncCashAndSales();
    renderActiveSubpanel();
  }

  async function closeCashSessionAction() {
    if (!activeSession || !activeSession.id) { toast('⚠️ Aucune session caisse ouverte.', 'error'); return; }
    const client = sb();
    if (!client) return;
    const countedRaw = document.getElementById('erp-cash-counted')?.value;
    if (countedRaw === '' || countedRaw == null) { toast('⚠️ Saisissez le montant espèces physiquement compté en tiroir.', 'error'); return; }
    const counted = Math.max(0, parseInt(countedRaw, 10) || 0);
    const notes = (document.getElementById('erp-cash-notes')?.value || '').trim();
    const { data, error } = await client.rpc('pharmacy_close_cash_session', {
      p_session_id: activeSession.id,
      p_counted_cash: counted,
      p_notes: notes || null
    });
    if (error || !data || !data.ok) {
      toast('❌ ' + ((data && data.error) || (error && error.message) || 'Erreur clôture Z'), 'error');
      return;
    }
    toast(`🔐 Clôture Z ${data.session.z_report_number || ''} enregistrée !`, 'success');
    openSafePrintHtml(buildZReportHtml(data.session, getPharm()));
    await syncCashAndSales();
    renderActiveSubpanel();
  }

  async function placeGroupedReplenishmentOrders() {
    if (reorderInFlight) return;
    const client = sb();
    const pharm = getPharm();
    if (!client || !pharm) { toast('❌ Connexion officine requise.', 'error'); return; }

    const checked = Array.from(document.querySelectorAll('.erp-rep-check:checked'));
    if (checked.length === 0) { toast('⚠️ Cochez au moins un produit à réapprovisionner.', 'error'); return; }

    const byWholesaler = {};
    checked.forEach((cb) => {
      const idx = parseInt(cb.getAttribute('data-idx'), 10);
      const sug = replenishSuggestions[idx];
      if (!sug || !sug.wholesaler_id || !sug.catalog_item_id) return;
      const qtyInp = document.querySelector(`.erp-rep-qty[data-idx="${idx}"]`);
      const qty = Math.max(1, parseInt(qtyInp && qtyInp.value, 10) || sug.suggested_qty || 10);
      if (!byWholesaler[sug.wholesaler_id]) {
        byWholesaler[sug.wholesaler_id] = { wholesaler_name: sug.wholesaler_name || 'Grossiste', items: [] };
      }
      byWholesaler[sug.wholesaler_id].items.push({ catalog_item_id: sug.catalog_item_id, qty });
    });

    const whIds = Object.keys(byWholesaler);
    if (whIds.length === 0) {
      toast('⚠️ Aucun produit sélectionné n\'est rattaché à un grossiste en stock.', 'warning');
      return;
    }

    reorderInFlight = true;
    const btn = document.getElementById('erp-rep-order-btn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Envoi commandes B2B...'; }
    let okCount = 0;
    try {
      for (const wid of whIds) {
        const grp = byWholesaler[wid];
        const { data, error } = await client.rpc('create_b2b_order', {
          p_wholesaler_id: wid,
          p_items: grp.items,
          p_urgency: 'urgent',
          p_notes: 'Réapprovisionnement automatique ERP Pharma-Garde (seuil min atteint)',
          p_delivery_address: pharm.address || pharm.city || 'Officine'
        });
        if (!error && data && data.ok) okCount++;
      }
      if (okCount > 0) {
        toast(`✅ ${okCount} commande(s) B2B transmise(s) au(x) grossiste(s) !`, 'success');
      } else {
        toast('❌ Impossible de créer la commande B2B. Vérifiez le catalogue grossiste.', 'error');
      }
    } finally {
      reorderInFlight = false;
      if (btn) { btn.disabled = false; btn.textContent = '🛒 Commander la Sélection chez les Grossistes (1 Clic)'; }
    }
  }

  // ── Rendu UI Principal ────────────────────────────────────────
  function renderPosSearchResults(query) {
    const host = document.getElementById('erp-pos-search-results');
    if (!host) return;
    const q = String(query || '').trim().toLowerCase();
    const stock = getStock();
    const matches = (q
      ? stock.filter((s) =>
          String(s.product_name || s.name || '').toLowerCase().includes(q) ||
          String(s.dci || '').toLowerCase().includes(q) ||
          String(s.barcode || '').toLowerCase() === q)
      : stock
    ).slice(0, 8);

    if (matches.length === 0) {
      host.innerHTML = q
        ? `<div style="font-size:12px; color:#94a3b8; padding:8px;">Aucun article trouvé dans votre stock pour « ${esc(q)} ». Utilisez l'ajout libre ci-dessous.</div>`
        : '<div style="font-size:12px; color:#94a3b8; padding:8px;">Tapez un nom de médicament, une DCI ou scannez un code-barres EAN/CIP.</div>';
      return;
    }

    host.innerHTML = matches.map((m) => {
      const pname = m.product_name || m.name || 'Produit';
      const price = Number(m.unit_price || m.price || 0);
      const qty = m.quantity != null ? Number(m.quantity) : (m.in_stock ? 'En stock' : 0);
      return `
        <button type="button" data-erp-action="add-stock-item"
          data-stock-id="${esc(m.id || '')}"
          data-name="${esc(pname)}"
          data-dci="${esc(m.dci || '')}"
          data-price="${price}"
          data-ctrl="${m.is_controlled ? '1' : '0'}"
          data-tva="${Number(m.tva_rate || 0)}"
          style="width:100%; display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px 10px; border-radius:9px; background:rgba(15,23,42,0.75); border:1px solid rgba(56,189,248,0.22); color:#f8fafc; cursor:pointer; text-align:left; font-size:12.5px;">
          <span><strong>💊 ${esc(pname)}</strong> ${m.is_controlled ? '<span style="color:#f87171;font-size:10px;font-weight:900;">⚖️ STUP</span>' : ''}<br><small style="color:#94a3b8;">Stock : ${esc(qty)}${m.dci ? ' · ' + esc(m.dci) : ''}</small></span>
          <strong style="color:#34d399; white-space:nowrap;">${price > 0 ? fmtMoney(price) : 'Prix libre'} +</strong>
        </button>
      `;
    }).join('');
  }

  function renderPosCartAndSummary() {
    const cartEl = document.getElementById('erp-pos-cart-list');
    const sumEl = document.getElementById('erp-pos-summary');
    const narcBox = document.getElementById('erp-pos-narc-box');
    const opts = readPosFormOptions();
    const t = computePosTotals(cart, opts);

    if (narcBox) narcBox.style.display = t.hasControlled ? 'block' : 'none';

    if (cartEl) {
      cartEl.innerHTML = cart.length === 0
        ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12.5px;">Panier vide — sélectionnez un produit à gauche ou scannez son code-barres.</div>'
        : cart.map((it, idx) => `
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:8px; border-radius:9px; background:rgba(0,0,0,0.25); border:1px solid ${it.is_controlled ? 'rgba(239,68,68,0.45)' : 'rgba(148,163,184,0.2)'}; margin-bottom:6px; flex-wrap:wrap;">
              <div style="flex:1; min-width:150px;">
                <div style="font-weight:800; color:#fff; font-size:13px;">${esc(it.product_name)} ${it.is_controlled ? '<span style="color:#f87171;font-size:10px;">⚖️ CONTRÔLÉ</span>' : ''}</div>
                <div style="display:flex; gap:6px; align-items:center; margin-top:4px; font-size:11.5px; color:#cbd5e1;">
                  <span>P.U. :</span>
                  <input type="number" class="form-input" data-erp-input="cart-price" data-idx="${idx}" value="${it.unit_price}" min="0" style="width:92px; min-height:28px; padding:2px 6px; font-size:12px;">
                  <span>FCFA</span>
                </div>
              </div>
              <div style="display:flex; align-items:center; gap:5px;">
                <button type="button" class="btn btn--sm btn--secondary" data-erp-action="cart-dec" data-idx="${idx}" style="padding:2px 8px;">−</button>
                <strong style="min-width:24px; text-align:center; color:#fbbf24;">${it.qty}</strong>
                <button type="button" class="btn btn--sm btn--secondary" data-erp-action="cart-inc" data-idx="${idx}" style="padding:2px 8px;">+</button>
                <button type="button" class="btn btn--sm" data-erp-action="cart-del" data-idx="${idx}" style="padding:2px 7px; background:rgba(239,68,68,0.16); color:#f87171; border:none;">✕</button>
              </div>
              <div style="font-weight:900; color:#34d399; min-width:86px; text-align:right;">${fmtMoney(it.qty * it.unit_price)}</div>
            </div>
          `).join('');
    }

    if (sumEl) {
      sumEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#cbd5e1; margin-bottom:4px;"><span>Sous-total brut :</span><strong>${fmtMoney(t.subtotal)}</strong></div>
        ${t.discount > 0 ? `<div style="display:flex; justify-content:space-between; font-size:12px; color:#fbbf24; margin-bottom:4px;"><span>Remise :</span><strong>− ${fmtMoney(t.discount)}</strong></div>` : ''}
        ${t.insurancePart > 0 ? `<div style="display:flex; justify-content:space-between; font-size:12.5px; color:#38bdf8; margin-bottom:4px;"><span>🛡️ Part Assureur (${t.covRate}%) :</span><strong>− ${fmtMoney(t.insurancePart)}</strong></div>` : ''}
        <div style="display:flex; justify-content:space-between; font-size:16px; font-weight:900; color:#34d399; padding:8px 0; border-top:1px dashed rgba(255,255,255,0.15); margin-top:4px;">
          <span>NET PATIENT À ENCAISSER :</span><span>${fmtMoney(t.patientDue)}</span>
        </div>
        ${(opts.payment_method === 'cash' && t.change > 0) ? `<div style="display:flex; justify-content:space-between; font-size:13px; color:#fbbf24; font-weight:800;"><span>💵 Monnaie à rendre :</span><span>${fmtMoney(t.change)}</span></div>` : ''}
      `;
    }
  }

  function renderPosPanel(host) {
    const pharm = getPharm();
    host.innerHTML = `
      ${!activeSession ? `
        <div style="margin-bottom:12px; padding:10px 14px; border-radius:10px; background:rgba(245,158,11,0.12); border:1px solid rgba(251,191,36,0.45); display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; font-size:12.5px; color:#fde68a;">
          <span>🔓 Aucune session de caisse ouverte (vous pouvez encaisser directement ou ouvrir votre fond de caisse pour le rapport Z-journalier).</span>
          <button type="button" class="btn btn--sm btn--primary" data-erp-action="switch-subtab" data-subtab="cash">Ouvrir la caisse →</button>
        </div>
      ` : `
        <div style="margin-bottom:12px; padding:9px 14px; border-radius:10px; background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.4); display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; font-size:12px; color:#a7f3d0;">
          <span>🟢 Caisse ouverte par <strong>${esc(activeSession.operator_name)}</strong> · ${Number(activeSession.total_sales_count || 0)} vente(s) · CA session : <strong>${fmtMoney(activeSession.total_gross_fcfa)}</strong></span>
          <button type="button" class="btn btn--sm btn--secondary" data-erp-action="switch-subtab" data-subtab="cash">🔐 Clôture Z</button>
        </div>
      `}

      ${lastReceiptSale ? `
        <div style="margin-bottom:12px; padding:10px 14px; border-radius:10px; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.45); display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; font-size:12.5px; color:#bae6fd;">
          <span>🧾 Dernier ticket validé : <strong>${esc(lastReceiptSale.sale_number)}</strong> — Net patient ${fmtMoney(lastReceiptSale.patient_due_fcfa)}</span>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn--sm btn--primary" data-erp-action="print-last-receipt" data-fmt="80mm">🖨️ Ticket 80mm</button>
            <button type="button" class="btn btn--sm btn--secondary" data-erp-action="print-last-receipt" data-fmt="a4">📄 Facture A4</button>
          </div>
        </div>
      ` : ''}

      <div class="pg-two-col-grid" style="gap:14px;">
        <div class="pharm-card">
          <h4 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#38bdf8;">🔎 Catalogue Officine &amp; Scan Code-Barres</h4>
          <input type="search" id="erp-pos-search" class="form-input" data-erp-input="pos-search" placeholder="Rechercher médicament, DCI ou scanner code-barres EAN/CIP + Entrée..." style="margin-bottom:10px;">
          <div id="erp-pos-search-results" style="display:flex; flex-direction:column; gap:6px; margin-bottom:14px;"></div>

          <div style="border-top:1px solid rgba(148,163,184,0.2); padding-top:12px;">
            <div style="font-size:12px; font-weight:800; color:#fbbf24; margin-bottom:8px;">➕ Ajout rapide hors-catalogue / produit libre</div>
            <div style="display:grid; grid-template-columns:1.5fr 0.8fr 0.6fr; gap:6px; margin-bottom:8px;">
              <input type="text" id="erp-custom-name" class="form-input" placeholder="Nom produit (ex: Paracétamol 500)">
              <input type="number" id="erp-custom-price" class="form-input" placeholder="Prix FCFA" min="0">
              <input type="number" id="erp-custom-qty" class="form-input" value="1" min="1">
            </div>
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <label style="display:flex; align-items:center; gap:6px; font-size:11.5px; color:#fca5a5; cursor:pointer;">
                <input type="checkbox" id="erp-custom-ctrl" style="accent-color:#ef4444;">
                <span>⚖️ Stupéfiant / Liste I-II (ordonnancier)</span>
              </label>
              <button type="button" class="btn btn--sm btn--secondary" data-erp-action="add-custom-item">➕ Ajouter au panier</button>
            </div>
          </div>
        </div>

        <div class="pharm-card">
          <h4 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#34d399;">🛒 Panier Comptoir &amp; Tiers-Payant</h4>
          <div id="erp-pos-cart-list" style="margin-bottom:12px;"></div>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
            <input type="text" id="erp-pos-customer" class="form-input" placeholder="Nom client / patient">
            <input type="text" id="erp-pos-rxcode" class="form-input" placeholder="Code Ordonnance ORD-* (opt.)" style="text-transform:uppercase; font-family:monospace;">
          </div>

          <div style="padding:10px; border-radius:10px; background:rgba(56,189,248,0.08); border:1px solid rgba(56,189,248,0.28); margin-bottom:10px;">
            <div style="font-size:11.5px; font-weight:800; color:#7dd3fc; margin-bottom:6px;">🛡️ Tiers-Payant CNPS &amp; Assurances Mutuelles</div>
            <div style="display:grid; grid-template-columns:1.4fr 0.6fr; gap:6px; margin-bottom:6px;">
              <select id="erp-pos-insurer" class="form-input form-select" data-erp-change="pos-recalc" style="font-size:12px;">
                <option value="">Sans tiers-payant (100% patient)</option>
                ${INSURERS_CM.map((ins) => `<option value="${esc(ins)}">${esc(ins)}</option>`).join('')}
              </select>
              <select id="erp-pos-covrate" class="form-input form-select" data-erp-change="pos-recalc" style="font-size:12px;">
                <option value="0">0%</option>
                <option value="50">50%</option>
                <option value="70">70%</option>
                <option value="80" selected>80%</option>
                <option value="90">90%</option>
                <option value="100">100%</option>
              </select>
            </div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px;">
              <input type="text" id="erp-pos-policy" class="form-input" placeholder="N° Police / Matricule CNPS" style="font-size:12px;">
              <input type="text" id="erp-pos-pec" class="form-input" placeholder="N° Prise en charge (PEC)" style="font-size:12px;">
            </div>
          </div>

          <div id="erp-pos-narc-box" style="display:none; padding:10px; border-radius:10px; background:rgba(239,68,68,0.1); border:1px solid rgba(239,68,68,0.45); margin-bottom:10px;">
            <div style="font-size:11.5px; font-weight:900; color:#fca5a5; margin-bottom:6px;">⚖️ Mentions Obligatoires Ordonnancier Stupéfiants (DPML/ONPC)</div>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-bottom:6px;">
              <input type="text" id="erp-pos-narcdoc" class="form-input" placeholder="N° CNI / Passeport patient *" style="font-size:12px;">
              <input type="text" id="erp-pos-narcpresc" class="form-input" placeholder="Dr Prescripteur *" style="font-size:12px;">
            </div>
            <input type="text" id="erp-pos-narconmc" class="form-input" placeholder="N° ONMC prescripteur (optionnel)" style="font-size:12px;">
          </div>

          <div style="display:grid; grid-template-columns:1fr 1fr 1fr; gap:6px; margin-bottom:10px;">
            <select id="erp-pos-paymethod" class="form-input form-select" data-erp-change="pos-recalc" style="font-size:12px;">
              <option value="cash">💵 Espèces FCFA</option>
              <option value="momo">📱 MTN MoMo</option>
              <option value="om">🟠 Orange Money</option>
              <option value="card">💳 Carte / TPE</option>
              <option value="mixed">🔀 Mixte</option>
            </select>
            <input type="number" id="erp-pos-discount" class="form-input" data-erp-input="pos-recalc" placeholder="Remise F" min="0" value="0" style="font-size:12px;">
            <input type="number" id="erp-pos-tendered" class="form-input" data-erp-input="pos-recalc" placeholder="Montant reçu F" min="0" style="font-size:12px;">
          </div>
          <input type="hidden" id="erp-pos-operator" value="${esc((pharm && pharm.manager_name) || 'Comptoir')}">
          <input type="hidden" id="erp-pos-patcode" value="">
          <input type="hidden" id="erp-pos-notes" value="">

          <div id="erp-pos-summary" style="padding:10px; border-radius:10px; background:rgba(0,0,0,0.3); margin-bottom:10px;"></div>
          <button type="button" id="erp-pos-submit-btn" class="btn btn--primary btn--block" data-erp-action="submit-sale" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:900; font-size:14px;">
            ✅ Encaisser &amp; Déduire Stock FEFO
          </button>
        </div>
      </div>

      <div class="pharm-card" style="margin-top:14px;">
        <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#fbbf24;">🧾 Ventes Comptoir Récentes (${recentSales.length})</h4>
        ${recentSales.length === 0
          ? '<div style="text-align:center; padding:16px; color:#94a3b8; font-size:12.5px;">Aucune vente comptoir enregistrée pour le moment.</div>'
          : `<div style="display:flex; flex-direction:column; gap:8px; max-height:300px; overflow-y:auto;">
              ${recentSales.slice(0, 15).map((s) => `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; padding:9px 11px; border-radius:9px; background:rgba(15,23,42,0.7); border:1px solid rgba(148,163,184,0.2); font-size:12px;">
                  <div>
                    <strong style="color:#fbbf24; font-family:monospace;">${esc(s.sale_number)}</strong>
                    · <span style="color:#fff; font-weight:700;">${esc(s.customer_name || 'Client comptoir')}</span>
                    ${s.insurer_name ? `<span class="chip chip--blue" style="font-size:10px; margin-left:4px;">🛡️ ${esc(s.insurer_name)} (${Number(s.coverage_rate || 0)}%)</span>` : ''}
                    <div style="color:#94a3b8; font-size:11px; margin-top:2px;">${esc(fmtDateTime(s.created_at))} · ${(s.items_json || []).length} article(s) · Net patient : <strong style="color:#34d399;">${fmtMoney(s.patient_due_fcfa)}</strong>${Number(s.insurance_part_fcfa) > 0 ? ' · Part assureur : <strong style="color:#38bdf8;">' + fmtMoney(s.insurance_part_fcfa) + '</strong>' : ''}</div>
                  </div>
                  <div style="display:flex; gap:6px;">
                    <button type="button" class="btn btn--sm btn--secondary" data-erp-action="print-sale" data-id="${esc(s.id)}" data-fmt="80mm">🖨️ 80mm</button>
                    <button type="button" class="btn btn--sm btn--secondary" data-erp-action="print-sale" data-id="${esc(s.id)}" data-fmt="a4">📄 A4</button>
                  </div>
                </div>
              `).join('')}
            </div>`}
      </div>
    `;
    renderPosSearchResults('');
    renderPosCartAndSummary();
  }

  function renderCashPanel(host) {
    const pharm = getPharm();
    host.innerHTML = `
      <div class="pg-two-col-grid" style="gap:14px;">
        <div class="pharm-card">
          <h4 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#34d399;">🔐 Gestion de Caisse (X / Clôture Z-Journalier)</h4>
          ${!activeSession ? `
            <p style="font-size:12.5px; color:#cbd5e1; margin-bottom:12px;">Ouvrez une session de caisse pour suivre les encaissements (Espèces, MoMo, OM, Tiers-Payant) et générer votre rapport Z officiel en fin de journée.</p>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="erp-cash-op">Caissier / Pharmacien *</label>
              <input type="text" id="erp-cash-op" class="form-input" value="${esc((pharm && pharm.manager_name) || 'Titulaire')}">
            </div>
            <div class="form-group" style="margin-bottom:12px;">
              <label class="form-label" for="erp-cash-float">Fond de caisse initial (FCFA)</label>
              <input type="number" id="erp-cash-float" class="form-input" value="0" min="0">
            </div>
            <button type="button" class="btn btn--primary btn--block" data-erp-action="open-cash">🟢 Ouvrir la Session de Caisse</button>
          ` : `
            <div style="padding:10px 12px; border-radius:10px; background:rgba(16,185,129,0.1); border:1px solid rgba(16,185,129,0.4); margin-bottom:12px; font-size:12.5px;">
              <div><strong>Session active :</strong> ${esc(activeSession.operator_name)} (ouverte le ${esc(fmtDateTime(activeSession.opened_at))})</div>
              <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; margin-top:8px;">
                <div>Ventes : <strong>${Number(activeSession.total_sales_count || 0)}</strong></div>
                <div>CA Net : <strong style="color:#34d399;">${fmtMoney(activeSession.total_gross_fcfa)}</strong></div>
                <div>Fond initial : <strong>${fmtMoney(activeSession.opening_float)}</strong></div>
                <div>Espèces attendues : <strong style="color:#fbbf24;">${fmtMoney(activeSession.expected_cash)}</strong></div>
                <div>MTN MoMo : <strong>${fmtMoney(activeSession.total_momo_fcfa)}</strong></div>
                <div>Orange Money : <strong>${fmtMoney(activeSession.total_om_fcfa)}</strong></div>
                <div>Carte / Mixte : <strong>${fmtMoney(activeSession.total_card_fcfa)}</strong></div>
                <div>Part Assureurs : <strong style="color:#38bdf8;">${fmtMoney(activeSession.total_insurance_fcfa)}</strong></div>
              </div>
            </div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="erp-cash-counted">Montant espèces physiquement compté en tiroir (FCFA) *</label>
              <input type="number" id="erp-cash-counted" class="form-input" value="${Number(activeSession.expected_cash || 0)}" min="0">
            </div>
            <div class="form-group" style="margin-bottom:12px;">
              <label class="form-label" for="erp-cash-notes">Observations de clôture (optionnel)</label>
              <input type="text" id="erp-cash-notes" class="form-input" placeholder="Ex : Versement banque effectué, RAS">
            </div>
            <button type="button" class="btn btn--primary btn--block" data-erp-action="close-cash" style="background:linear-gradient(135deg,#f59e0b,#d97706); color:#000; font-weight:900;">
              🔐 Clôturer &amp; Générer le Rapport Z-Journalier
            </button>
          `}
        </div>

        <div class="pharm-card">
          <h4 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#fbbf24;">📜 Historique des Clôtures Z (${closedSessions.length})</h4>
          ${closedSessions.length === 0
            ? '<div style="text-align:center; padding:20px; color:#94a3b8; font-size:12.5px;">Aucune clôture Z archivée.</div>'
            : `<div style="display:flex; flex-direction:column; gap:8px; max-height:380px; overflow-y:auto;">
                ${closedSessions.map((z) => {
                  const v = Number(z.cash_variance || 0);
                  return `
                    <div style="padding:10px; border-radius:10px; background:rgba(15,23,42,0.7); border:1px solid rgba(148,163,184,0.22); font-size:12px;">
                      <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap;">
                        <strong style="color:#fbbf24; font-family:monospace;">${esc(z.z_report_number || 'Z')}</strong>
                        <span style="color:${v === 0 ? '#34d399' : '#f87171'}; font-weight:800;">Écart : ${v > 0 ? '+' : ''}${fmtMoney(v)}</span>
                      </div>
                      <div style="color:#cbd5e1; margin:4px 0;">${esc(z.operator_name)} · ${esc(fmtDateTime(z.closed_at))} · ${Number(z.total_sales_count || 0)} ventes · CA <strong>${fmtMoney(z.total_gross_fcfa)}</strong></div>
                      <button type="button" class="btn btn--sm btn--secondary" data-erp-action="print-z" data-id="${esc(z.id)}">🖨️ Imprimer Rapport Z</button>
                    </div>
                  `;
                }).join('')}
              </div>`}
        </div>
      </div>
    `;
  }

  function renderCompliancePanel(host) {
    const bd = bordereauData || { month: currentMonthStr(), insurer: 'Tous assureurs', count: 0, total_insurance_fcfa: 0, total_patient_fcfa: 0, rows: [] };
    host.innerHTML = `
      <div class="pg-two-col-grid" style="gap:14px;">
        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
            <h4 style="margin:0; font-size:14.5px; font-weight:800; color:#f87171;">⚖️ Ordonnancier Stupéfiants (Registre Immuable)</h4>
            <button type="button" class="btn btn--sm btn--secondary" data-erp-action="export-narc-csv">📥 CSV DPML</button>
          </div>
          <p style="font-size:11.5px; color:#94a3b8; margin-bottom:10px;">Chaque dispensation d'un produit contrôlé (liste I/II) au comptoir POS est inscrite automatiquement de manière infalsifiable (RLS sans modification/suppression).</p>
          ${narcoticsRows.length === 0
            ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12.5px;">Aucune écriture à l\'ordonnancier pour le moment.</div>'
            : `<div style="display:flex; flex-direction:column; gap:7px; max-height:420px; overflow-y:auto;">
                ${narcoticsRows.map((n) => `
                  <div style="padding:9px 11px; border-radius:9px; background:rgba(239,68,68,0.08); border:1px solid rgba(239,68,68,0.35); font-size:12px;">
                    <div style="display:flex; justify-content:space-between; gap:6px;">
                      <strong style="color:#fca5a5; font-family:monospace;">${esc(n.entry_number)}</strong>
                      <span style="color:#94a3b8; font-size:11px;">${esc(fmtDateTime(n.created_at))}</span>
                    </div>
                    <div style="font-weight:800; color:#fff; margin-top:2px;">💊 ${esc(n.product_name)} × ${Number(n.qty_dispensed || 0)} ${n.batch_no ? '(Lot ' + esc(n.batch_no) + ')' : ''}</div>
                    <div style="color:#cbd5e1; font-size:11.5px; margin-top:2px;">Patient : <strong>${esc(n.patient_fullname)}</strong> (Pièce : ${esc(n.patient_id_doc)}) · Prescripteur : <strong>${esc(n.prescriber_name)}</strong>${n.prescriber_onmc ? ' [' + esc(n.prescriber_onmc) + ']' : ''}</div>
                  </div>
                `).join('')}
              </div>`}
        </div>

        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
            <h4 style="margin:0; font-size:14.5px; font-weight:800; color:#38bdf8;">🛡️ Bordereaux Tiers-Payant (CNPS &amp; Mutuelles)</h4>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn--sm btn--primary" data-erp-action="print-bordereau">🖨️ PDF</button>
              <button type="button" class="btn btn--sm btn--secondary" data-erp-action="export-bordereau-csv">📥 CSV</button>
            </div>
          </div>
          <div style="display:grid; grid-template-columns:1.2fr 0.8fr auto; gap:6px; margin-bottom:10px;">
            <select id="erp-bord-insurer" class="form-input form-select" style="font-size:12px;">
              <option value="">Tous les assureurs</option>
              ${INSURERS_CM.map((ins) => `<option value="${esc(ins)}" ${bd.insurer === ins ? 'selected' : ''}>${esc(ins)}</option>`).join('')}
            </select>
            <input type="month" id="erp-bord-month" class="form-input" value="${esc(bd.month || currentMonthStr())}" style="font-size:12px;">
            <button type="button" class="btn btn--sm btn--secondary" data-erp-action="load-bordereau">Filtrer</button>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:10px;">
            <div style="padding:10px; border-radius:9px; background:rgba(56,189,248,0.12); text-align:center;">
              <div style="font-size:10.5px; color:#94a3b8; font-weight:800;">PART ASSUREURS À RÉCLAMER</div>
              <div style="font-size:18px; font-weight:900; color:#38bdf8;">${fmtMoney(bd.total_insurance_fcfa)}</div>
            </div>
            <div style="padding:10px; border-radius:9px; background:rgba(16,185,129,0.12); text-align:center;">
              <div style="font-size:10.5px; color:#94a3b8; font-weight:800;">DOSSIERS (${Number(bd.count || 0)}) · TICKET MOD.</div>
              <div style="font-size:18px; font-weight:900; color:#34d399;">${fmtMoney(bd.total_patient_fcfa)}</div>
            </div>
          </div>
          ${(bd.rows || []).length === 0
            ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12.5px;">Aucune vente tiers-payant sur cette période.</div>'
            : `<div style="display:flex; flex-direction:column; gap:6px; max-height:310px; overflow-y:auto;">
                ${bd.rows.map((r) => `
                  <div style="padding:8px 10px; border-radius:9px; background:rgba(15,23,42,0.7); border:1px solid rgba(56,189,248,0.25); font-size:12px; display:flex; justify-content:space-between; gap:8px;">
                    <div><strong>${esc(r.customer_name)}</strong> · <span style="color:#7dd3fc;">${esc(r.insurer_name)}</span><div style="color:#94a3b8; font-size:11px;">${esc(r.sale_number)} · PEC ${esc(r.pec_number || '—')} (${Number(r.coverage_rate || 0)}%)</div></div>
                    <strong style="color:#38bdf8; white-space:nowrap;">${fmtMoney(r.insurance_part_fcfa)}</strong>
                  </div>
                `).join('')}
              </div>`}
        </div>
      </div>
    `;
  }

  function renderReplenishmentPanel(host) {
    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
          <div>
            <h4 style="margin:0; font-size:15px; font-weight:800; color:#34d399;">🚚 Suggestions Automatiques de Réapprovisionnement Grossistes</h4>
            <div style="font-size:12px; color:#94a3b8;">Calcul serveur sur vos seuils min &amp; vitesse de vente (30j), croisé automatiquement avec le meilleur prix HT grossiste en stock.</div>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn--sm btn--secondary" data-erp-action="refresh-replenish">🔄 Recalculer</button>
            <button type="button" id="erp-rep-order-btn" class="btn btn--sm btn--primary" data-erp-action="order-replenish" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:800;">
              🛒 Commander la Sélection chez les Grossistes (1 Clic)
            </button>
          </div>
        </div>
        ${replenishSuggestions.length === 0
          ? '<div style="text-align:center; padding:22px; color:#94a3b8; font-size:12.5px;">✅ Tous vos articles suivis sont au-dessus de leur seuil d\'alerte minimum.</div>'
          : `<div style="display:flex; flex-direction:column; gap:8px;">
              ${replenishSuggestions.map((s, idx) => `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.72); border:1px solid ${s.current_qty === 0 ? 'rgba(239,68,68,0.45)' : 'rgba(251,191,36,0.35)'}; font-size:12.5px;">
                  <label style="display:flex; align-items:center; gap:8px; flex:1; min-width:210px; cursor:pointer;">
                    <input type="checkbox" class="erp-rep-check" data-idx="${idx}" ${s.wholesaler_id ? 'checked' : 'disabled'} style="accent-color:#10b981;">
                    <span>
                      <strong style="color:#fff;">💊 ${esc(s.product_name)}</strong>
                      <div style="font-size:11px; color:#cbd5e1;">Stock : <strong style="color:${s.current_qty === 0 ? '#f87171' : '#fbbf24'};">${Number(s.current_qty || 0)}</strong> (Seuil ${Number(s.min_threshold || 5)}) · Vendus 30j : ${Number(s.sold_period || 0)}</div>
                    </span>
                  </label>
                  <div style="font-size:12px; color:#7dd3fc;">
                    ${s.wholesaler_id
                      ? `🏭 <strong>${esc(s.wholesaler_name)}</strong> · ${fmtMoney(s.wholesale_price)} HT`
                      : '<span style="color:#94a3b8;">Aucun grossiste en stock</span>'}
                  </div>
                  <div style="display:flex; align-items:center; gap:6px;">
                    <span style="font-size:11px; color:#94a3b8;">Qté cmd :</span>
                    <input type="number" class="form-input erp-rep-qty" data-idx="${idx}" value="${Number(s.suggested_qty || 10)}" min="1" style="width:74px; min-height:32px; padding:4px 8px; font-size:12px;">
                  </div>
                </div>
              `).join('')}
            </div>`}
      </div>

      <div class="pharm-card">
        <h4 style="margin:0 0 10px; font-size:14px; font-weight:800; color:#fbbf24;">📒 Journal Immuable des Mouvements de Stock (${stockMovements.length})</h4>
        ${stockMovements.length === 0
          ? '<div style="text-align:center; padding:16px; color:#94a3b8; font-size:12px;">Aucun mouvement enregistré pour le moment.</div>'
          : `<div style="display:flex; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto;">
              ${stockMovements.slice(0, 30).map((m) => `
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 10px; border-radius:8px; background:rgba(0,0,0,0.22); font-size:12px;">
                  <div><strong style="color:#fff;">${esc(m.product_name)}</strong> ${m.batch_no ? '<span style="color:#fbbf24;">[Lot ' + esc(m.batch_no) + ']</span>' : ''} · <span style="color:#94a3b8;">${esc(m.movement_type)} · ${esc(m.ref_code || '')}</span></div>
                  <div style="font-weight:900; color:${Number(m.qty_delta) < 0 ? '#f87171' : '#34d399'};">${Number(m.qty_delta) > 0 ? '+' : ''}${Number(m.qty_delta)} · <small style="color:#94a3b8;font-weight:500;">${esc(fmtDateTime(m.created_at))}</small></div>
                </div>
              `).join('')}
            </div>`}
      </div>
    `;
  }

  function renderActiveSubpanel() {
    const body = document.getElementById('erp-subpanel-host');
    if (!body) return;
    document.querySelectorAll('[data-erp-subtab]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-erp-subtab') === activeSubtab);
    });
    if (activeSubtab === 'pos') renderPosPanel(body);
    else if (activeSubtab === 'cash') renderCashPanel(body);
    else if (activeSubtab === 'compliance') renderCompliancePanel(body);
    else if (activeSubtab === 'replenishment') renderReplenishmentPanel(body);
  }

  async function switchSubtab(tab) {
    activeSubtab = tab || 'pos';
    renderActiveSubpanel();
    if (activeSubtab === 'pos' || activeSubtab === 'cash') {
      await syncCashAndSales().catch(() => {});
    } else if (activeSubtab === 'compliance') {
      await syncCompliance(null, currentMonthStr()).catch(() => {});
    } else if (activeSubtab === 'replenishment') {
      await syncReplenishment().catch(() => {});
    }
    renderActiveSubpanel();
  }

  function bindDelegation() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-erp-action]');
      if (!el) return;
      const act = el.getAttribute('data-erp-action');

      if (act === 'switch-subtab') {
        switchSubtab(el.getAttribute('data-subtab'));
      } else if (act === 'add-stock-item') {
        addProductToCart({
          stock_id: el.getAttribute('data-stock-id') || null,
          product_name: el.getAttribute('data-name') || '',
          dci: el.getAttribute('data-dci') || '',
          unit_price: Number(el.getAttribute('data-price') || 0),
          is_controlled: el.getAttribute('data-ctrl') === '1',
          tva_rate: Number(el.getAttribute('data-tva') || 0),
          qty: 1
        });
      } else if (act === 'add-custom-item') {
        const name = (document.getElementById('erp-custom-name')?.value || '').trim();
        const price = Number(document.getElementById('erp-custom-price')?.value || 0);
        const qty = parseInt(document.getElementById('erp-custom-qty')?.value, 10) || 1;
        const ctrl = !!document.getElementById('erp-custom-ctrl')?.checked;
        if (!name) { toast('⚠️ Indiquez le nom du produit.', 'error'); return; }
        addProductToCart({ product_name: name, unit_price: price, qty, is_controlled: ctrl });
        if (document.getElementById('erp-custom-name')) document.getElementById('erp-custom-name').value = '';
        if (document.getElementById('erp-custom-price')) document.getElementById('erp-custom-price').value = '';
        if (document.getElementById('erp-custom-qty')) document.getElementById('erp-custom-qty').value = '1';
      } else if (act === 'cart-inc') {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        if (cart[idx]) { cart[idx].qty++; renderPosCartAndSummary(); }
      } else if (act === 'cart-dec') {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        if (cart[idx]) {
          if (cart[idx].qty > 1) cart[idx].qty--;
          else cart.splice(idx, 1);
          renderPosCartAndSummary();
        }
      } else if (act === 'cart-del') {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        if (cart[idx]) { cart.splice(idx, 1); renderPosCartAndSummary(); }
      } else if (act === 'submit-sale') {
        submitPosSale();
      } else if (act === 'print-last-receipt' && lastReceiptSale) {
        openSafePrintHtml(buildReceiptHtml(lastReceiptSale, getPharm(), el.getAttribute('data-fmt') || '80mm'));
      } else if (act === 'print-sale') {
        const sale = recentSales.find((s) => String(s.id) === String(el.getAttribute('data-id')));
        if (sale) openSafePrintHtml(buildReceiptHtml(sale, getPharm(), el.getAttribute('data-fmt') || '80mm'));
      } else if (act === 'open-cash') {
        openCashSessionAction();
      } else if (act === 'close-cash') {
        closeCashSessionAction();
      } else if (act === 'print-z') {
        const z = closedSessions.find((s) => String(s.id) === String(el.getAttribute('data-id')));
        if (z) openSafePrintHtml(buildZReportHtml(z, getPharm()));
      } else if (act === 'load-bordereau') {
        const ins = document.getElementById('erp-bord-insurer')?.value || null;
        const m = document.getElementById('erp-bord-month')?.value || currentMonthStr();
        syncCompliance(ins, m).then(() => renderActiveSubpanel()).catch(() => {});
      } else if (act === 'print-bordereau') {
        if (bordereauData) openSafePrintHtml(buildBordereauHtml(bordereauData, getPharm()));
      } else if (act === 'export-bordereau-csv') {
        const bd = bordereauData || { rows: [], month: currentMonthStr() };
        downloadCsvFile(
          `bordereau-tiers-payant-${bd.month || 'mois'}.csv`,
          ['Date', 'N° Vente', 'Patient', 'Assureur', 'Police', 'PEC', 'Taux %', 'Part Assureur FCFA', 'Ticket Modérateur FCFA'],
          (bd.rows || []).map((r) => [fmtDateTime(r.created_at), r.sale_number, r.customer_name, r.insurer_name, r.policy_number, r.pec_number, r.coverage_rate, r.insurance_part_fcfa, r.patient_due_fcfa])
        );
      } else if (act === 'export-narc-csv') {
        downloadCsvFile(
          `ordonnancier-stupefiants-${currentMonthStr()}.csv`,
          ['N° Registre', 'Date', 'Produit', 'Lot', 'Qté', 'Patient', 'CNI/Passeport', 'Prescripteur', 'ONMC', 'Code Ordonnance', 'Pharmacien'],
          narcoticsRows.map((n) => [n.entry_number, fmtDateTime(n.created_at), n.product_name, n.batch_no || '', n.qty_dispensed, n.patient_fullname, n.patient_id_doc, n.prescriber_name, n.prescriber_onmc || '', n.rx_code || '', n.pharmacist_name])
        );
      } else if (act === 'refresh-replenish') {
        syncReplenishment().then(() => renderActiveSubpanel()).catch(() => {});
      } else if (act === 'order-replenish') {
        placeGroupedReplenishmentOrders();
      }
    });

    document.addEventListener('input', (e) => {
      const el = e.target.closest('[data-erp-input]');
      if (!el) return;
      const act = el.getAttribute('data-erp-input');
      if (act === 'pos-search') {
        renderPosSearchResults(el.value);
      } else if (act === 'cart-price') {
        const idx = parseInt(el.getAttribute('data-idx'), 10);
        if (cart[idx]) {
          cart[idx].unit_price = Math.max(0, Math.round(Number(el.value) || 0));
          renderPosCartAndSummary();
        }
      } else if (act === 'pos-recalc') {
        renderPosCartAndSummary();
      }
    });

    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-erp-change]');
      if (!el) return;
      if (el.getAttribute('data-erp-change') === 'pos-recalc') renderPosCartAndSummary();
    });

    // Support douchette code-barres USB : touche Entrée dans #erp-pos-search ajoute le 1er résultat exact
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target && e.target.id === 'erp-pos-search') {
        const firstBtn = document.querySelector('#erp-pos-search-results [data-erp-action="add-stock-item"]');
        if (firstBtn) {
          e.preventDefault();
          firstBtn.click();
          e.target.value = '';
          renderPosSearchResults('');
        }
      }
    });
  }

  function mountAndRefresh() {
    bindDelegation();
    const host = document.getElementById('space-erp');
    if (!host) return;
    if (!document.getElementById('erp-subpanel-host')) {
      host.innerHTML = `
        <div class="pharm-pole-header">
          <div>
            <h2 class="pharm-pole-title"><span>🧾</span> Caisse POS, Tiers-Payant &amp; ERP Officine</h2>
            <p class="pharm-pole-desc">Vente au comptoir avec déduction stock FEFO, tiers-payant CNPS/mutuelles, ordonnancier réglementaire, clôture Z et réapprovisionnement auto.</p>
          </div>
        </div>
        <div class="pharm-subtabs">
          <button type="button" class="pharm-subtab-btn active" data-erp-action="switch-subtab" data-erp-subtab="pos" data-subtab="pos"><span>🛒</span> Caisse POS &amp; FEFO</button>
          <button type="button" class="pharm-subtab-btn" data-erp-action="switch-subtab" data-erp-subtab="cash" data-subtab="cash"><span>🔐</span> Clôture Z-Journalier</button>
          <button type="button" class="pharm-subtab-btn" data-erp-action="switch-subtab" data-erp-subtab="compliance" data-subtab="compliance"><span>⚖️</span> Ordonnancier &amp; Tiers-Payant</button>
          <button type="button" class="pharm-subtab-btn" data-erp-action="switch-subtab" data-erp-subtab="replenishment" data-subtab="replenishment"><span>🚚</span> Réappro Auto Grossistes</button>
        </div>
        <div id="erp-subpanel-host"></div>
      `;
    }
    switchSubtab(activeSubtab);
  }

  function cleanup() {
    cart = [];
    activeSession = null;
    closedSessions = [];
    recentSales = [];
    narcoticsRows = [];
    bordereauData = null;
    replenishSuggestions = [];
    stockMovements = [];
    lastReceiptSale = null;
    const host = document.getElementById('space-erp');
    if (host) host.innerHTML = '';
  }

  window.PGPharmacyERP = {
    mountAndRefresh,
    switchSubtab,
    computePosTotals,
    csvSafeCell,
    buildReceiptHtml,
    buildZReportHtml,
    buildBordereauHtml,
    cleanup
  };
})(window);
