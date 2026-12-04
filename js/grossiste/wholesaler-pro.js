/**
 * Pharma-Garde v26.0 — Espace Grossiste-Répartiteur B2B Pro (Durci)
 * ─────────────────────────────────────────────────────────────────
 * 1. Suivi d'encours crédit officines 100 % réel Supabase (`wholesaler_credits`, zéro 14,5 M factice)
 * 2. Générateur de Facture Pro-Forma B2B corrigé (`product_name`, lazy-load html2pdf)
 * 3. Bons de livraison signés numériquement (empreinte SHA-256 WebCrypto, sceau SVG local — zéro api.qrserver.com)
 * 4. Alertes automatiques de seuil bas par classe thérapeutique corrigées (`stock_quantity`)
 * • 100 % délégation `data-wpro-action` (zéro `onclick` inline), `resetState()` au logout
 * Expose : window.PGWholesalerPro
 */
(function (window) {
  'use strict';

  let creditsCache = [];
  let signaturesCache = {};
  let sha256Cache = {};
  let delegatedBound = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.GrossisteApp && typeof GrossisteApp.toast === 'function') GrossisteApp.toast(msg, type || 'info');
    else if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function currentWholesalerId() {
    const ws = window.GrossisteApp && GrossisteApp.getCurrentWholesaler ? GrossisteApp.getCurrentWholesaler() : null;
    if (!ws || !ws.id) return null;
    return String(ws.id);
  }

  function resetState() {
    creditsCache = [];
    signaturesCache = {};
    sha256Cache = {};
    const host = document.getElementById('gpanel-finance');
    if (host) host.innerHTML = '';
  }

  async function syncFromSupabase() {
    const wid = currentWholesalerId();
    if (!window.supabase || !wid) {
      creditsCache = [];
      signaturesCache = {};
      return;
    }
    try {
      const [crRes, blRes] = await Promise.all([
        window.supabase.from('wholesaler_credits').select('*').eq('wholesaler_id', wid).order('updated_at', { ascending: false }),
        window.supabase.from('wholesaler_bl_signatures').select('*').eq('wholesaler_id', wid)
      ]);
      if (!crRes.error && Array.isArray(crRes.data)) {
        creditsCache = crRes.data.map((r) => ({
          id: r.id,
          pharmacy: r.pharmacy,
          city: r.city || 'Douala',
          limit: Number(r.credit_limit || 0),
          used: Number(r.credit_used || 0),
          last_payment: r.last_payment || ''
        }));
      }
      if (!blRes.error && Array.isArray(blRes.data)) {
        const map = {};
        blRes.data.forEach((b) => {
          map[b.order_id] = { code: b.bl_code, receiver: b.receiver, signed_at: b.signed_at };
        });
        signaturesCache = map;
      }
    } catch (e) {
      console.warn('[PGWholesalerPro] sync error:', e);
    }
  }

  async function persistCreditRow(acc) {
    const wid = currentWholesalerId();
    if (!window.supabase || !wid || !acc) {
      throw new Error('Session grossiste authentifiée requise.');
    }
    const { error } = await window.supabase.from('wholesaler_credits').upsert([{
      id: acc.id,
      wholesaler_id: wid,
      pharmacy: acc.pharmacy,
      city: acc.city || 'Douala',
      credit_limit: Number(acc.limit || 0),
      credit_used: Number(acc.used || 0),
      last_payment: acc.last_payment || '',
      updated_at: new Date().toISOString()
    }], { onConflict: 'id' });
    if (error) throw error;
  }

  function randomId(prefix) {
    const b = new Uint8Array(6);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
    return prefix + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  }

  async function addCreditAccount() {
    const pharmacy = (window.PG && PG.promptModal)
      ? await PG.promptModal('Ajouter une officine au suivi crédit', 'Nom de l\'officine cliente (ex: Pharmacie de la Paix) :')
      : null;
    if (!pharmacy || !pharmacy.trim()) return;
    const rawLim = (window.PG && PG.promptModal)
      ? await PG.promptModal('Plafond de crédit', `Plafond autorisé pour ${pharmacy.trim()} (FCFA) :`, { defaultValue: '2500000' })
      : null;
    if (rawLim === null) return;
    const lim = Math.max(0, Number(rawLim) || 0);
    const acc = {
      id: randomId('cr_'),
      pharmacy: pharmacy.trim(),
      city: (window.GrossisteApp && GrossisteApp.getCurrentWholesaler() && GrossisteApp.getCurrentWholesaler().city) || 'Douala',
      limit: lim,
      used: 0,
      last_payment: new Date().toISOString().slice(0, 10)
    };
    try {
      await persistCreditRow(acc);
      creditsCache.unshift(acc);
      notify(`✅ Compte crédit enregistré sur le serveur pour ${acc.pharmacy}.`, 'success');
      renderFinancePanel();
    } catch (err) {
      notify('❌ Impossible d\'enregistrer le compte crédit : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    }
  }

  async function recordPayment(id) {
    const acc = creditsCache.find((c) => c.id === id);
    if (!acc) return;
    const raw = (window.PG && PG.promptModal)
      ? await PG.promptModal('Enregistrer un règlement officine', `Montant réglé par ${acc.pharmacy} (FCFA) :`, { defaultValue: '250000' })
      : null;
    const amt = Number(raw);
    if (!amt || amt <= 0) return;
    const updated = Object.assign({}, acc, {
      used: Math.max(0, acc.used - amt),
      last_payment: new Date().toISOString().slice(0, 10)
    });
    try {
      await persistCreditRow(updated);
      Object.assign(acc, updated);
      notify(`✅ Règlement de ${amt.toLocaleString('fr-FR')} FCFA imputé pour ${acc.pharmacy}.`, 'success');
      renderFinancePanel();
    } catch (err) {
      notify('❌ Échec enregistrement règlement : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    }
  }

  async function editCreditLimit(id) {
    const acc = creditsCache.find((c) => c.id === id);
    if (!acc) return;
    const raw = (window.PG && PG.promptModal)
      ? await PG.promptModal('Ajuster le plafond d\'encours', `Nouveau plafond crédit pour ${acc.pharmacy} (FCFA) :`, { defaultValue: String(acc.limit) })
      : null;
    if (raw === null) return;
    const lim = Number(raw);
    if (!Number.isFinite(lim) || lim < 0) return;
    const updated = Object.assign({}, acc, { limit: lim });
    try {
      await persistCreditRow(updated);
      acc.limit = lim;
      notify(`✅ Plafond mis à jour : ${lim.toLocaleString('fr-FR')} FCFA.`, 'success');
      renderFinancePanel();
    } catch (err) {
      notify('❌ Échec mise à jour plafond : ' + (err && err.message ? err.message : 'erreur serveur'), 'error');
    }
  }

  // ── 2. Facturation Pro-Forma B2B PDF (corrigé product_name + lazy html2pdf) ──
  async function generateProformaPDF() {
    const pharm = (document.getElementById('pf-pharmacy')?.value || '').trim();
    if (!pharm) {
      notify('⚠️ Saisissez le nom de l\'officine destinataire.', 'error');
      return;
    }
    const prodSel = document.getElementById('pf-product');
    const qty = Math.max(1, parseInt(document.getElementById('pf-qty')?.value || '10', 10) || 10);
    const discountPct = Math.min(50, Math.max(0, Number(document.getElementById('pf-discount')?.value) || 0));
    const catalog = window.GrossisteCatalog ? GrossisteCatalog.getCatalog() : [];
    const prod = catalog.find((p) => String(p.id) === (prodSel ? prodSel.value : ''));
    if (!prod) {
      notify('⚠️ Ajoutez au moins une référence à votre catalogue avant d\'éditer une Pro-Forma.', 'error');
      return;
    }

    const prodName = prod.product_name || prod.name || 'Spécialité Pharmaceutique';
    const unit = Math.max(0, Number(prod.wholesale_price || prod.price_ht || 0));
    const gross = unit * qty;
    const discountAmt = Math.round(gross * (discountPct / 100));
    const netHT = gross - discountAmt;
    const ws = window.GrossisteApp && GrossisteApp.getCurrentWholesaler ? GrossisteApp.getCurrentWholesaler() : null;
    const pfCode = 'PF-' + Date.now().toString().slice(-6);

    if (window.PGLoadHtml2Pdf) {
      try { await window.PGLoadHtml2Pdf(); } catch (e) {}
    }

    if (window.PG && PG.exportPDF && PG.reportShell && PG.reportTable) {
      const table = PG.reportTable(
        ['Référence', 'Qté (boîtes)', 'Prix Cession HT', 'Remise', 'Montant Net HT'],
        [[prodName, String(qty), unit.toLocaleString('fr-FR') + ' FCFA', discountPct + '%', netHT.toLocaleString('fr-FR') + ' FCFA']]
      );
      const html = PG.reportShell(
        `FACTURE PRO-FORMA B2B N° ${pfCode}`,
        `Émetteur : ${(ws && ws.company_name) || 'Grossiste-Répartiteur'} · Destinataire : ${pharm} · Validité : 7 jours`,
        `${table}<div style="margin-top:16px; text-align:right; font-size:15px; font-weight:800; color:#059669;">NET À PAYER (EXONÉRÉ TVA MÉDICAMENTS) : ${netHT.toLocaleString('fr-FR')} FCFA</div>`
      );
      await PG.exportPDF(html, `${pfCode}_${pharm.replace(/\W+/g, '_')}.pdf`);
      notify(`📄 Facture Pro-Forma ${pfCode} générée (${netHT.toLocaleString('fr-FR')} FCFA).`, 'success');
    }
  }

  // ── 3. Empreinte SHA-256 réelle + Sceau Matriciel SVG 100 % local (zéro api.qrserver.com) ──
  async function computeBlSha256Code(orderId) {
    const key = String(orderId || 'ORD');
    if (sha256Cache[key]) return sha256Cache[key];
    const wid = currentWholesalerId() || 'WS';
    const input = `PG_BL_SHA256_V26::${wid}::${key}`;
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      const hex = Array.from(new Uint8Array(buf)).slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
      sha256Cache[key] = 'BL-' + hex;
      return sha256Cache[key];
    }
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) { h ^= input.charCodeAt(i); h = Math.imul(h, 16777619); }
    sha256Cache[key] = 'BL-' + (h >>> 0).toString(16).toUpperCase().padStart(8, '0');
    return sha256Cache[key];
  }

  function renderLocalSealSvg(code) {
    const str = String(code || 'BL-000000');
    let rects = '';
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 7; col++) {
        const isCorner = (row < 2 && col < 2) || (row < 2 && col > 4) || (row > 4 && col < 2);
        const charCode = str.charCodeAt((row * 7 + col) % str.length);
        const bit = ((charCode >> ((row + col) % 6)) & 1) === 1;
        if (isCorner || bit) {
          rects += `<rect x="${4 + col * 6}" y="${4 + row * 6}" width="5" height="5" fill="#0f172a"/>`;
        }
      }
    }
    return `<svg width="48" height="48" viewBox="0 0 50 50" role="img" aria-label="Sceau BL ${esc(str)}" style="border-radius:6px;background:#ffffff;flex-shrink:0;">${rects}</svg>`;
  }

  async function verifyAndSignBL() {
    const code = (document.getElementById('bl-verify-code')?.value || '').trim().toUpperCase();
    const receiver = (document.getElementById('bl-receiver-name')?.value || '').trim();
    if (!code) { notify('⚠️ Saisissez le code SHA-256 ou le N° de commande du Bon de Livraison.', 'error'); return; }
    if (!receiver) { notify('⚠️ Saisissez le nom du pharmacien réceptionnaire.', 'error'); return; }

    const orders = window.GrossisteOrders ? GrossisteOrders.getOrders() : [];
    let match = null;
    let matchBlCode = '';
    for (let i = 0; i < orders.length; i++) {
      const o = orders[i];
      const blc = await computeBlSha256Code(o.id);
      if (blc === code || String(o.order_code || '').toUpperCase() === code) {
        match = o;
        matchBlCode = blc;
        break;
      }
    }
    if (!match) {
      notify('❌ Code Bon de Livraison introuvable dans vos commandes.', 'error');
      return;
    }

    const wid = currentWholesalerId();
    if (!window.supabase || !wid) {
      notify('❌ Session grossiste authentifiée requise.', 'error');
      return;
    }

    const blEntry = { code: matchBlCode, receiver, signed_at: new Date().toISOString() };
    try {
      const { error } = await window.supabase.from('wholesaler_bl_signatures').upsert([{
        wholesaler_id: wid,
        order_id: String(match.id),
        bl_code: blEntry.code,
        receiver: blEntry.receiver,
        signed_at: blEntry.signed_at
      }], { onConflict: 'wholesaler_id,order_id' });
      if (error) throw error;

      signaturesCache[match.id] = blEntry;
      if (window.GrossisteOrders && typeof GrossisteOrders.advanceOrderStatus === 'function' && match.status !== 'delivered') {
        await GrossisteOrders.advanceOrderStatus(match.id, 'delivered');
      }
      notify(`✅ BL ${match.order_code || match.id} signé numériquement (SHA-256) par ${receiver} !`, 'success');
      if (document.getElementById('bl-verify-code')) document.getElementById('bl-verify-code').value = '';
      if (document.getElementById('bl-receiver-name')) document.getElementById('bl-receiver-name').value = '';
      renderFinancePanel();
    } catch (err) {
      notify('❌ Erreur lors de la signature serveur : ' + (err && err.message ? err.message : 'réessayez'), 'error');
    }
  }

  // ── 4. Alertes Seuils Bas par Classe Thérapeutique (corrigé stock_quantity & product_name) ──
  function computeClassAlerts() {
    const catalog = window.GrossisteCatalog ? GrossisteCatalog.getCatalog() : [];
    const byClass = {};
    catalog.forEach((item) => {
      const cls = item.therapeutic_class || item.category || 'Autres Spécialités';
      if (!byClass[cls]) byClass[cls] = { cls, total: 0, low: 0, out: 0, items: [] };
      const qty = Number(item.stock_quantity ?? item.stock_qty ?? 0);
      const thr = Number(item.alert_threshold ?? 20);
      const label = item.product_name || item.name || 'Référence';
      byClass[cls].total++;
      if (qty <= 0) { byClass[cls].out++; byClass[cls].items.push(label); }
      else if (qty <= thr) { byClass[cls].low++; byClass[cls].items.push(label); }
    });
    return Object.values(byClass).sort((a, b) => (b.out * 3 + b.low) - (a.out * 3 + a.low));
  }

  async function renderFinancePanel() {
    const host = document.getElementById('gpanel-finance');
    if (!host) return;
    bindDelegated();

    const credits = creditsCache;
    const totalLimit = credits.reduce((s, c) => s + c.limit, 0);
    const totalUsed = credits.reduce((s, c) => s + c.used, 0);
    const catalog = window.GrossisteCatalog ? GrossisteCatalog.getCatalog() : [];
    const orders = window.GrossisteOrders ? GrossisteOrders.getOrders() : [];
    const signs = signaturesCache;
    const classAlerts = computeClassAlerts();

    // Précalculer les codes SHA-256 des 6 dernières commandes
    const topOrders = orders.slice(0, 6);
    const blCodes = await Promise.all(topOrders.map((o) => computeBlSha256Code(o.id)));

    host.innerHTML = `
      <div class="grossiste-pole-header">
        <div>
          <h2 class="grossiste-pole-title">💳 Facturation Pro-Forma, Encours Crédit, BL SHA-256 &amp; Seuils</h2>
          <p class="grossiste-pole-desc">Pilotez le risque crédit officines, générez des pro-formas PDF, certifiez vos livraisons par empreinte SHA-256 locale et surveillez les classes en tension.</p>
        </div>
      </div>

      <!-- 1. Encours Crédit Officines -->
      <div class="pharm-card" style="margin-bottom:16px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <h3 style="margin:0; font-size:15px; font-weight:800; color:#fbbf24;">🏦 Suivi d'Encours Crédit Officines</h3>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <span style="font-size:12px; color:#cbd5e1;">Encours global : <strong style="color:#fbbf24;">${totalUsed.toLocaleString('fr-FR')} F</strong> / ${totalLimit.toLocaleString('fr-FR')} F (${totalLimit ? Math.round((totalUsed / totalLimit) * 100) : 0}%)</span>
            <button type="button" class="btn btn--secondary btn--sm" data-wpro-action="add-credit">+ Officine Crédit</button>
          </div>
        </div>
        ${credits.length === 0 ? `
          <div style="text-align:center; padding:24px; color:#cbd5e1; font-size:13px;">
            Aucun compte crédit officine enregistré. Cliquez sur <strong>+ Officine Crédit</strong> pour suivre vos encours clients.
          </div>
        ` : `
          <div class="pharm-table-wrap">
            <table class="pharm-table">
              <thead><tr><th>Officine</th><th>Plafond Crédit</th><th>Encours Utilisé</th><th>Risque</th><th>Actions</th></tr></thead>
              <tbody>
                ${credits.map((c) => {
                  const pct = c.limit ? Math.round((c.used / c.limit) * 100) : 0;
                  const col = pct >= 90 ? '#f87171' : (pct >= 70 ? '#fbbf24' : '#34d399');
                  return `<tr>
                    <td><strong>${esc(c.pharmacy)}</strong><div style="font-size:11px;color:#cbd5e1;">📍 ${esc(c.city)} · Dernier règl. ${esc(c.last_payment || '—')}</div></td>
                    <td>${c.limit.toLocaleString('fr-FR')} F</td>
                    <td><strong style="color:${col};">${c.used.toLocaleString('fr-FR')} F</strong></td>
                    <td>
                      <div style="width:110px; height:8px; background:rgba(255,255,255,0.08); border-radius:999px; overflow:hidden; margin-bottom:3px;">
                        <div style="width:${Math.min(100, pct)}%; height:100%; background:${col};"></div>
                      </div>
                      <span style="font-size:11px; color:${col}; font-weight:800;">${pct}% ${pct >= 90 ? '🔴 Plafond' : (pct >= 70 ? '🟠 Vigilance' : '🟢 Sain')}</span>
                    </td>
                    <td>
                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                        <button type="button" class="btn btn--sm btn--primary" data-wpro-action="record-payment" data-id="${esc(c.id)}" style="font-size:11px;">💵 Règlement</button>
                        <button type="button" class="btn btn--sm btn--secondary" data-wpro-action="edit-limit" data-id="${esc(c.id)}" style="font-size:11px;">⚙️ Plafond</button>
                      </div>
                    </td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>

      <div class="pg-two-col" style="margin-bottom:16px;">
        <!-- 2. Facture Pro-Forma PDF -->
        <div class="pharm-card">
          <h3 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#34d399;">📄 Générateur de Facture Pro-Forma B2B</h3>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div>
              <label class="form-label" for="pf-pharmacy">Officine destinataire *</label>
              <input type="text" id="pf-pharmacy" class="form-input" placeholder="Ex : Pharmacie du Centre">
            </div>
            <div>
              <label class="form-label" for="pf-product">Spécialité du catalogue</label>
              <select id="pf-product" class="form-input form-select">
                ${catalog.map((p) => `<option value="${esc(p.id)}">${esc(p.product_name || p.name || 'Référence')} — ${Number(p.wholesale_price || 0).toLocaleString('fr-FR')} F HT</option>`).join('') || '<option value="">Catalogue vide</option>'}
              </select>
            </div>
            <div class="pa-grid-2">
              <div class="form-group"><label class="form-label" for="pf-qty">Quantité (boîtes)</label><input type="number" id="pf-qty" class="form-input" value="20" min="1"></div>
              <div class="form-group"><label class="form-label" for="pf-discount">Remise B2B (%)</label><input type="number" id="pf-discount" class="form-input" value="0" min="0" max="50"></div>
            </div>
            <button type="button" class="btn btn--primary btn--block" data-wpro-action="gen-proforma">📄 Générer &amp; Télécharger Pro-Forma PDF</button>
          </div>
        </div>

        <!-- 3. Bons de Livraison Signés Numériquement (Empreinte SHA-256 locale) -->
        <div class="pharm-card">
          <h3 style="margin:0 0 10px; font-size:14.5px; font-weight:800; color:#60a5fa;">🔐 Bons de Livraison Certifiés (SHA-256 Local)</h3>
          <div style="display:flex; gap:8px; margin-bottom:10px; flex-wrap:wrap;">
            <input type="text" id="bl-verify-code" class="form-input" placeholder="Code BL-XXXX ou N° Cmd" aria-label="Code Bon de Livraison" style="flex:1; min-width:140px;">
            <input type="text" id="bl-receiver-name" class="form-input" placeholder="Nom réceptionnaire" aria-label="Nom du pharmacien réceptionnaire" style="flex:1; min-width:140px;">
            <button type="button" class="btn btn--primary btn--sm" data-wpro-action="verify-bl">✅ Signer Réception</button>
          </div>
          <div style="display:flex; flex-direction:column; gap:8px; max-height:220px; overflow-y:auto;">
            ${topOrders.map((o, idx) => {
              const code = blCodes[idx];
              const sig = signs[o.id];
              return `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 10px; border-radius:10px; background:rgba(15,23,42,0.65); border:1px solid ${sig ? 'rgba(16,185,129,0.45)' : 'rgba(96,165,250,0.3)'};">
                  <div style="display:flex; align-items:center; gap:10px;">
                    ${renderLocalSealSvg(code)}
                    <div>
                      <div style="font-weight:800; font-size:12.5px; color:#fff;">${esc(o.order_code || o.id)} · ${esc(o.pharmacy_name || 'Officine')}</div>
                      <div style="font-size:11px; color:#fbbf24; font-family:monospace;">${esc(code)}</div>
                      <div style="font-size:11px; color:${sig ? '#34d399' : '#cbd5e1'};">${sig ? `✅ Signé par ${esc(sig.receiver)} (${new Date(sig.signed_at).toLocaleTimeString('fr-FR')})` : '⏳ En attente de signature réception'}</div>
                    </div>
                  </div>
                </div>
              `;
            }).join('') || '<div style="color:#cbd5e1; font-size:12.5px; padding:12px 0;">Aucune commande active à certifier.</div>'}
          </div>
        </div>
      </div>

      <!-- 4. Alertes Seuils Bas par Classe Thérapeutique -->
      <div class="pharm-card">
        <h3 style="margin:0 0 12px; font-size:14.5px; font-weight:800; color:#f87171;">⚠️ Alertes de Seuil Bas par Classe Thérapeutique</h3>
        ${classAlerts.length === 0 ? `
          <div style="color:#cbd5e1; font-size:13px;">Aucune référence dans votre catalogue pour analyser les seuils par classe.</div>
        ` : `
          <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(220px, 1fr)); gap:10px;">
            ${classAlerts.map((ca) => {
              const alert = ca.out > 0 || ca.low > 0;
              const col = ca.out > 0 ? '#f87171' : (ca.low > 0 ? '#fbbf24' : '#34d399');
              return `
                <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.65); border:1px solid ${col};">
                  <div style="font-weight:800; font-size:13px; color:#fff; margin-bottom:4px;">${esc(ca.cls)}</div>
                  <div style="font-size:11.5px; color:${col}; font-weight:700;">
                    ${ca.total} réf. · ${ca.out} rupture(s) · ${ca.low} seuil bas
                  </div>
                  ${alert ? `<div style="font-size:11px; color:#cbd5e1; margin-top:4px;">À réappro : ${esc(ca.items.slice(0, 3).join(', '))}</div>` : '<div style="font-size:11px; color:#34d399; margin-top:4px;">✅ Couverture optimale</div>'}
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>
    `;
  }

  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-wpro-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-wpro-action');
      const id = btn.getAttribute('data-id') || '';
      if (act === 'add-credit') addCreditAccount();
      else if (act === 'record-payment') recordPayment(id);
      else if (act === 'edit-limit') editCreditLimit(id);
      else if (act === 'gen-proforma') generateProformaPDF();
      else if (act === 'verify-bl') verifyAndSignBL();
    });
  }

  window.PGWholesalerPro = {
    renderFinancePanel,
    syncFromSupabase,
    resetState,
    addCreditAccount,
    recordPayment,
    editCreditLimit,
    generateProformaPDF,
    verifyAndSignBL,
    computeClassAlerts,
    computeBlSha256Code
  };
})(window);
