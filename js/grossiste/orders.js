/**
 * Pharma-Garde v26.0 — Espace Grossiste : Commandes B2B Officines (100 % Supabase)
 * • Zéro commande factice (`DEFAULT_ORDERS` supprimé), zéro automatisation locale simulée
 * • `createOrderFromPharmacy` inclut `pharmacy_id`, CSPRNG `order_code`, contrôle strict `{ error }`
 * • `advanceOrderStatus` persiste sur Supabase avec vérification `{ error }` avant MAJ UI
 * • 100 % délégation `data-gord-action` (zéro onclick inline), lazy-load PDF
 * Expose : window.GrossisteOrders
 */
(function (window) {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ALLOWED_STATUSES = ['pending', 'confirmed', 'preparing', 'shipped', 'delivered', 'cancelled', 'rejected'];
  const ALLOWED_URGENCIES = ['normal', 'urgent', 'critical'];

  let orders = [];
  let statusFilter = 'all';
  let delegatedBound = false;

  function esc(v) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') {
      return window.PGNetwork.escapeHtml(v);
    }
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function sanitizePhoneDigits(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d.slice(0, 9);
  }

  function generateOrderCode() {
    const b = new Uint8Array(4);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
    const num = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    return 'CMD-' + String((num % 900000) + 100000);
  }

  function getActiveWholesalerId() {
    const ws = window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler ? window.GrossisteApp.getCurrentWholesaler() : null;
    return ws && UUID_RE.test(String(ws.id || '')) ? String(ws.id) : null;
  }

  function resetState() {
    orders = [];
    statusFilter = 'all';
    const container = document.getElementById('grossiste-orders-list');
    if (container) container.innerHTML = '';
  }

  async function syncWithSupabase(wholesalerId) {
    if (!window.supabase) {
      orders = [];
      return orders;
    }
    try {
      let query = window.supabase
        .from('wholesaler_orders')
        .select('*')
        .order('created_at', { ascending: false });

      if (wholesalerId && UUID_RE.test(String(wholesalerId))) {
        query = query.eq('wholesaler_id', wholesalerId);
      } else if (wholesalerId === null && window.supabase.auth) {
        // Appel depuis pharmacien.html : RLS + filtre explicite par pharmacy_id
        const { data: u } = await window.supabase.auth.getUser();
        if (u && u.user && u.user.id) {
          query = query.eq('pharmacy_id', u.user.id);
        }
      }

      const { data, error } = await query.limit(150);
      if (error) throw error;
      orders = Array.isArray(data) ? data : [];
    } catch (e) {
      console.error('[GrossisteOrders] sync error:', e);
      orders = [];
    }
    return orders;
  }

  async function loadOrders(wholesalerId) {
    return syncWithSupabase(wholesalerId !== undefined ? wholesalerId : getActiveWholesalerId());
  }

  function getStatusMeta(status) {
    const map = {
      pending: { label: '⏳ En attente', cls: 'b2b-status--pending', next: 'confirmed', nextLabel: '✅ Confirmer la commande' },
      confirmed: { label: '📋 Confirmée', cls: 'b2b-status--confirmed', next: 'preparing', nextLabel: '📦 Mettre en préparation' },
      preparing: { label: '📦 En préparation', cls: 'b2b-status--preparing', next: 'shipped', nextLabel: '🚚 Expédier (Livreur)' },
      shipped: { label: '🚚 En livraison', cls: 'b2b-status--shipped', next: 'delivered', nextLabel: '🏁 Confirmer la livraison' },
      delivered: { label: '✅ Livrée & Clôturée', cls: 'b2b-status--delivered', next: null, nextLabel: '' },
      cancelled: { label: '❌ Annulée', cls: 'b2b-status--cancelled', next: null, nextLabel: '' },
      rejected: { label: '🚫 Refusée / Rupture', cls: 'b2b-status--rejected', next: null, nextLabel: '' }
    };
    return map[status] || map.pending;
  }

  function setStatusFilter(st) {
    statusFilter = st || 'all';
    document.querySelectorAll('#grossiste-order-filters .time-pill-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-status') === statusFilter);
    });
    renderOrdersList();
  }

  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-gord-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-gord-action');
      const id = btn.getAttribute('data-id') || '';
      if (act === 'advance') advanceOrderStatus(id, btn.getAttribute('data-next') || '');
      else if (act === 'reject') advanceOrderStatus(id, 'rejected');
      else if (act === 'bl-pdf') exportDeliveryNotePDF(id);
      else if (act === 'identity') openPharmacyIdentity(id);
      else if (act === 'chat-pharmacy') openOrderChat(id);
    });
  }

  function openOrderChat(orderId) {
    const ord = orders.find((o) => String(o.id) === String(orderId));
    if (!ord) return;
    if (!window.PGMessaging || typeof window.PGMessaging.openThread !== 'function') {
      toast('Messagerie B2B indisponible.', 'error');
      return;
    }
    window.PGMessaging.openThread({
      contextType: 'order_b2b',
      contextRef: ord.order_code || String(ord.id),
      title: 'Commande ' + (ord.order_code || 'B2B'),
      myRole: 'wholesaler',
      peerRole: 'pharmacy',
      peerActorId: String(ord.pharmacy_id || ''),
      peerName: ord.pharmacy_name || 'Pharmacie Partenaire',
      quickReplies: [
        'Votre commande ' + (ord.order_code || '') + ' est en cours de préparation.',
        'Notre livreur part vers votre officine (merci de contre-signer le BL à réception).',
        'Un article est en tension : souhaitez-vous une livraison partielle ?'
      ]
    });
  }

  function renderOrdersList() {
    bindDelegated();
    const container = document.getElementById('grossiste-orders-list');
    if (!container) return;

    const pendingCount = orders.filter((o) => o.status === 'pending').length;
    const badge = document.getElementById('tab-badge-orders');
    if (badge) badge.textContent = String(pendingCount);

    const filtered = statusFilter === 'all'
      ? orders
      : orders.filter((o) => o.status === statusFilter);

    if (filtered.length === 0) {
      container.innerHTML = `
        <div class="grossiste-card" style="text-align:center;padding:32px;color:#cbd5e1;">
          ${orders.length === 0
            ? 'Aucune commande B2B reçue pour le moment. Les commandes passées par les pharmacies partenaires apparaîtront ici en temps réel.'
            : 'Aucune commande B2B dans ce statut.'}
        </div>
      `;
      return;
    }

    container.innerHTML = filtered.map((ord) => {
      const meta = getStatusMeta(ord.status);
      const safeUrg = ALLOWED_URGENCIES.includes(ord.urgency) ? ord.urgency : 'normal';
      const urgLabel = safeUrg === 'critical'
        ? '<span style="background:rgba(239,68,68,0.2);color:#f87171;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:900;">🚨 URGENCE CRITIQUE</span>'
        : safeUrg === 'urgent'
          ? '<span style="background:rgba(245,158,11,0.2);color:#fbbf24;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:800;">⚡ URGENT</span>'
          : '<span style="background:rgba(148,163,184,0.15);color:#cbd5e1;padding:2px 8px;border-radius:999px;font-size:10.5px;">Standard</span>';

      const items = Array.isArray(ord.items) ? ord.items : [];
      const createdDate = new Date(ord.created_at).toLocaleString('fr-FR', {
        day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
      });

      const cleanPhone = sanitizePhoneDigits(ord.pharmacy_phone);
      const waMsg = encodeURIComponent(`Bonjour ${ord.pharmacy_name || ''}, concernant votre commande B2B ${ord.order_code || ''} (${Number(ord.total_amount || 0).toLocaleString('fr-FR')} FCFA) sur Pharma-Garde.`);
      const safeId = esc(ord.id);

      return `
        <div class="b2b-order-card ${safeUrg}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <span style="font-size:15px;font-weight:900;color:#fbbf24;letter-spacing:0.5px;">${esc(ord.order_code)}</span>
                <span class="b2b-status-badge ${meta.cls}">${meta.label}</span>
                ${urgLabel}
              </div>
              <div style="font-size:15px;font-weight:800;color:#fff;margin-top:4px;">
                🏥 ${esc(ord.pharmacy_name || 'Pharmacie Partenaire')} — <span style="color:#34d399;">${esc(ord.pharmacy_city || 'Cameroun')}</span>
              </div>
              <div style="font-size:11.5px;color:#cbd5e1;margin-top:2px;">
                📍 ${esc(ord.delivery_address || 'Adresse officine')} · Reçue le ${esc(createdDate)}
              </div>
            </div>
            <div style="text-align:right;">
              <div style="font-size:11px;color:#cbd5e1;text-transform:uppercase;font-weight:700;">Montant Total HT</div>
              <div style="font-size:20px;font-weight:900;color:#34d399;">${Number(ord.total_amount || 0).toLocaleString('fr-FR')} FCFA</div>
              <div style="font-size:11px;color:#cbd5e1;">${items.length} ligne(s) produit</div>
            </div>
          </div>

          <div style="background:rgba(0,0,0,0.28);border:1px solid rgba(255,255,255,0.06);border-radius:10px;padding:10px 12px;margin-bottom:12px;">
            ${items.map((it) => `
              <div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0;border-bottom:1px dashed rgba(255,255,255,0.06);font-size:12.5px;">
                <span style="color:#e2e8f0;font-weight:600;">• ${esc(it.product_name)} <strong style="color:#fbbf24;">× ${Number(it.qty || 1)}</strong></span>
                <span style="color:#cbd5e1;font-weight:700;">${Number(it.subtotal || ((Number(it.qty) || 1) * (Number(it.unit_price) || 0))).toLocaleString('fr-FR')} FCFA</span>
              </div>
            `).join('')}
            ${ord.notes ? `<div style="margin-top:8px;font-size:11.5px;color:#fcd34d;">💬 <em>Note de l'officine : ${esc(ord.notes)}</em></div>` : ''}
          </div>

          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${meta.next ? `
                <button type="button" class="btn btn--primary btn--sm" style="background:linear-gradient(135deg,#10b981,#059669);font-weight:800;" data-gord-action="advance" data-id="${safeId}" data-next="${meta.next}">
                  ${meta.nextLabel}
                </button>
              ` : ''}
              ${ord.status === 'pending' ? `
                <button type="button" class="btn btn--secondary btn--sm" style="border-color:rgba(239,68,68,0.4);color:#f87171;" data-gord-action="reject" data-id="${safeId}">
                  🚫 Refuser (Rupture)
                </button>
              ` : ''}
              <button type="button" class="btn btn--secondary btn--sm" data-gord-action="bl-pdf" data-id="${safeId}">
                📄 Bon de Livraison PDF
              </button>
              <button type="button" class="btn btn--secondary btn--sm" style="color:#34d399;border-color:rgba(16,185,129,0.45);font-weight:800;" data-gord-action="chat-pharmacy" data-id="${safeId}">
                💬 Fil Commande
              </button>
              <button type="button" class="btn btn--secondary btn--sm" style="color:#93c5fd;border-color:rgba(96,165,250,0.38);" data-gord-action="identity" data-id="${safeId}">
                🪪 Identité &amp; GPS Officine
              </button>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              ${cleanPhone ? `
                <a href="https://wa.me/237${cleanPhone}?text=${waMsg}" target="_blank" rel="noopener noreferrer" class="btn btn--secondary btn--sm" style="color:#34d399;border-color:rgba(16,185,129,0.35);text-decoration:none;">
                  💬 WhatsApp
                </a>
                <a href="tel:+237${cleanPhone}" class="btn btn--secondary btn--sm" style="text-decoration:none;">
                  📞 Appeler
                </a>
              ` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  async function advanceOrderStatus(orderId, newStatus) {
    const wid = getActiveWholesalerId();
    if (!wid || !window.supabase || !ALLOWED_STATUSES.includes(newStatus)) return;
    const ord = orders.find((o) => String(o.id) === String(orderId));
    if (!ord) return;

    const nowIso = new Date().toISOString();
    const patch = { status: newStatus, updated_at: nowIso };
    if (newStatus === 'confirmed') patch.confirmed_at = nowIso;
    if (newStatus === 'shipped') patch.shipped_at = nowIso;
    if (newStatus === 'delivered') patch.delivered_at = nowIso;

    try {
      const { error } = await window.supabase
        .from('wholesaler_orders')
        .update(patch)
        .eq('id', ord.id)
        .eq('wholesaler_id', wid);
      if (error) throw error;

      Object.assign(ord, patch);
      renderOrdersList();
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        const meta = getStatusMeta(newStatus);
        window.GrossisteApp.toast(`📦 Commande ${ord.order_code} passée au statut : ${meta.label}`, 'success');
      }
    } catch (err) {
      if (window.GrossisteApp) {
        window.GrossisteApp.toast('❌ Échec de mise à jour de la commande : ' + (err.message || 'erreur serveur'), 'error');
      }
    }
  }

  /**
   * Création d'une commande B2B depuis pharmacien.html vers un Grossiste réel
   * via RPC serveur `create_b2b_order` (tarification catalogue serveur + code CSPRNG)
   */
  async function createOrderFromPharmacy(orderPayload) {
    const p = orderPayload || {};
    if (!window.supabase) throw new Error('Connexion serveur Supabase requise.');

    let pharmacyId = p.pharmacy_id && UUID_RE.test(String(p.pharmacy_id)) ? String(p.pharmacy_id) : null;
    if (!pharmacyId && window.supabase.auth) {
      const { data: u } = await window.supabase.auth.getUser();
      if (u && u.user && UUID_RE.test(String(u.user.id || ''))) pharmacyId = u.user.id;
    }
    if (!pharmacyId) throw new Error('Session officine authentifiée requise pour passer commande.');

    const wholesalerId = p.wholesaler_id && UUID_RE.test(String(p.wholesaler_id)) ? String(p.wholesaler_id) : null;
    if (!wholesalerId) throw new Error('Grossiste-répartiteur destinataire invalide.');

    const rawItems = Array.isArray(p.items) ? p.items : [];
    if (rawItems.length === 0) throw new Error('Aucun produit sélectionné dans la commande.');

    const items = rawItems.map((it) => {
      const qty = Math.min(10000, Math.max(1, parseInt(it.qty, 10) || 1));
      const catId = it.catalog_id && UUID_RE.test(String(it.catalog_id)) ? String(it.catalog_id) : null;
      return {
        catalog_id: catId,
        product_name: String(it.product_name || 'Produit').trim(),
        cip_code: String(it.cip_code || it.product_code || '').trim(),
        qty
      };
    });
    const rawUrg = String(p.urgency || p.delivery_urgency || 'urgent').toLowerCase();
    const urgency = ALLOWED_URGENCIES.includes(rawUrg) ? rawUrg : 'urgent';
    const deliveryAddress = String(p.delivery_address || p.pharmacy_city || 'Officine').trim();
    const notes = String(p.notes || '').trim() || null;

    if (typeof window.supabase.rpc !== 'function') {
      throw new Error('RPC serveur create_b2b_order indisponible.');
    }

    const { data, error } = await window.supabase.rpc('create_b2b_order', {
      p_wholesaler_id: wholesalerId,
      p_items: items,
      p_urgency: urgency,
      p_delivery_address: deliveryAddress,
      p_notes: notes
    });

    if (error || !data) {
      throw new Error((error && error.message) || 'Impossible d\'enregistrer la commande B2B.');
    }

    const created = Object.assign({ pharmacy_id: pharmacyId, order_code: generateOrderCode() }, data);
    orders.unshift(created);
    return created;
  }

  async function exportDeliveryNotePDF(orderId) {
    const ord = orders.find((o) => String(o.id) === String(orderId));
    if (!ord) return;
    try {
      if (window.PGLoadHtml2Pdf) await window.PGLoadHtml2Pdf();
      if (window.PGLoadReports) await window.PGLoadReports();
    } catch (e) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Module PDF indisponible.', 'error');
      return;
    }
    if (!window.PGReports) return;

    const ws = (window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler && window.GrossisteApp.getCurrentWholesaler()) || { company_name: 'Grossiste-Répartiteur', wholesaler_code: 'GR-PRO' };
    const meta = getStatusMeta(ord.status);

    window.PGReports.exportPDF({
      filename: `Bon_Livraison_${ord.order_code}.pdf`,
      title: `BON DE LIVRAISON / PROFORMA B2B N° ${ord.order_code}`,
      subtitle: `Émis par ${ws.company_name || 'Grossiste-Répartiteur'} pour ${ord.pharmacy_name || 'Officine'}`,
      entityName: ws.company_name || 'Grossiste-Répartiteur Agréé',
      entityCode: ord.order_code,
      periodLabel: `Statut : ${meta.label}`,
      kpis: [
        { label: 'Officine Destinataire', value: ord.pharmacy_name || 'Pharmacie' },
        { label: 'Ville', value: ord.pharmacy_city || 'Cameroun' },
        { label: 'Nombre de Références', value: String((ord.items || []).length) },
        { label: 'Total Net HT', value: `${Number(ord.total_amount || 0).toLocaleString('fr-FR')} FCFA` }
      ],
      tables: [
        {
          title: 'Détail des Produits Commandés',
          headers: ['Désignation du Produit', 'Quantité', 'Prix Unitaire HT (FCFA)', 'Sous-Total HT (FCFA)'],
          rows: (ord.items || []).map((it) => [
            it.product_name || 'Produit',
            String(it.qty || 1),
            Number(it.unit_price || 0).toLocaleString('fr-FR'),
            Number(it.subtotal || ((Number(it.qty) || 1) * (Number(it.unit_price) || 0))).toLocaleString('fr-FR')
          ])
        }
      ]
    });
  }

  function openPharmacyIdentity(orderId) {
    const ord = orders.find((o) => String(o.id) === String(orderId));
    if (!ord || !window.PGProGeo) return;
    window.PGProGeo.openActorModal('pharmacy', {
      id: ord.pharmacy_id || '',
      name: ord.pharmacy_name || 'Pharmacie Partenaire',
      city: ord.pharmacy_city || 'Douala',
      phone: ord.pharmacy_phone || '',
      address: ord.delivery_address || ord.pharmacy_city || 'Douala'
    });
  }

  window.GrossisteOrders = {
    loadOrders,
    syncWithSupabase,
    resetState,
    getOrders: () => orders.slice(),
    setStatusFilter,
    renderOrdersList,
    advanceOrderStatus,
    createOrderFromPharmacy,
    exportDeliveryNotePDF,
    openPharmacyIdentity
  };
})(window);
