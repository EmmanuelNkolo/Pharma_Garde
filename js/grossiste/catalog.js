/**
 * Pharma-Garde v26.0 — Espace Grossiste : Catalogue & Stocks B2B (100 % Supabase)
 * • Zéro catalogue factice (`DEFAULT_CATALOG` supprimé)
 * • Toutes les mutations (ajout, édition, +50, rupture, suppression, import CSV)
 *   persistées sur `wholesaler_catalog` avec contrôle strict de `{ error }`
 * • Colonnes Import CSV alignées sur Export CSV (9 colonnes + détection en-tête)
 * • Lazy-loading PGReports / html2pdf, 100 % délégation `data-gcat-action` (zéro onclick)
 * Expose : window.GrossisteCatalog
 */
(function (window) {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  let catalogItems = [];
  let filterState = { query: '', category: 'all', stockStatus: 'all' };
  let delegatedBound = false;
  let isSavingModal = false;

  function esc(v) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') {
      return window.PGNetwork.escapeHtml(v);
    }
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function normalizeCatalogItem(item) {
    if (!item) return item;
    const qty = Math.max(0, Number(item.stock_quantity) || 0);
    const threshold = Math.max(0, Number(item.alert_threshold) || 20);
    const wPrice = Math.max(0, Number(item.wholesale_price) || 0);
    const pPrice = Math.max(0, Number(item.pharmacy_price || item.retail_price || 0));
    item.wholesale_price = wPrice;
    item.pharmacy_price = pPrice;
    item.retail_price = pPrice || Math.round(wPrice * 1.33);
    item.stock_quantity = qty;
    item.alert_threshold = threshold;
    item.in_stock = qty > 0 && item.in_stock !== false;
    item.cip_code = item.cip_code || item.product_code || '';
    item.product_code = item.product_code || item.cip_code || '';
    item.stock_status = qty <= 0 ? 'out_of_stock' : (qty <= threshold ? 'low_stock' : 'in_stock');
    return item;
  }

  function getActiveWholesalerId(explicitWs) {
    const ws = explicitWs || (window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler ? window.GrossisteApp.getCurrentWholesaler() : null);
    return ws && UUID_RE.test(String(ws.id || '')) ? String(ws.id) : null;
  }

  function resetState() {
    catalogItems = [];
    filterState = { query: '', category: 'all', stockStatus: 'all' };
    const tbody = document.getElementById('grossiste-catalog-tbody');
    if (tbody) tbody.innerHTML = '';
    const countEl = document.getElementById('catalog-count-label');
    if (countEl) countEl.textContent = '';
  }

  async function syncWithSupabase(wholesalerId) {
    if (!window.supabase) {
      catalogItems = [];
      return catalogItems;
    }
    try {
      let query = window.supabase
        .from('wholesaler_catalog')
        .select('*')
        .order('product_name', { ascending: true });
      if (wholesalerId && UUID_RE.test(String(wholesalerId))) {
        query = query.eq('wholesaler_id', wholesalerId);
      }
      const { data, error } = await query.limit(500);
      if (error) throw error;
      catalogItems = Array.isArray(data) ? data.map(normalizeCatalogItem) : [];
    } catch (e) {
      console.error('[GrossisteCatalog] sync error:', e);
      catalogItems = [];
    }
    return catalogItems;
  }

  async function loadCatalog(wholesalerId) {
    return syncWithSupabase(wholesalerId !== undefined ? wholesalerId : getActiveWholesalerId());
  }

  function getFilteredItems() {
    const q = (filterState.query || '').toLowerCase().trim();
    return catalogItems.filter((item) => {
      if (q) {
        const match = (item.product_name || '').toLowerCase().includes(q) ||
                      (item.dci || '').toLowerCase().includes(q) ||
                      (item.lab_name || '').toLowerCase().includes(q) ||
                      (item.product_code || '').toLowerCase().includes(q);
        if (!match) return false;
      }
      if (filterState.category !== 'all' && (item.category || '') !== filterState.category) {
        return false;
      }
      const qty = Number(item.stock_quantity) || 0;
      const threshold = Number(item.alert_threshold) || 20;
      if (filterState.stockStatus === 'in_stock' && qty <= 0) return false;
      if (filterState.stockStatus === 'low_stock' && (qty <= 0 || qty > threshold)) return false;
      if (filterState.stockStatus === 'rupture' && qty > 0) return false;
      if (filterState.stockStatus === 'promoted' && !item.is_promoted) return false;
      return true;
    });
  }

  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-gcat-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-gcat-action');
      const id = btn.getAttribute('data-id') || '';
      if (act === 'adjust') adjustStock(id, Number(btn.getAttribute('data-delta') || 50));
      else if (act === 'toggle-rupture') toggleRupture(id);
      else if (act === 'edit') openEditModal(id);
      else if (act === 'delete') deleteItem(id);
    });
  }

  function renderTable() {
    bindDelegated();
    const tbody = document.getElementById('grossiste-catalog-tbody');
    if (!tbody) return;

    const items = getFilteredItems();
    const countEl = document.getElementById('catalog-count-label');
    if (countEl) {
      countEl.textContent = `${items.length} référence(s) affichée(s) sur ${catalogItems.length}`;
    }

    if (items.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="7" style="padding:28px;text-align:center;color:#cbd5e1;">
            ${catalogItems.length === 0
              ? 'Votre catalogue B2B est vide. Cliquez sur <strong>+ Ajouter une Référence</strong> ou importez votre fichier CSV pour commencer.'
              : 'Aucune référence trouvée pour ces critères de recherche.'}
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = items.map((item) => {
      const qty = Number(item.stock_quantity) || 0;
      const threshold = Number(item.alert_threshold) || 20;
      let statusBadge = '';
      if (qty <= 0 || !item.in_stock) {
        statusBadge = '<span class="b2b-status-badge b2b-status--cancelled">🔴 Rupture (0)</span>';
      } else if (qty <= threshold) {
        statusBadge = `<span class="b2b-status-badge b2b-status--pending">🟠 Stock faible (${qty})</span>`;
      } else {
        statusBadge = `<span class="b2b-status-badge b2b-status--delivered">🟢 En stock (${qty.toLocaleString('fr-FR')})</span>`;
      }

      const marginPct = item.wholesale_price > 0 && item.pharmacy_price > item.wholesale_price
        ? Math.round(((item.pharmacy_price - item.wholesale_price) / item.wholesale_price) * 100)
        : 0;

      const safeId = esc(item.id);
      return `
        <tr>
          <td>
            <div style="font-weight:800;color:#fff;font-size:13.5px;">${esc(item.product_name)}</div>
            <div style="font-size:11px;color:#cbd5e1;">${esc(item.product_code || 'CIP-N/A')} · DCI : ${esc(item.dci || '—')}</div>
          </td>
          <td>
            <span style="font-weight:700;color:#93c5fd;">${esc(item.lab_name || '—')}</span>
            <div style="font-size:11px;color:#cbd5e1;">${esc(item.category || 'Médicament')}</div>
          </td>
          <td style="font-weight:900;color:#34d399;font-size:14px;">
            ${Number(item.wholesale_price || 0).toLocaleString('fr-FR')} FCFA
          </td>
          <td>
            <div style="font-weight:700;color:#e2e8f0;">${Number(item.pharmacy_price || 0).toLocaleString('fr-FR')} FCFA</div>
            ${marginPct > 0 ? `<div style="font-size:10.5px;color:#fbbf24;">Marge officine : +${marginPct}%</div>` : ''}
          </td>
          <td>${statusBadge}</td>
          <td>
            ${item.is_promoted && item.promo_offer
              ? `<span style="display:inline-block;padding:3px 8px;border-radius:999px;background:rgba(251,191,36,0.18);border:1px solid rgba(251,191,36,0.4);color:#fbbf24;font-size:11px;font-weight:800;">🎁 ${esc(item.promo_offer)}</span>`
              : `<span style="color:#cbd5e1;font-size:11.5px;">Standard (Min : ${Number(item.min_order_qty || 1)})</span>`}
          </td>
          <td>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button type="button" class="btn btn--secondary btn--sm" style="padding:4px 8px;font-size:11px;" data-gcat-action="adjust" data-id="${safeId}" data-delta="50" title="Ajouter +50 boîtes">+50</button>
              <button type="button" class="btn btn--secondary btn--sm" style="padding:4px 8px;font-size:11px;" data-gcat-action="toggle-rupture" data-id="${safeId}">
                ${qty > 0 ? 'Rupture' : 'Réappro'}
              </button>
              <button type="button" class="btn btn--ghost btn--sm" style="padding:4px 8px;font-size:11px;color:#fbbf24;" data-gcat-action="edit" data-id="${safeId}" aria-label="Modifier ${esc(item.product_name)}">✏️</button>
              <button type="button" class="btn btn--ghost btn--sm" style="padding:4px 8px;font-size:11px;color:#f87171;" data-gcat-action="delete" data-id="${safeId}" aria-label="Supprimer ${esc(item.product_name)}">🗑️</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  function setFilter(key, val) {
    filterState[key] = val;
    renderTable();
  }

  async function adjustStock(itemId, delta) {
    const wid = getActiveWholesalerId();
    const item = catalogItems.find((i) => String(i.id) === String(itemId));
    if (!item || !wid || !window.supabase) return;

    const newQty = Math.max(0, (Number(item.stock_quantity) || 0) + Number(delta));
    const newInStock = newQty > 0;
    const nowIso = new Date().toISOString();

    try {
      const { error } = await window.supabase
        .from('wholesaler_catalog')
        .update({ stock_quantity: newQty, in_stock: newInStock, updated_at: nowIso })
        .eq('id', item.id)
        .eq('wholesaler_id', wid);
      if (error) throw error;

      item.stock_quantity = newQty;
      item.in_stock = newInStock;
      item.updated_at = nowIso;
      normalizeCatalogItem(item);
      renderTable();
      if (window.GrossisteApp) window.GrossisteApp.refreshAllKpis();
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Échec mise à jour stock : ' + (err.message || 'erreur serveur'), 'error');
    }
  }

  async function toggleRupture(itemId) {
    const wid = getActiveWholesalerId();
    const item = catalogItems.find((i) => String(i.id) === String(itemId));
    if (!item || !wid || !window.supabase) return;

    const newQty = (Number(item.stock_quantity) || 0) > 0 ? 0 : Math.max(50, Number(item.alert_threshold || 50) * 2);
    const newInStock = newQty > 0;
    const nowIso = new Date().toISOString();

    try {
      const { error } = await window.supabase
        .from('wholesaler_catalog')
        .update({ stock_quantity: newQty, in_stock: newInStock, updated_at: nowIso })
        .eq('id', item.id)
        .eq('wholesaler_id', wid);
      if (error) throw error;

      item.stock_quantity = newQty;
      item.in_stock = newInStock;
      item.updated_at = nowIso;
      normalizeCatalogItem(item);
      renderTable();
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast(
          newInStock ? `✅ ${item.product_name} remis en stock (${newQty} boîtes)` : `⚠️ ${item.product_name} marqué en rupture`,
          'info'
        );
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Impossible de modifier le statut stock : ' + (err.message || 'erreur serveur'), 'error');
    }
  }

  function generateCipPlaceholder() {
    const b = new Uint8Array(4);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
    const num = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    return 'CIP-' + String(num % 90000000 + 10000000);
  }

  function openEditModal(itemId) {
    const modal = document.getElementById('grossiste-product-modal');
    if (!modal) return;

    const item = itemId ? catalogItems.find((i) => String(i.id) === String(itemId)) : null;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal('gprod-id', item ? item.id : '');
    setVal('gprod-code', item ? (item.product_code || '') : generateCipPlaceholder());
    setVal('gprod-name', item ? (item.product_name || '') : '');
    setVal('gprod-dci', item ? (item.dci || '') : '');
    setVal('gprod-lab', item ? (item.lab_name || '') : '');
    setVal('gprod-cat', item ? (item.category || 'Antibiotique') : 'Antibiotique');
    setVal('gprod-wprice', item ? (item.wholesale_price || '') : '');
    setVal('gprod-pprice', item ? (item.pharmacy_price || '') : '');
    setVal('gprod-stock', item ? (item.stock_quantity ?? 100) : 100);
    setVal('gprod-threshold', item ? (item.alert_threshold ?? 30) : 30);
    setVal('gprod-minqty', item ? (item.min_order_qty ?? 5) : 5);
    setVal('gprod-promo', item ? (item.promo_offer || '') : '');

    const titleEl = document.getElementById('gprod-modal-title');
    if (titleEl) titleEl.textContent = item ? '✏️ Modifier la Référence B2B' : '➕ Nouvelle Référence Catalogue B2B';

    modal.classList.add('active');
  }

  async function saveFromModal(currentWholesaler) {
    if (isSavingModal) return;
    const wid = getActiveWholesalerId(currentWholesaler);
    if (!wid || !window.supabase) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Session grossiste authentifiée requise.', 'error');
      return;
    }

    const id = (document.getElementById('gprod-id')?.value || '').trim();
    const name = (document.getElementById('gprod-name')?.value || '').trim();
    const wprice = Number(document.getElementById('gprod-wprice')?.value);
    const rawPprice = document.getElementById('gprod-pprice')?.value;
    const pprice = rawPprice !== '' && rawPprice !== undefined ? Number(rawPprice) : Math.round(wprice * 1.33);
    const stockQty = parseInt(document.getElementById('gprod-stock')?.value || '0', 10);
    const threshold = parseInt(document.getElementById('gprod-threshold')?.value || '20', 10);
    const minQty = parseInt(document.getElementById('gprod-minqty')?.value || '1', 10);

    if (!name || !Number.isFinite(wprice) || wprice <= 0) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Nom du produit et prix de cession HT (> 0) obligatoires.', 'error');
      return;
    }
    if (!Number.isFinite(pprice) || pprice < 0 || !Number.isFinite(stockQty) || stockQty < 0 || !Number.isFinite(threshold) || threshold < 0 || !Number.isFinite(minQty) || minQty < 1) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Les prix, stocks et quantités ne peuvent pas être négatifs.', 'error');
      return;
    }

    const promoOffer = (document.getElementById('gprod-promo')?.value || '').trim();
    const payload = {
      wholesaler_id: wid,
      product_code: (document.getElementById('gprod-code')?.value || '').trim() || null,
      product_name: name,
      product_key: name.toLowerCase().replace(/[^a-z0-9]/g, ''),
      dci: (document.getElementById('gprod-dci')?.value || '').trim() || null,
      lab_name: (document.getElementById('gprod-lab')?.value || '').trim() || null,
      category: (document.getElementById('gprod-cat')?.value || 'Médicament').trim(),
      wholesale_price: wprice,
      pharmacy_price: pprice,
      stock_quantity: stockQty,
      alert_threshold: threshold,
      min_order_qty: minQty,
      in_stock: stockQty > 0,
      is_promoted: Boolean(promoOffer),
      promo_offer: promoOffer || null,
      updated_at: new Date().toISOString()
    };

    isSavingModal = true;
    try {
      let savedRow = null;
      if (id && UUID_RE.test(id)) {
        const { data, error } = await window.supabase
          .from('wholesaler_catalog')
          .update(payload)
          .eq('id', id)
          .eq('wholesaler_id', wid)
          .select('*')
          .single();
        if (error) throw error;
        savedRow = normalizeCatalogItem(data);
        const idx = catalogItems.findIndex((i) => String(i.id) === String(id));
        if (idx >= 0) catalogItems[idx] = savedRow;
        else catalogItems.unshift(savedRow);
      } else {
        const { data, error } = await window.supabase
          .from('wholesaler_catalog')
          .insert([payload])
          .select('*')
          .single();
        if (error) throw error;
        savedRow = normalizeCatalogItem(data);
        catalogItems.unshift(savedRow);
      }

      renderTable();
      const modal = document.getElementById('grossiste-product-modal');
      if (modal) modal.classList.remove('active');
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast(`✅ Référence « ${name} » enregistrée sur Supabase.`, 'success');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Erreur d\'enregistrement : ' + (err.message || 'réessayez'), 'error');
    } finally {
      isSavingModal = false;
    }
  }

  async function deleteItem(itemId) {
    const wid = getActiveWholesalerId();
    const item = catalogItems.find((i) => String(i.id) === String(itemId));
    if (!item || !wid || !window.supabase) return;

    const ok = (window.PG && typeof PG.confirmModal === 'function')
      ? await PG.confirmModal('Supprimer la référence', `Retirer définitivement « ${item.product_name} » de votre catalogue B2B ?`)
      : window.confirm(`Retirer « ${item.product_name} » du catalogue ?`);
    if (!ok) return;

    try {
      const { error } = await window.supabase
        .from('wholesaler_catalog')
        .delete()
        .eq('id', item.id)
        .eq('wholesaler_id', wid);
      if (error) throw error;

      catalogItems = catalogItems.filter((i) => String(i.id) !== String(itemId));
      renderTable();
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast('🗑️ Référence supprimée du catalogue.', 'info');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Impossible de supprimer la référence : ' + (err.message || 'erreur serveur'), 'error');
    }
  }

  /**
   * Parseur CSV aligné à 100 % sur exportCatalogCSV (9 colonnes) et tolérant au format 7 colonnes.
   */
  function parseCatalogCsvRows(csvText, wholesalerId) {
    const parsed = window.PGNetwork && typeof window.PGNetwork.parseSafeCsv === 'function'
      ? window.PGNetwork.parseSafeCsv(csvText)
      : { headers: [], rows: [] };

    const hdrs = (parsed.headers || []).map((h) => String(h || '').toLowerCase());
    const isNineColExport = hdrs.length >= 8 || hdrs.some((h) => h.includes('code cip') || h.includes('categorie') || h.includes('catégorie'));

    const records = [];
    (parsed.rows || []).forEach((cols, idx) => {
      if (!Array.isArray(cols) || cols.length === 0) return;
      let productCode = '';
      let name = '';
      let dci = '';
      let lab = '';
      let category = 'Médicament';
      let wPrice = 0;
      let pPrice = 0;
      let qty = 0;
      let promo = '';

      if (isNineColExport || cols.length >= 8) {
        // Format officiel exportCatalogCSV (9 colonnes) :
        // 0:Code CIP | 1:Produit | 2:DCI | 3:Laboratoire | 4:Categorie | 5:Prix Cession HT | 6:Prix Officine | 7:Stock | 8:Offre Promo
        productCode = String(cols[0] || '').trim();
        name = String(cols[1] || '').trim();
        dci = String(cols[2] || '').trim();
        lab = String(cols[3] || '').trim();
        category = String(cols[4] || '').trim() || 'Médicament';
        wPrice = Number(String(cols[5] || '').replace(/[^\d.]/g, '')) || 0;
        pPrice = Number(String(cols[6] || '').replace(/[^\d.]/g, '')) || 0;
        qty = Math.max(0, parseInt(String(cols[7] || '').replace(/[^\d-]/g, ''), 10) || 0);
        promo = String(cols[8] || '').trim();
      } else {
        // Format simplifié 7 colonnes : Produit;PrixCession;PrixOfficine;Stock;Labo;DCI;Promo
        name = String(cols[0] || '').trim();
        wPrice = Number(String(cols[1] || '').replace(/[^\d.]/g, '')) || 0;
        pPrice = Number(String(cols[2] || '').replace(/[^\d.]/g, '')) || 0;
        qty = Math.max(0, parseInt(String(cols[3] || '').replace(/[^\d-]/g, ''), 10) || 0);
        lab = String(cols[4] || '').trim();
        dci = String(cols[5] || '').trim();
        promo = String(cols[6] || '').trim();
        productCode = 'CIP-CSV-' + (idx + 1);
      }

      if (!name || wPrice <= 0) return;
      if (pPrice <= 0) pPrice = Math.round(wPrice * 1.33);

      records.push({
        wholesaler_id: wholesalerId,
        product_code: productCode || null,
        product_name: name,
        product_key: name.toLowerCase().replace(/[^a-z0-9]/g, ''),
        dci: dci || null,
        lab_name: lab || null,
        category,
        wholesale_price: wPrice,
        pharmacy_price: pPrice,
        stock_quantity: qty,
        alert_threshold: 25,
        min_order_qty: 5,
        in_stock: qty > 0,
        is_promoted: Boolean(promo),
        promo_offer: promo || null,
        updated_at: new Date().toISOString()
      });
    });

    return records;
  }

  function importCatalogCsv(fileInput, currentWholesaler) {
    const file = fileInput && fileInput.files && fileInput.files[0];
    if (!file) return;
    const wid = getActiveWholesalerId(currentWholesaler);
    if (!wid || !window.supabase) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Session grossiste authentifiée requise.', 'error');
      fileInput.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const records = parseCatalogCsvRows(String(e.target.result || ''), wid);
        if (records.length === 0) {
          if (window.GrossisteApp) window.GrossisteApp.toast('⚠️ Aucune ligne valide trouvée (vérifiez Nom et Prix Cession > 0).', 'error');
          return;
        }
        const batch = records.slice(0, 500);
        const { data, error } = await window.supabase
          .from('wholesaler_catalog')
          .insert(batch)
          .select('*');
        if (error) throw error;

        const inserted = Array.isArray(data) ? data.map(normalizeCatalogItem) : [];
        catalogItems = inserted.concat(catalogItems);
        renderTable();
        if (window.GrossisteApp) {
          window.GrossisteApp.refreshAllKpis();
          window.GrossisteApp.toast(`✅ ${inserted.length} référence(s) importée(s) et enregistrée(s) sur Supabase !`, 'success');
        }
      } catch (err) {
        if (window.GrossisteApp) window.GrossisteApp.toast('❌ Échec import CSV : ' + (err.message || 'erreur serveur'), 'error');
      } finally {
        fileInput.value = '';
      }
    };
    reader.readAsText(file, 'UTF-8');
  }

  async function exportCatalogCSV(wholesaler) {
    if (window.PGLoadReports) {
      try { await window.PGLoadReports(); } catch (e) {}
    }
    if (!window.PGReports) return;
    const items = getFilteredItems();
    window.PGReports.exportCSV({
      filename: `Catalogue_B2B_${(wholesaler && wholesaler.wholesaler_code) || 'Grossiste'}_${new Date().toISOString().slice(0, 10)}.csv`,
      headers: ['Code CIP', 'Produit', 'DCI', 'Laboratoire', 'Categorie', 'Prix Cession HT (FCFA)', 'Prix Officine (FCFA)', 'Stock', 'Offre Promo'],
      rows: items.map((i) => [
        i.product_code || '',
        i.product_name || '',
        i.dci || '',
        i.lab_name || '',
        i.category || '',
        i.wholesale_price || 0,
        i.pharmacy_price || 0,
        i.stock_quantity || 0,
        i.promo_offer || ''
      ])
    });
  }

  async function exportCatalogPDF(wholesaler) {
    try {
      if (window.PGLoadHtml2Pdf) await window.PGLoadHtml2Pdf();
      if (window.PGLoadReports) await window.PGLoadReports();
    } catch (e) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Impossible de charger le module PDF.', 'error');
      return;
    }
    if (!window.PGReports) return;
    const items = getFilteredItems();
    const inStockCount = items.filter((i) => i.stock_quantity > 0).length;
    window.PGReports.exportPDF({
      filename: `Catalogue_Officiel_${(wholesaler && wholesaler.wholesaler_code) || 'Grossiste'}.pdf`,
      title: 'CATALOGUE OFFICIEL & TARIFS DE CESSION B2B',
      subtitle: 'Grille tarifaire réservée aux Pharmacies d\'Officine agréées',
      entityName: (wholesaler && wholesaler.company_name) || 'Grossiste-Répartiteur Pharma-Garde',
      entityCode: (wholesaler && wholesaler.wholesaler_code) || 'GR-PRO',
      periodLabel: `Tarif en vigueur au ${new Date().toLocaleDateString('fr-FR')}`,
      kpis: [
        { label: 'Total Références', value: String(items.length) },
        { label: 'Disponibles en Stock', value: String(inStockCount) },
        { label: 'Offres Promotionnelles', value: String(items.filter((i) => i.is_promoted).length) },
        { label: 'Délai Livraison', value: `${(wholesaler && wholesaler.delivery_delay_hours) || 6}h` }
      ],
      tables: [
        {
          title: 'Références Pharmaceutiques & Conditions B2B',
          headers: ['Code', 'Désignation & DCI', 'Laboratoire', 'Prix Cession HT', 'Prix Public', 'Stock', 'Condition / Promo'],
          rows: items.map((i) => [
            i.product_code || '—',
            `${i.product_name} (${i.dci || '—'})`,
            i.lab_name || '—',
            `${Number(i.wholesale_price || 0).toLocaleString('fr-FR')} F`,
            `${Number(i.pharmacy_price || 0).toLocaleString('fr-FR')} F`,
            i.stock_quantity > 0 ? `${i.stock_quantity} btes` : 'RUPTURE',
            i.promo_offer || `Min. ${i.min_order_qty || 1}`
          ])
        }
      ]
    });
  }

  window.GrossisteCatalog = {
    loadCatalog,
    syncWithSupabase,
    resetState,
    getCatalog: () => catalogItems.slice(),
    getFilteredItems,
    renderTable,
    setFilter,
    adjustStock,
    toggleRupture,
    openEditModal,
    saveFromModal,
    deleteItem,
    parseCatalogCsvRows,
    importCatalogCsv,
    exportCatalogCSV,
    exportCatalogPDF
  };
})(window);
