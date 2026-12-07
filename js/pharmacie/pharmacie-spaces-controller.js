/**
 * Pharma-Garde v23.0 — Contrôleur des 4 Pôles Officine (Clients, Délégués, Gestion, Grossistes)
 * ─────────────────────────────────────────────────────────────────────────────────────────────
 * • Zéro donnée fictive (statistiques réelles via `pharmacy_get_stats`, zéro fausse alerte,
 *   zéro faux produit dans les rapports PDF/CSV, zéro commande démo `ord_demo_`)
 * • Mode Pré-remplissage Stock honnête (par défaut Manuel, ne présume jamais en stock un produit
 *   absent, vérifie l'assurance exacte du patient, ne prétend jamais avoir envoyé sans soumission)
 * • Clés localStorage scopées par `pharmacy.id`, clé API connecteur en `sessionStorage`,
 *   console Connecteur en `textContent` (zéro XSS), et zéro `onclick`/`onchange` inline
 * • Import CSV/JSON et synchro connecteur persistés via `PharmDash.setStock()`
 * • Chargement à la demande de Chart.js, html2pdf/PGReports et des modules `grossiste/*`
 */
(function (window) {
  'use strict';

  let currentSpace = 'clients';
  let currentClientSubtab = 'requests';
  let currentDelegateSubtab = 'visits';
  let currentManagementSubtab = 'stats';
  let currentWholesalerSubtab = 'catalog';
  let responseMode = 'manual'; // Par défaut Manuel (jamais de promesse automatique non validée)
  let notifications = [];
  let unreadCount = 0;
  let syncTimer = null;
  let syncSecondsRemaining = 3600;
  let autoPrefilledCount = 0;
  let cachedWholesalers = [];
  let cachedB2BCatalog = [];
  let cachedB2BOrders = [];
  let cachedB2BCampaigns = [];
  let selectedB2BItem = null;
  let notifListenerBound = false;
  let spacesDelegationBound = false;
  let b2bSubmitInFlight = false;
  let whCatalogFilterTimer = null;

  const CAMEROON_INSURANCES = [
    { id: 'ascoma', name: 'Ascoma Santé', tokens: ['ascoma'] },
    { id: 'gras_savoye', name: 'WTW / Gras Savoye', tokens: ['gras savoye', 'wtw', 'willis towers'] },
    { id: 'activa', name: 'Activa Assurances', tokens: ['activa'] },
    { id: 'chanas', name: 'Chanas Assurances', tokens: ['chanas'] },
    { id: 'sanlam', name: 'Sanlam / Saham Assurance', tokens: ['sanlam', 'saham'] },
    { id: 'axa', name: 'AXA Cameroun', tokens: ['axa'] },
    { id: 'zenithe', name: 'Zenithe Insurance', tokens: ['zenithe', 'zénithe'] },
    { id: 'area', name: 'Area Assurances', tokens: ['area assurance', 'area assurances', 'area'] },
    { id: 'beneficial', name: 'Beneficial Life', tokens: ['beneficial'] },
    { id: 'pro_assur', name: 'Pro Assur', tokens: ['pro assur', 'pro-assur', 'proassur'] }
  ];

  let activeInsurances = {};

  const esc = (str) => String(str == null ? '' : str).replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));

  function notify(msg, type) {
    if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function getActivePharmacyProfile() {
    if (window.PharmDash && typeof window.PharmDash.getCurrentPharmacy === 'function') {
      const p = window.PharmDash.getCurrentPharmacy();
      if (p) return p;
    }
    try {
      const s = sessionStorage.getItem('pharmagarde_pharmacy_session');
      if (s) return JSON.parse(s);
    } catch (e) {}
    return null;
  }

  function scopedKey(prefix) {
    const p = getActivePharmacyProfile();
    return p && p.id ? `${prefix}_${p.id}` : null;
  }

  function getStockList() {
    if (window.PharmDash && typeof window.PharmDash.getStock === 'function') {
      return window.PharmDash.getStock() || [];
    }
    return Array.isArray(window.pharmacyStock) ? window.pharmacyStock : [];
  }

  // ═════════════════════════════════════════════════════════
  // 1. NAVIGATION ENTRE LES 4 GRANDS ESPACES
  // ═════════════════════════════════════════════════════════
  function switchSpace(spaceName) {
    currentSpace = spaceName;
    ['clients', 'delegates', 'management', 'wholesalers', 'erp'].forEach((s) => {
      const btn = document.getElementById('tab-space-' + s);
      const panel = document.getElementById('space-' + s);
      if (btn) btn.classList.toggle('active', s === spaceName);
      if (panel) panel.style.display = (s === spaceName) ? 'block' : 'none';
    });

    if (spaceName === 'clients') {
      switchClientSubtab(currentClientSubtab);
    } else if (spaceName === 'delegates') {
      switchDelegateSubtab(currentDelegateSubtab);
      if (window.PharmDash && typeof window.PharmDash.loadDelegateInteractions === 'function') {
        window.PharmDash.loadDelegateInteractions();
      }
    } else if (spaceName === 'management') {
      switchManagementSubtab(currentManagementSubtab);
    } else if (spaceName === 'wholesalers') {
      switchWholesalerSubtab(currentWholesalerSubtab);
      loadWholesalersHub();
    } else if (spaceName === 'erp') {
      if (window.PGPharmacyERP && typeof window.PGPharmacyERP.mountAndRefresh === 'function') {
        window.PGPharmacyERP.mountAndRefresh();
      }
    }
  }

  function switchWholesalerSubtab(tab) {
    currentWholesalerSubtab = tab;
    ['catalog', 'orders', 'campaigns'].forEach((t) => {
      const btn = document.getElementById('subtab-wh-' + t);
      const subpanel = document.getElementById('subpanel-wh-' + t);
      if (btn) btn.classList.toggle('active', t === tab);
      if (subpanel) subpanel.style.display = (t === tab) ? 'block' : 'none';
    });
  }

  function switchClientSubtab(tab) {
    currentClientSubtab = tab;
    ['requests', 'reservations', 'history'].forEach((t) => {
      const btn = document.getElementById('subtab-client-' + t);
      const subpanel = document.getElementById('subpanel-client-' + t);
      if (btn) btn.classList.toggle('active', t === tab);
      if (subpanel) subpanel.style.display = (t === tab) ? 'block' : 'none';
    });
    if (tab === 'history' && window.PharmDash && typeof window.PharmDash.loadHistory === 'function') {
      window.PharmDash.loadHistory('today');
    } else if (tab === 'reservations' && window.PharmDash && typeof window.PharmDash.loadActiveReservations === 'function') {
      window.PharmDash.loadActiveReservations();
    }
  }

  function switchDelegateSubtab(tab) {
    currentDelegateSubtab = tab;
    ['visits', 'promos', 'alerts'].forEach((t) => {
      const btn = document.getElementById('subtab-del-' + t);
      const subpanel = document.getElementById('subpanel-del-' + t);
      if (btn) btn.classList.toggle('active', t === tab);
      if (subpanel) subpanel.style.display = (t === tab) ? 'block' : 'none';
    });
  }

  function switchManagementSubtab(tab) {
    currentManagementSubtab = tab;
    if ((tab === 'guard-plan' || tab === 'expiry') && window.PGPharmacyPro && typeof PGPharmacyPro.switchMgmtProTab === 'function') {
      PGPharmacyPro.switchMgmtProTab(tab);
      return;
    }
    ['stats', 'stock', 'insurance', 'connector', 'guard-plan', 'expiry'].forEach((t) => {
      const btn = document.getElementById('subtab-mgmt-' + t);
      const subpanel = document.getElementById('subpanel-mgmt-' + t);
      if (btn) btn.classList.toggle('active', t === tab);
      if (subpanel) subpanel.style.display = (t === tab) ? 'block' : 'none';
    });

    if (tab === 'stats') {
      updateConsistentStats();
    } else if (tab === 'insurance') {
      renderInsuranceConventions();
    } else if (tab === 'connector') {
      loadConnectorConfigUI();
    }
  }

  // ═════════════════════════════════════════════════════════
  // 2. CENTRE DE NOTIFICATIONS (ZÉRO FAUSSE ALERTE)
  // ═════════════════════════════════════════════════════════
  function bindSpacesDelegation() {
    if (spacesDelegationBound) return;
    spacesDelegationBound = true;

    document.addEventListener('click', (e) => {
      const wrap = document.getElementById('pharm-notif-wrap');
      const dropdown = document.getElementById('pharm-notif-dropdown');
      if (wrap && dropdown && !wrap.contains(e.target)) {
        dropdown.classList.remove('active');
      }

      const actEl = e.target.closest('[data-space-action]');
      if (!actEl) return;
      const act = actEl.getAttribute('data-space-action');
      if (act === 'nav-notif') navigateToNotification(actEl.getAttribute('data-notif-id'));
      else if (act === 'open-b2b-modal') openB2BOrderModal(actEl.getAttribute('data-item-id'));
      else if (act === 'open-wh-geo') {
        if (window.PGProGeo) {
          const whId = actEl.getAttribute('data-wh-id') || '';
          const whName = actEl.getAttribute('data-wh-name') || '';
          const fullWh = (cachedWholesalers || []).find((w) => String(w.id) === String(whId)) || { id: whId, name: whName, company_name: whName };
          PGProGeo.openActorModal('wholesaler', fullWh);
        }
      } else if (act === 'wh-catalog') switchWholesalerSubtab('catalog');
      else if (act === 'chat-wh-order') {
        if (window.PGMessaging && typeof window.PGMessaging.openThread === 'function') {
          const whId = actEl.getAttribute('data-wh-id') || '';
          const whName = actEl.getAttribute('data-wh-name') || 'Grossiste';
          const orderCode = actEl.getAttribute('data-order-code') || 'CMD-B2B';
          window.PGMessaging.openThread({
            contextType: 'order_b2b',
            contextRef: orderCode,
            title: 'Commande ' + orderCode,
            myRole: 'pharmacy',
            peerRole: 'wholesaler',
            peerActorId: whId,
            peerName: whName,
            quickReplies: [
              'Bonjour, quand la livraison de ' + orderCode + ' est-elle prévue ?',
              'Pouvez-vous confirmer la disponibilité de toutes les lignes de ' + orderCode + ' ?',
              'Commande ' + orderCode + ' bien réceptionnée à l\'officine.'
            ]
          });
        } else {
          toast('Messagerie B2B indisponible.', 'error');
        }
      } else if (act === 'confirm-b2b-bl') {
        openB2BDeliveryConfirmModal(
          actEl.getAttribute('data-order-id') || '',
          actEl.getAttribute('data-order-code') || 'CMD-B2B'
        );
      }
    });

    document.addEventListener('change', (e) => {
      const el = e.target.closest('[data-space-change="toggle-ins"]');
      if (!el) return;
      toggleInsurance(el.getAttribute('data-ins-id'));
    });
  }

  function initNotifications() {
    bindSpacesDelegation();
    notifications = [];
    updateNotifBadge();
    renderNotifications();
    notifListenerBound = true;
  }

  function pushNotification(n) {
    if (!n || !n.title) return;
    notifications.unshift({
      id: 'notif_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      type: n.type || 'patient',
      title: String(n.title),
      desc: String(n.desc || ''),
      time: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      space: n.space || 'clients',
      subtab: n.subtab || 'requests',
      targetId: n.targetId || 'active-requests',
      unread: true
    });
    notifications = notifications.slice(0, 30);
    updateNotifBadge();
    renderNotifications();
  }

  function toggleNotifications() {
    const dropdown = document.getElementById('pharm-notif-dropdown');
    if (dropdown) {
      dropdown.classList.toggle('active');
      renderNotifications();
    }
  }

  function updateNotifBadge() {
    unreadCount = notifications.filter((n) => n.unread).length;
    const badge = document.getElementById('pharm-notif-badge');
    if (badge) {
      badge.textContent = String(unreadCount);
      badge.style.display = unreadCount > 0 ? 'flex' : 'none';
    }
    const badgeClients = document.getElementById('space-badge-clients');
    if (badgeClients) {
      const activePending = document.querySelectorAll('#active-requests .pharm-card').length;
      badgeClients.textContent = String(activePending);
      badgeClients.style.display = activePending > 0 ? '' : 'none';
    }
    const badgeDel = document.getElementById('space-badge-delegates');
    if (badgeDel) {
      const delNotifs = notifications.filter((n) => n.type === 'delegate' && n.unread).length;
      badgeDel.textContent = String(delNotifs);
      badgeDel.style.display = delNotifs > 0 ? '' : 'none';
    }
  }

  function renderNotifications() {
    const list = document.getElementById('pharm-notif-list');
    if (!list) return;

    if (notifications.length === 0) {
      list.innerHTML = `
        <div style="padding: 24px; text-align: center; color: var(--text-muted); font-size: 13px;">
          Aucune nouvelle alerte en attente.
        </div>
      `;
      return;
    }

    list.innerHTML = notifications.map((n) => {
      const tagClass = n.type === 'patient' ? 'pharm-notif-tag--patient' : n.type === 'delegate' ? 'pharm-notif-tag--delegate' : 'pharm-notif-tag--stock';
      const icon = n.type === 'patient' ? '📥' : n.type === 'delegate' ? '🤝' : '⚠️';
      return `
        <button type="button" class="pharm-notif-item ${n.unread ? 'unread' : ''}" data-space-action="nav-notif" data-notif-id="${esc(n.id)}" style="width:100%; text-align:left; background:transparent; border:none;">
          <div class="pharm-notif-icon">${icon}</div>
          <div class="pharm-notif-info">
            <div class="pharm-notif-info-title">
              <span>${esc(n.title)}</span>
              <span class="pharm-notif-tag ${tagClass}">[${esc(n.type.toUpperCase())}]</span>
            </div>
            <div class="pharm-notif-desc">${esc(n.desc)}</div>
            <div class="pharm-notif-time">${esc(n.time)} · Cliquer pour afficher</div>
          </div>
        </button>
      `;
    }).join('');
  }

  function markAllNotificationsRead() {
    notifications.forEach((n) => { n.unread = false; });
    updateNotifBadge();
    renderNotifications();
  }

  function navigateToNotification(notifId) {
    const notif = notifications.find((n) => n.id === notifId);
    if (!notif) return;
    notif.unread = false;
    updateNotifBadge();
    renderNotifications();
    const dropdown = document.getElementById('pharm-notif-dropdown');
    if (dropdown) dropdown.classList.remove('active');
    switchSpace(notif.space);
    if (notif.space === 'clients' && notif.subtab) switchClientSubtab(notif.subtab);
    else if (notif.space === 'delegates' && notif.subtab) switchDelegateSubtab(notif.subtab);
    else if (notif.space === 'management' && notif.subtab) switchManagementSubtab(notif.subtab);
    setTimeout(() => {
      const el = document.getElementById(notif.targetId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.add('pharm-target-highlight');
        setTimeout(() => el.classList.remove('pharm-target-highlight'), 2500);
      }
    }, 150);
  }

  // ═════════════════════════════════════════════════════════
  // 3. MODE PRÉ-REMPLISSAGE STOCK VS MANUEL (HONNÊTE & SÛR)
  // ═════════════════════════════════════════════════════════
  function initResponseMode() {
    const k = scopedKey('pharmagarde_response_mode');
    const saved = k ? localStorage.getItem(k) : null;
    responseMode = saved === 'auto' ? 'auto' : 'manual';
    applyResponseModeUI();
  }

  function setResponseMode(mode) {
    responseMode = mode === 'auto' ? 'auto' : 'manual';
    const k = scopedKey('pharmagarde_response_mode');
    if (k) { try { localStorage.setItem(k, responseMode); } catch (e) {} }
    applyResponseModeUI();

    const title = responseMode === 'auto'
      ? '⚡ Pré-remplissage depuis le stock activé (validation comptoir requise)'
      : '✍️ Mode Manuel activé';
    notify(title, 'info');
    logConnectorActivity('info', title);
    if (responseMode === 'auto') processPendingRequestsAuto();
  }

  function applyResponseModeUI() {
    const isAuto = responseMode === 'auto';
    const dot = document.getElementById('pharm-mode-indicator-dot');
    const title = document.getElementById('pharm-mode-title');
    const desc = document.getElementById('pharm-mode-desc');
    const btnAuto = document.getElementById('btn-mode-auto');
    const btnManual = document.getElementById('btn-mode-manual');
    const badgeMgmt = document.getElementById('space-badge-management');

    if (dot) dot.className = isAuto ? 'pharm-mode-indicator' : 'pharm-mode-indicator manual';
    if (title) {
      title.textContent = isAuto
        ? 'Aide au Pré-remplissage (Stock & Assurances)'
        : 'Mode Réponse Manuel (Validation Comptoir)';
    }
    if (desc) {
      desc.textContent = isAuto
        ? 'Pré-sélectionne uniquement les produits reconnus dans votre inventaire et les assurances conventionnées. Cliquez toujours sur « Vérifier & Envoyer » pour transmettre.'
        : 'Chaque demande client attend votre sélection manuelle au comptoir avant d\'être transmise.';
    }
    if (btnAuto) btnAuto.classList.toggle('active', isAuto);
    if (btnManual) {
      btnManual.classList.toggle('active', !isAuto);
      btnManual.classList.toggle('manual', !isAuto);
    }
    if (badgeMgmt) {
      badgeMgmt.textContent = isAuto ? 'Pré-rempl.' : 'Manuel';
      badgeMgmt.style.color = isAuto ? '#34d399' : '#fbbf24';
    }
  }

  function checkProductStockLocal(productName) {
    const clean = String(productName || '').toLowerCase().trim();
    if (!clean) return 'unknown';
    const stock = getStockList();
    const item = stock.find((p) => {
      const pn = String(p.name || '').toLowerCase().trim();
      return pn === clean || (pn.length >= 4 && clean.length >= 4 && (pn.includes(clean) || clean.includes(pn)));
    });
    if (!item) return 'unknown'; // Jamais présumé en stock s'il est absent de l'inventaire !
    return item.status === 'rupture' ? 'rupture' : 'en_stock';
  }

  function normalizeInsuranceStr(val) {
    return String(val || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function isPatientInsuranceCovered(patientInsuranceName) {
    const clean = normalizeInsuranceStr(patientInsuranceName);
    if (!clean || clean === 'aucune' || clean.includes('sans assurance') || clean.includes('paiement direct') || clean === 'direct') return false;
    const matched = CAMEROON_INSURANCES.find((ins) => {
      const normId = normalizeInsuranceStr(ins.id);
      const normName = normalizeInsuranceStr(ins.name);
      if (clean === normId || clean === normName) return true;
      return (ins.tokens || []).some((tok) => {
        const nt = normalizeInsuranceStr(tok);
        if (!nt) return false;
        return clean === nt || clean.startsWith(nt + ' ') || clean.endsWith(' ' + nt) || clean.includes(' ' + nt + ' ');
      });
    });
    return !!(matched && activeInsurances[matched.id] === true);
  }

  function processPendingRequestsAuto() {
    if (responseMode !== 'auto') return;
    document.querySelectorAll('#active-requests .pharm-card').forEach((card) => {
      const id = card.id.replace('request-card-', '');
      if (id) autoProcessSingleRequest(id);
    });
  }

  function autoProcessSingleRequest(requestId) {
    if (responseMode !== 'auto') return;
    const card = document.getElementById('request-card-' + requestId);
    if (!card) return;
    const insText = card.getAttribute('data-insurance') || '';
    const isCovered = isPatientInsuranceCovered(insText);
    let prefilled = 0;

    card.querySelectorAll('.med-item-card').forEach((mc) => {
      const name = mc.getAttribute('data-med-name') || '';
      const st = checkProductStockLocal(name);
      if (st === 'unknown') return; // Laisser au pharmacien le soin de décider
      const targetSel = st === 'rupture'
        ? '.med-opt-btn--rupture'
        : (isCovered ? '.med-opt-btn--assure' : '.med-opt-btn--nonassure');
      const btn = mc.querySelector(targetSel);
      if (btn && window.PharmDash && typeof PharmDash.selectMedStatus === 'function') {
        PharmDash.selectMedStatus(btn);
        prefilled++;
      }
    });

    if (prefilled > 0) {
      autoPrefilledCount += prefilled;
      const countEl = document.getElementById('connector-auto-replies-count');
      if (countEl) countEl.textContent = `${autoPrefilledCount} pré-rempli(s)`;
      logConnectorActivity('info', `Demande #${String(requestId).slice(0, 6)} : ${prefilled} produit(s) pré-rempli(s) (validation comptoir requise).`);
    }
  }

  // ═════════════════════════════════════════════════════════
  // 4. CONVENTIONS D'ASSURANCES (SCOPÉES & SYNC SUPABASE)
  // ═════════════════════════════════════════════════════════
  function initInsuranceConventions() {
    const p = getActivePharmacyProfile();
    activeInsurances = {};
    if (p && p.insurance_conventions && typeof p.insurance_conventions === 'object') {
      activeInsurances = Object.assign({}, p.insurance_conventions);
    } else {
      const k = scopedKey('pharmagarde_insurance_conventions');
      const saved = k ? localStorage.getItem(k) : null;
      if (saved) {
        try { activeInsurances = JSON.parse(saved) || {}; } catch (e) { activeInsurances = {}; }
      }
    }
    renderInsuranceConventions();
  }

  function renderInsuranceConventions() {
    const container = document.getElementById('insurance-conventions-grid');
    if (!container) return;

    container.innerHTML = CAMEROON_INSURANCES.map((ins) => {
      const isActive = activeInsurances[ins.id] === true;
      return `
        <div style="background:rgba(15,23,42,0.7); border:1px solid ${isActive ? 'rgba(16,185,129,0.4)' : 'rgba(255,255,255,0.08)'}; border-radius:12px; padding:14px; display:flex; justify-content:space-between; align-items:center;">
          <div>
            <div style="font-weight:800; font-size:14px; color:${isActive ? '#34d399' : '#94a3b8'};">${esc(ins.name)}</div>
            <div style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">${isActive ? 'Convention tiers payant active' : 'Non conventionnée'}</div>
          </div>
          <label style="position:relative; display:inline-block; width:44px; height:24px; cursor:pointer;" aria-label="Activer ${esc(ins.name)}">
            <input type="checkbox" ${isActive ? 'checked' : ''} data-space-change="toggle-ins" data-ins-id="${esc(ins.id)}" style="opacity:0; width:0; height:0;">
            <span style="position:absolute; inset:0; background:${isActive ? '#10b981' : 'rgba(255,255,255,0.1)'}; border-radius:999px; transition:0.2s;">
              <span style="position:absolute; top:2px; left:${isActive ? '22px' : '2px'}; width:20px; height:20px; border-radius:50%; background:#fff; transition:0.2s;"></span>
            </span>
          </label>
        </div>
      `;
    }).join('');
  }

  function toggleInsurance(insId) {
    activeInsurances[insId] = !(activeInsurances[insId] === true);
    renderInsuranceConventions();
    const k = scopedKey('pharmagarde_insurance_conventions');
    if (k) { try { localStorage.setItem(k, JSON.stringify(activeInsurances)); } catch (e) {} }
  }

  async function saveInsuranceConventions() {
    const p = getActivePharmacyProfile();
    const k = scopedKey('pharmagarde_insurance_conventions');
    if (k) { try { localStorage.setItem(k, JSON.stringify(activeInsurances)); } catch (e) {} }
    if (!p || !p.id || !window.supabase) {
      notify('Modifications non enregistrées en base : connectez-vous à Internet puis réessayez.', 'error');
      return false;
    }
    try {
      let err = null;
      if (typeof window.supabase.rpc === 'function') {
        const res = await window.supabase.rpc('pharmacy_update_my_conventions', { p_conventions: activeInsurances });
        err = res && res.error ? res.error : null;
      } else {
        const res = await window.supabase
          .from('pharmacies')
          .update({ insurance_conventions: activeInsurances })
          .eq('id', p.id);
        err = res && res.error ? res.error : null;
      }
      if (err) throw err;
      p.insurance_conventions = Object.assign({}, activeInsurances);
      notify('Conventions d\'assurances enregistrées en base.', 'success');
      return true;
    } catch (e) {
      console.error('saveInsuranceConventions error:', e);
      notify('Échec de l\'enregistrement des conventions : ' + (e && e.message ? e.message : 'vérifiez votre connexion'), 'error');
      return false;
    }
  }

  // ═════════════════════════════════════════════════════════
  // 5. CONNECTEUR LOCAL & IMPORT CSV/JSON (SANS XSS, PERSISTÉ)
  // ═════════════════════════════════════════════════════════
  function getConnectorConfig() {
    const k = scopedKey('pharmagarde_connector_cfg');
    let base = { mode: 'local_daemon', dbType: 'csv_file', serverUrl: 'http://127.0.0.1:8080', status: 'offline' };
    if (k) {
      try {
        const saved = localStorage.getItem(k);
        if (saved) base = Object.assign(base, JSON.parse(saved));
      } catch (e) {}
    }
    // Clé API conservée uniquement en sessionStorage (jamais en clair dans localStorage)
    const sk = scopedKey('pharmagarde_connector_key');
    base.apiKey = sk ? (sessionStorage.getItem(sk) || '') : '';
    return base;
  }

  function isAllowedConnectorUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'https:') return true;
      if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
      return false;
    } catch (e) { return false; }
  }

  function saveConnectorConfigUI() {
    const modeEl = document.getElementById('connector-mode-select');
    const urlEl = document.getElementById('connector-server-url');
    const dbTypeEl = document.getElementById('connector-db-type');
    const apiKeyEl = document.getElementById('connector-api-key');

    const config = getConnectorConfig();
    if (modeEl) config.mode = modeEl.value;
    if (urlEl) config.serverUrl = (urlEl.value || 'http://127.0.0.1:8080').trim().replace(/\/$/, '');
    if (dbTypeEl) config.dbType = dbTypeEl.value;
    const keyVal = apiKeyEl ? (apiKeyEl.value || '').trim() : '';

    if (config.mode !== 'file_import' && config.mode !== 'cloud_supabase' && !isAllowedConnectorUrl(config.serverUrl)) {
      notify('⚠️ Pour votre sécurité, utilisez https:// ou http://127.0.0.1 / http://localhost.', 'error');
      return;
    }

    const k = scopedKey('pharmagarde_connector_cfg');
    if (k) {
      const toStore = Object.assign({}, config);
      delete toStore.apiKey;
      try { localStorage.setItem(k, JSON.stringify(toStore)); } catch (e) {}
    }
    const sk = scopedKey('pharmagarde_connector_key');
    if (sk) {
      try {
        if (keyVal) sessionStorage.setItem(sk, keyVal);
        else sessionStorage.removeItem(sk);
      } catch (e) {}
    }

    logConnectorActivity('info', `Configuration enregistrée : Mode=${config.mode}, Serveur=${config.serverUrl}`);
    notify('💾 Configuration du connecteur enregistrée.', 'success');
    testConnectorConnection();
  }

  function loadConnectorConfigUI() {
    const config = getConnectorConfig();
    const modeEl = document.getElementById('connector-mode-select');
    const urlEl = document.getElementById('connector-server-url');
    const dbTypeEl = document.getElementById('connector-db-type');
    const apiKeyEl = document.getElementById('connector-api-key');

    if (modeEl) modeEl.value = config.mode;
    if (urlEl) urlEl.value = config.serverUrl;
    if (dbTypeEl) dbTypeEl.value = config.dbType;
    if (apiKeyEl) apiKeyEl.value = config.apiKey || '';
    updateConnectorUIStatus(config.status || 'offline');
  }

  async function testConnectorConnection() {
    const config = getConnectorConfig();
    const urlEl = document.getElementById('connector-server-url');
    const serverUrl = urlEl ? (urlEl.value || 'http://127.0.0.1:8080').trim().replace(/\/$/, '') : config.serverUrl;
    const statusEl = document.getElementById('connector-test-status');

    if (!isAllowedConnectorUrl(serverUrl)) {
      if (statusEl) statusEl.innerHTML = '<span style="color:#f87171;">⚠️ URL refusée : utilisez https:// ou http://127.0.0.1.</span>';
      return false;
    }

    if (statusEl) {
      statusEl.innerHTML = `<span style="color:#fbbf24;">⏳ Test de connexion vers ${esc(serverUrl)}...</span>`;
    }
    logConnectorActivity('info', `Test de connexion vers ${serverUrl}...`);

    const t0 = performance.now();
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000);
      const resp = await fetch(`${serverUrl}/health`, {
        signal: controller.signal,
        headers: config.apiKey
          ? { 'Authorization': `Bearer ${config.apiKey}`, 'X-Connector-Token': config.apiKey }
          : {}
      });
      clearTimeout(timeoutId);

      const latency = Math.round(performance.now() - t0);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      updateConnectorUIStatus('online', latency, data);
      logConnectorActivity('info', `🟢 Connecteur en ligne (${latency} ms, ${Number(data.total_products) || 0} produits).`);
      notify(`🟢 Connecteur en ligne (${latency} ms) !`, 'success');
      return true;
    } catch (err) {
      updateConnectorUIStatus('offline');
      logConnectorActivity('warn', `🔴 Serveur non joignable sur ${serverUrl} (${err && err.message ? err.message : 'hors-ligne'}).`);
      notify(`⚠️ Connecteur non joignable sur ${serverUrl}`, 'error');
      return false;
    }
  }

  function updateConnectorUIStatus(status, latency, data) {
    const statusEl = document.getElementById('connector-test-status');
    const quickBadge = document.getElementById('connector-quick-badge');
    const lat = Number(latency) || 0;
    const totalProd = data && Number(data.total_products) > 0 ? `${Number(data.total_products)} articles indexés` : 'Prêt';

    if (status === 'online') {
      if (statusEl) {
        statusEl.innerHTML = `<div style="display:flex; align-items:center; gap:8px; color:#34d399; font-weight:700;"><span style="display:inline-block; width:10px; height:10px; border-radius:50%; background:#10b981;"></span><span>Connecté · Latence ${lat} ms · ${esc(totalProd)}</span></div>`;
      }
      if (quickBadge) {
        quickBadge.style.borderColor = 'rgba(16,185,129,0.5)';
        quickBadge.style.color = '#34d399';
        quickBadge.innerHTML = `<span class="pharm-mode-indicator" style="width:10px; height:10px; background:#10b981;"></span> <span>Connecteur En Ligne (${lat} ms)</span>`;
      }
    } else {
      if (statusEl) {
        statusEl.innerHTML = '<div style="display:flex; align-items:center; gap:8px; color:#f87171; font-weight:700;"><span style="display:inline-block; width:10px; height:10px; border-radius:50%; background:#ef4444;"></span><span>Connecteur hors-ligne · En attente du daemon local ou d\'un import CSV/JSON</span></div>';
      }
      if (quickBadge) {
        quickBadge.style.borderColor = 'rgba(239,68,68,0.4)';
        quickBadge.style.color = '#f87171';
        quickBadge.innerHTML = '<span class="pharm-mode-indicator" style="width:10px; height:10px; background:#ef4444;"></span> <span>Connecteur Hors-ligne</span>';
      }
    }
  }

  const PUSH_WEBHOOK_URL = 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/pharmacy-stock-webhook';
  const CONNECTOR_SYNC_INTERVAL_SEC = 600; // 10 minutes (repli local si mode PUSH serveur non actif)

  async function sha256HexClient(text) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('WebCrypto SHA-256 requis (HTTPS).');
    }
    const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // v33.0 (Point 6) : Génère une clé PUSH d'officine (`PG-PH-...`), n'enregistre que son empreinte SHA-256 en base
  async function generatePushConnectorKey() {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      notify('Connexion base requise pour générer une clé connecteur PUSH.', 'error');
      return null;
    }
    try {
      const bytes = new Uint8Array(18);
      window.crypto.getRandomValues(bytes);
      const rawKey = 'PG-PH-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
      const keyHash = await sha256HexClient('PG_PHARM_KEY_V33::' + rawKey);
      const keyPrefix = rawKey.slice(0, 10) + '••••' + rawKey.slice(-4);

      const { data, error } = await window.supabase.rpc('pharmacy_save_connector_key', {
        p_key_hash: keyHash,
        p_key_prefix: keyPrefix,
        p_source: 'daemon_push'
      });
      if (error || !data || !data.ok) throw new Error((error && error.message) || 'Enregistrement clé refusé');
      logConnectorActivity('info', `Clé PUSH générée (${keyPrefix}). Configurez pharmacy_push_key dans connector-config.json.`);
      await loadPushConnectorStatus();
      return { rawKey, keyPrefix, webhookUrl: PUSH_WEBHOOK_URL };
    } catch (e) {
      notify('Impossible de générer la clé PUSH : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
      return null;
    }
  }

  async function loadPushConnectorStatus() {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') return null;
    try {
      const { data, error } = await window.supabase.rpc('pharmacy_get_connector_status');
      if (error || !data) return null;
      if (data.last_sync_at) {
        const ageMin = Math.round((Date.now() - new Date(data.last_sync_at).getTime()) / 60000);
        const isFresh = ageMin <= 30;
        const statusEl = document.getElementById('connector-test-status');
        if (statusEl) {
          const color = isFresh ? '#34d399' : '#fbbf24';
          statusEl.innerHTML = `<div style="display:flex;align-items:center;gap:8px;color:${color};font-weight:700;"><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${color};"></span><span>PUSH HTTPS (${esc(data.key_prefix || 'actif')}) · ${Number(data.last_sync_count || 0)} articles · il y a ${ageMin} min</span></div>`;
        }
      }
      return data;
    } catch (e) {
      return null;
    }
  }

  function bindPushKeyButton() {
    const btn = document.getElementById('btn-generate-push-key');
    if (!btn || btn._pgPushBound) return;
    btn._pgPushBound = true;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Génération en cours...';
      try {
        const res = await generatePushConnectorKey();
        const box = document.getElementById('connector-push-key-box');
        if (res && box) {
          box.classList.remove('hidden');
          box.innerHTML = `<div style="font-weight:700;color:#34d399;margin-bottom:4px;">Clé affichée une seule fois (copiez-la maintenant)</div>` +
            `<div style="font-family:monospace;word-break:break-all;background:rgba(0,0,0,0.45);padding:6px 8px;border-radius:6px;margin-bottom:6px;">${esc(res.rawKey)}</div>` +
            `<div style="font-size:11px;color:#94a3b8;">Endpoint HTTPS : <code>${esc(res.webhookUrl)}</code></div>`;
          if (navigator.clipboard) navigator.clipboard.writeText(res.rawKey).catch(() => {});
          notify('Clé PUSH enregistrée en base et copiée dans le presse-papiers.', 'success');
        }
      } finally {
        btn.disabled = false;
        btn.textContent = 'Générer une clé PUSH';
      }
    });
  }

  function initConnectorDaemon() {
    if (syncTimer) clearInterval(syncTimer);
    bindPushKeyButton();
    loadConnectorConfigUI();
    loadPushConnectorStatus();
    syncSecondsRemaining = CONNECTOR_SYNC_INTERVAL_SEC;
    syncTimer = setInterval(() => {
      if (document.hidden) return;
      syncSecondsRemaining--;
      if (syncSecondsRemaining <= 0) {
        runConnectorHourlySync();
        loadPushConnectorStatus();
        syncSecondsRemaining = CONNECTOR_SYNC_INTERVAL_SEC;
      }
      updateSyncCountdownUI();
    }, 1000);
    updateSyncCountdownUI();
  }

  function updateSyncCountdownUI() {
    const el = document.getElementById('connector-countdown-text');
    if (!el) return;
    const m = Math.floor(syncSecondsRemaining / 60);
    const s = syncSecondsRemaining % 60;
    el.textContent = `${m} min ${s < 10 ? '0' : ''}${s}s`;
  }

  async function runConnectorHourlySync() {
    const config = getConnectorConfig();
    let syncedFromRemote = false;

    if (config.serverUrl && isAllowedConnectorUrl(config.serverUrl)) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 3500);
        const resp = await fetch(`${config.serverUrl}/api/stock`, {
          signal: controller.signal,
          headers: config.apiKey
            ? { 'Authorization': `Bearer ${config.apiKey}`, 'X-Connector-Token': config.apiKey }
            : {}
        });
        clearTimeout(timeoutId);

        if (resp.ok) {
          const json = await resp.json();
          if (json && json.success && Array.isArray(json.items) && json.items.length > 0) {
            const items = json.items
              .filter((it) => it && String(it.name || '').trim())
              .map((it, idx) => {
                const qty = it.stock != null && isFinite(Number(it.stock)) ? Number(it.stock) : null;
                const price = Number(it.price) > 0 ? Number(it.price) : 0;
                return {
                  id: String(it.id || ('POS-' + idx)),
                  name: String(it.name).trim(),
                  quantity: qty,
                  price,
                  status: (qty !== null && qty <= 0) ? 'rupture' : 'en_stock',
                  last_updated: new Date().toISOString()
                };
              });
            if (window.PharmDash && typeof PharmDash.setStock === 'function') {
              PharmDash.setStock(items, true);
            }
            syncedFromRemote = true;
            updateConnectorUIStatus('online', 0, { total_products: items.length });
          }
        }
      } catch (e) {}
    }

    if (syncedFromRemote) {
      logConnectorActivity('info', `🔄 Synchronisation réussie : ${getStockList().length} articles synchronisés avec le daemon local et enregistrés.`);
    } else {
      logConnectorActivity('warn', '⚠️ Synchronisation impossible : le daemon local ne répond pas.');
    }
    return syncedFromRemote;
  }

  async function triggerImmediateSync() {
    logConnectorActivity('info', 'Synchronisation manuelle demandée...');
    const ok = await runConnectorHourlySync();
    await loadPushConnectorStatus();
    syncSecondsRemaining = CONNECTOR_SYNC_INTERVAL_SEC;
    updateSyncCountdownUI();
    if (ok) notify('Synchronisation du stock avec le serveur d\'officine terminée.', 'success');
    else notify('Daemon local hors-ligne : aucune donnée synchronisée localement.', 'error');
  }

  // Parseur CSV respectant les guillemets (ex. "Paracétamol, 500mg";10;500)
  function parseCsvLine(line, sep) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = !inQuotes;
      } else if (ch === sep && !inQuotes) {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  }

  function importStockFromFile(fileInput) {
    const file = fileInput && fileInput.files ? fileInput.files[0] : null;
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function (e) {
      const content = String(e.target.result || '');
      let items = [];
      try {
        if (file.name.toLowerCase().endsWith('.json')) {
          const parsed = JSON.parse(content);
          const raw = Array.isArray(parsed) ? parsed : (parsed.items || []);
          items = raw.filter((it) => it && String(it.name || '').trim()).map((it, idx) => {
            const qty = it.stock != null && isFinite(Number(it.stock)) ? Number(it.stock) : null;
            const price = Number(it.price) > 0 ? Number(it.price) : 0;
            return {
              id: 'IMP-' + idx,
              name: String(it.name).trim(),
              quantity: qty,
              price,
              status: (qty !== null && qty <= 0) ? 'rupture' : 'en_stock',
              last_updated: new Date().toISOString()
            };
          });
        } else {
          const cleanCell = (val) => (window.PGNetwork && window.PGNetwork.cleanImportedCsvValue)
            ? window.PGNetwork.cleanImportedCsvValue(val)
            : String(val || '').trim().replace(/^["']|["']$/g, '').replace(/^[=+\-@]+/, '');
          const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
          if (lines.length > 1) {
            const sep = lines[0].includes(';') ? ';' : ',';
            for (let i = 1; i < lines.length; i++) {
              const cols = parseCsvLine(lines[i], sep).map(cleanCell);
              if (cols[0]) {
                const rawQty = cols[1] !== undefined && cols[1] !== '' ? parseInt(cols[1], 10) : NaN;
                const rawPrice = cols[2] !== undefined && cols[2] !== '' ? parseInt(cols[2], 10) : NaN;
                items.push({
                  id: 'IMP-' + i,
                  name: cols[0],
                  quantity: isNaN(rawQty) ? null : rawQty,
                  price: (!isNaN(rawPrice) && rawPrice > 0) ? rawPrice : 0,
                  status: (!isNaN(rawQty) && rawQty <= 0) ? 'rupture' : 'en_stock',
                  last_updated: new Date().toISOString()
                });
              }
            }
          }
        }

        if (items.length === 0) throw new Error('Fichier vide ou format non reconnu');
        let syncRes = { ok: true };
        if (window.PharmDash && typeof PharmDash.setStock === 'function') {
          syncRes = (await PharmDash.setStock(items, true)) || { ok: true };
        }
        if (syncRes && syncRes.ok === false) {
          logConnectorActivity('warn', `📁 ${file.name} chargé localement (${items.length} réf.), mais la synchronisation cloud a échoué : ${syncRes.error || 'erreur réseau'}.`);
          notify(`⚠️ ${items.length} produit(s) chargés en local — erreur synchro serveur : ${syncRes.error || 'réessayez'}`, 'warning');
        } else {
          logConnectorActivity('info', `📁 Fichier ${file.name} importé et sauvegardé : ${items.length} article(s).`);
          notify(`📁 ${items.length} médicament(s) importé(s) et sauvegardé(s) !`, 'success');
        }
      } catch (err) {
        logConnectorActivity('warn', `❌ Erreur d'import : ${err && err.message ? err.message : 'fichier invalide'}`);
        notify(`❌ Erreur import : ${err && err.message ? err.message : 'format invalide'}`, 'error');
      } finally {
        try { fileInput.value = ''; } catch (e2) {}
      }
    };
    reader.readAsText(file);
  }

  // Zéro innerHTML : construction DOM sécurisée par textContent (élimine le XSS console)
  function logConnectorActivity(type, message) {
    const consoleLog = document.getElementById('connector-console-log');
    if (!consoleLog) return;
    const time = new Date().toLocaleTimeString('fr-FR');
    const line = document.createElement('div');
    const timeSpan = document.createElement('span');
    timeSpan.className = 'time';
    timeSpan.textContent = `[${time}] `;
    const msgSpan = document.createElement('span');
    msgSpan.className = type === 'warn' ? 'warn' : type === 'info' ? 'info' : '';
    msgSpan.textContent = String(message || '');
    line.appendChild(timeSpan);
    line.appendChild(msgSpan);
    consoleLog.appendChild(line);
    consoleLog.scrollTop = consoleLog.scrollHeight;
  }

  // ═════════════════════════════════════════════════════════
  // 6. STATISTIQUES RÉELLES (ZÉRO CHIFFRE INVENTÉ) & RAPPORTS
  // ═════════════════════════════════════════════════════════
  function renderStarProducts(topMeds) {
    const container = document.getElementById('star-products-container');
    if (!container) return;
    const list = Array.isArray(topMeds) ? topMeds.slice(0, 4) : [];
    if (list.length === 0) {
      container.innerHTML = '<div style="grid-column:1/-1; text-align:center; padding:16px; color:var(--text-muted); font-size:12.5px;">Aucune donnée suffisante pour déterminer vos produits vedettes (30 derniers jours).</div>';
      return;
    }
    const medals = ['🥇 #1 Sollicité', '🥈 #2 Sollicité', '🥉 #3 Sollicité', '⭐ #4 Sollicité'];
    container.innerHTML = list.map((m, idx) => `
      <div class="pharm-star-card">
        <div class="pharm-star-card__period">${medals[idx] || ('#' + (idx + 1))}</div>
        <div class="pharm-star-card__name">${esc(m.name)}</div>
        <div class="pharm-star-card__count">${Number(m.count) || 0} demande(s) (30j)</div>
      </div>
    `).join('');
  }

  async function updateConsistentStats() {
    let stats = null;
    if (window.PharmDash && typeof PharmDash.loadAllStatistics === 'function') {
      stats = await PharmDash.loadAllStatistics();
    }
    const topMeds = (stats && Array.isArray(stats.top_medicines)) ? stats.top_medicines : [];
    renderStarProducts(topMeds);

    try {
      if (window.PGLoadChartJs) await window.PGLoadChartJs();
    } catch (e) { return; }
    if (!window.PGCharts) return;

    const daily = (stats && Array.isArray(stats.daily)) ? stats.daily : [];
    const labels = daily.map((d) => d.label);
    if (labels.length > 0) {
      window.PGCharts.renderTrendChart('pharm-stats-trend-canvas', labels, [
        { label: 'Réponses Envoyées', data: daily.map((d) => Number(d.responded) || 0), color: '#10b981' },
        { label: 'En Stock', data: daily.map((d) => Number(d.positive) || 0), color: '#3b82f6' },
        { label: 'Retraits Comptoir', data: daily.map((d) => Number(d.arrived) || 0), color: '#fbbf24' }
      ]);
    }

    const stock = getStockList();
    const inStockCount = stock.filter((p) => p.status !== 'rupture').length;
    const ruptureCount = stock.filter((p) => p.status === 'rupture').length;
    const activeInsCount = Object.values(activeInsurances).filter((v) => v === true).length;

    window.PGCharts.renderDistributionChart(
      'pharm-stats-dist-canvas',
      ['Produits En Stock', 'Produits En Rupture', 'Conventions Actives'],
      [inStockCount, ruptureCount, activeInsCount],
      ['#10b981', '#ef4444', '#fbbf24']
    );

    if (topMeds.length > 0) {
      window.PGCharts.renderHorizontalBarChart('pharm-stats-top-canvas', {
        label: 'Demandes (30 jours)',
        labels: topMeds.slice(0, 6).map((m) => m.name),
        data: topMeds.slice(0, 6).map((m) => Number(m.count) || 0)
      });
    }
  }

  async function exportStatsCSV() {
    const pharm = getActivePharmacyProfile();
    if (window.PGSubscription && typeof window.PGSubscription.enforcePaywall === 'function') {
      if (!window.PGSubscription.enforcePaywall(pharm, 'pharmacy', () => exportStatsCSV())) return;
    }
    try { if (window.PGLoadReports) await window.PGLoadReports(); } catch (e) {}
    if (!window.PGReports) { notify('❌ Module d\'export indisponible.', 'error'); return; }
    const stock = getStockList();
    if (stock.length === 0) {
      notify('⚠️ Votre inventaire est vide — aucun produit à exporter.', 'warning');
      return;
    }
    const headers = ['Médicament', 'Statut Stock', 'Prix Public Saisi (FCFA)', 'Officine'];
    const rows = stock.map((item) => [
      item.name || '',
      item.status === 'rupture' ? 'EN RUPTURE' : 'EN STOCK',
      Number(item.price) > 0 ? Number(item.price) : '',
      (pharm && pharm.name) || 'Officine'
    ]);
    window.PGReports.exportCSV(
      `PharmaGarde_Inventaire_${((pharm && pharm.name) || 'Officine').replace(/\s+/g, '_')}`,
      headers,
      rows
    );
  }

  async function exportStatsPDF() {
    const pharm = getActivePharmacyProfile();
    if (window.PGSubscription && typeof window.PGSubscription.enforcePaywall === 'function') {
      if (!window.PGSubscription.enforcePaywall(pharm, 'pharmacy', () => exportStatsPDF())) return;
    }
    try { if (window.PGLoadReports) await window.PGLoadReports(); } catch (e) {}
    if (!window.PGReports) { notify('❌ Module PDF indisponible.', 'error'); return; }
    const stats = (window.PharmDash && PharmDash.getLastStats && PharmDash.getLastStats()) || {};
    const stock = getStockList();
    const topMeds = Array.isArray(stats.top_medicines) ? stats.top_medicines : [];

    window.PGReports.exportPDF({
      filename: `Rapport_Officine_${((pharm && pharm.name) || 'Pharmacie').replace(/\s+/g, '_')}`,
      title: 'Rapport d\'Activité & Inventaire Officine (30 jours)',
      subtitle: 'Données réelles enregistrées dans Pharma-Garde',
      entityName: (pharm && pharm.name) || 'Pharmacie Partenaire',
      entityMeta: `${(pharm && pharm.city) || 'Cameroun'} · Tél : ${(pharm && pharm.phone) || 'Non renseigné'}`,
      periodLabel: `Généré le ${new Date().toLocaleDateString('fr-FR')}`,
      kpis: [
        { label: 'Réponses Envoyées', value: String(stats.total_responded || 0), sub: '30 derniers jours' },
        { label: 'Réponses En Stock', value: String(stats.total_positive || 0), sub: 'Disponibles' },
        { label: 'Retraits Comptoir', value: String(stats.total_arrived || 0), sub: 'Validés' },
        { label: 'Taux de Retrait', value: `${stats.conversion_rate || 0}%`, sub: 'Réel sur 30j' }
      ],
      tables: [
        {
          title: '🏆 Top Médicaments Sollicités (30 jours)',
          headers: ['Rang', 'Médicament', 'Volume'],
          rows: topMeds.length > 0
            ? topMeds.slice(0, 10).map((m, i) => [`#${i + 1}`, m.name, `${Number(m.count) || 0} demande(s)`])
            : [['—', 'Aucune donnée sur la période', '0']]
        },
        {
          title: '📋 Extrait de l\'Inventaire Officine',
          headers: ['Médicament', 'Statut', 'Prix Public (FCFA)'],
          rows: stock.length > 0
            ? stock.slice(0, 20).map((p) => [p.name, p.status === 'rupture' ? 'EN RUPTURE' : 'EN STOCK', Number(p.price) > 0 ? String(p.price) : 'Non saisi'])
            : [['Inventaire vide', '—', '—']]
        }
      ]
    });
  }

  // ═════════════════════════════════════════════════════════
  // 7. PÔLE 4 : GROSSISTES-RÉPARTITEURS & COMMANDES B2B
  // ═════════════════════════════════════════════════════════
  async function loadWholesalersHub() {
    try {
      if (window.PGLoadWholesalerModules) await window.PGLoadWholesalerModules();
      if (window.GrossisteAuth && typeof window.GrossisteAuth.fetchAllWholesalers === 'function') {
        cachedWholesalers = await window.GrossisteAuth.fetchAllWholesalers();
      }
      const selectEl = document.getElementById('pharm-wh-select');
      if (selectEl) {
        const currentVal = selectEl.value || 'all';
        selectEl.innerHTML = `<option value="all">🏭 Tous les grossistes (${cachedWholesalers.length})</option>` +
          cachedWholesalers.map((w) => `<option value="${esc(w.id)}">${esc(w.company_name)} (${esc(w.city || 'Cameroun')})</option>`).join('');
        selectEl.value = currentVal;
      }
      if (window.GrossisteCatalog && typeof window.GrossisteCatalog.loadCatalog === 'function') {
        cachedB2BCatalog = await window.GrossisteCatalog.loadCatalog(null);
      }
      filterWholesalerCatalog();
      await loadPharmacyB2BOrders();
      await loadWholesalerCampaignsForPharmacy();
    } catch (e) {
      console.warn('[PharmDash] loadWholesalersHub error:', e);
    }
  }

  function filterWholesalerCatalogDebounced() {
    clearTimeout(whCatalogFilterTimer);
    whCatalogFilterTimer = setTimeout(() => {
      filterWholesalerCatalog();
    }, 150);
  }

  function filterWholesalerCatalog() {
    const container = document.getElementById('pharm-wh-catalog-container');
    if (!container) return;
    const query = (document.getElementById('pharm-wh-search')?.value || '').toLowerCase().trim();
    const whFilter = document.getElementById('pharm-wh-select')?.value || 'all';
    const stFilter = document.getElementById('pharm-wh-status')?.value || 'all';

    const whMap = {};
    cachedWholesalers.forEach((w) => { whMap[w.id] = w; });

    const filtered = cachedB2BCatalog.filter((item) => {
      if (whFilter !== 'all' && item.wholesaler_id !== whFilter) return false;
      if (stFilter !== 'all' && item.stock_status !== stFilter) return false;
      if (!query) return true;
      return (
        (item.product_name || '').toLowerCase().includes(query) ||
        (item.dci || '').toLowerCase().includes(query) ||
        (item.lab_name || '').toLowerCase().includes(query) ||
        (item.cip_code || '').toLowerCase().includes(query)
      );
    });

    if (filtered.length === 0) {
      container.innerHTML = '<div class="pharm-card" style="text-align:center; padding:28px; color:var(--text-muted);">Aucun produit grossiste ne correspond à votre filtre.</div>';
      return;
    }

    container.innerHTML = `
      <div class="pharm-table-wrap">
        <table class="pharm-table">
          <thead>
            <tr>
              <th>Produit / DCI</th>
              <th>Grossiste-Répartiteur</th>
              <th>Laboratoire</th>
              <th>Prix Cession HT</th>
              <th>Prix Public</th>
              <th>Disponibilité</th>
              <th>Action B2B</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.slice(0, 100).map((item) => {
              const wh = whMap[item.wholesaler_id] || { id: item.wholesaler_id || '', company_name: item.wholesaler_name || 'Grossiste', city: '' };
              const stBadge = item.stock_status === 'in_stock'
                ? `<span class="chip chip--green" style="font-size:11px;">🟢 En stock (${Number(item.stock_quantity) || 0})</span>`
                : item.stock_status === 'low_stock'
                  ? `<span class="chip chip--gold" style="font-size:11px;">🟡 Stock tendu (${Number(item.stock_quantity) || 0})</span>`
                  : '<span class="chip chip--red" style="font-size:11px;">🔴 Rupture</span>';
              const canOrder = item.stock_status !== 'out_of_stock';
              return `
                <tr>
                  <td>
                    <div style="font-weight:800; color:#fff;">💊 ${esc(item.product_name)}</div>
                    <div style="font-size:11px; color:var(--text-muted);">${esc(item.dci || '')} ${item.form_dosage ? '· ' + esc(item.form_dosage) : ''}</div>
                  </td>
                  <td>
                    <div style="font-weight:700; color:#34d399;">🏭 ${esc(wh.company_name)}</div>
                    <div style="font-size:11px; color:var(--text-muted); display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                      <span>📍 ${esc(wh.city || 'Cameroun')}</span>
                      <button type="button" class="btn btn--ghost btn--sm" data-space-action="open-wh-geo" data-wh-id="${esc(wh.id || '')}" data-wh-name="${esc(wh.company_name)}" style="font-size:10.5px; color:#60a5fa; padding:1px 6px;">
                        🪪 Identité &amp; GPS
                      </button>
                    </div>
                  </td>
                  <td style="font-weight:600; color:#e2e8f0;">${esc(item.lab_name || '—')}</td>
                  <td style="font-weight:800; color:#fbbf24;">${Number(item.wholesale_price || 0).toLocaleString('fr-FR')} FCFA</td>
                  <td style="color:var(--text-secondary);">${Number(item.retail_price || 0).toLocaleString('fr-FR')} FCFA</td>
                  <td>${stBadge}</td>
                  <td>
                    ${canOrder
                      ? `<button type="button" class="btn btn--sm" data-space-action="open-b2b-modal" data-item-id="${esc(item.id)}" style="background:linear-gradient(135deg,#10b981,#059669); color:#fff; font-weight:800; border:none;">🛒 Commander</button>`
                      : '<span style="font-size:11.5px; color:var(--text-muted);">Indisponible</span>'}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function openB2BOrderModal(itemId) {
    const item = cachedB2BCatalog.find((i) => String(i.id) === String(itemId));
    if (!item) return;
    const wh = cachedWholesalers.find((w) => w.id === item.wholesaler_id);
    if (!wh) {
      notify('⚠️ Grossiste introuvable pour ce produit.', 'error');
      return;
    }
    selectedB2BItem = Object.assign({}, item, { _wholesaler: wh });

    const idInput = document.getElementById('b2b-modal-item-id');
    const summaryEl = document.getElementById('b2b-modal-product-summary');
    const qtyInput = document.getElementById('b2b-modal-qty');
    const notesInput = document.getElementById('b2b-modal-notes');

    if (idInput) idInput.value = item.id;
    const minQty = Math.max(1, Number(item.min_order_qty) || 5);
    if (qtyInput) { qtyInput.min = String(minQty); qtyInput.value = String(Math.max(10, minQty)); }
    if (notesInput) notesInput.value = '';
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div style="font-weight:800; color:#fff; font-size:14px;">💊 ${esc(item.product_name)}</div>
        <div style="font-size:12px; color:#34d399; margin-top:3px;">🏭 Grossiste : <strong>${esc(wh.company_name)}</strong> (${esc(wh.city || 'Cameroun')})</div>
        <div style="font-size:12px; color:var(--text-secondary); margin-top:3px;">Prix Cession HT : <strong style="color:#fbbf24;">${Number(item.wholesale_price || 0).toLocaleString('fr-FR')} FCFA / boîte</strong> · Qté min : ${minQty}</div>
      `;
    }
    updateB2BModalTotal();
    const modal = document.getElementById('b2b-order-modal');
    if (modal) modal.classList.add('active');
  }

  function updateB2BModalTotal() {
    if (!selectedB2BItem) return;
    const qty = Math.max(1, parseInt(document.getElementById('b2b-modal-qty')?.value || '1', 10));
    const total = qty * (Number(selectedB2BItem.wholesale_price) || 0);
    const totalEl = document.getElementById('b2b-modal-total');
    if (totalEl) totalEl.textContent = `${total.toLocaleString('fr-FR')} FCFA`;
  }

  async function submitB2BOrderModal() {
    if (!selectedB2BItem || !window.GrossisteOrders || b2bSubmitInFlight) return;
    const pharm = getActivePharmacyProfile();
    if (!pharm || !pharm.id) { notify('⚠️ Session officine requise.', 'error'); return; }
    const wh = selectedB2BItem._wholesaler;
    if (!wh || !wh.id) { notify('⚠️ Grossiste invalide.', 'error'); return; }

    b2bSubmitInFlight = true;
    const btn = document.getElementById('btn-submit-b2b-order');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Envoi...'; }
    try {
      const qty = Math.max(1, parseInt(document.getElementById('b2b-modal-qty')?.value || '10', 10));
      const notes = (document.getElementById('b2b-modal-notes')?.value || '').trim();
      const order = await window.GrossisteOrders.createOrderFromPharmacy({
        wholesaler_id: wh.id,
        wholesaler_name: wh.company_name,
        pharmacy_id: pharm.id,
        pharmacy_name: pharm.name || 'Pharmacie Officine',
        pharmacy_city: pharm.city || '',
        pharmacy_phone: pharm.phone || pharm.whatsapp || '',
        delivery_urgency: 'urgent',
        notes: notes || `Commande B2B (${pharm.name || 'Officine'})`,
        items: [{
          catalog_id: selectedB2BItem.id || null,
          product_name: selectedB2BItem.product_name,
          cip_code: selectedB2BItem.cip_code || selectedB2BItem.product_code || '',
          qty,
          unit_price: Number(selectedB2BItem.wholesale_price) || 0
        }]
      });
      const modal = document.getElementById('b2b-order-modal');
      if (modal) modal.classList.remove('active');
      notify(`✅ Commande ${order.order_code} transmise à ${wh.company_name} !`, 'success');
      await loadPharmacyB2BOrders();
      switchWholesalerSubtab('orders');
    } catch (e) {
      console.error('submitB2BOrderModal error:', e);
      notify('❌ Erreur d\'envoi de la commande : ' + (e && e.message ? e.message : 'réessayez'), 'error');
    } finally {
      b2bSubmitInFlight = false;
      if (btn) { btn.disabled = false; btn.textContent = '✅ Envoyer Commande'; }
    }
  }

  async function quickOrderFromWholesaler(productName) {
    switchSpace('wholesalers');
    switchWholesalerSubtab('catalog');
    await loadWholesalersHub();
    const searchInput = document.getElementById('pharm-wh-search');
    if (searchInput) { searchInput.value = productName || ''; filterWholesalerCatalog(); }
  }

  async function loadPharmacyB2BOrders() {
    const container = document.getElementById('pharm-wh-orders-container');
    const badgeEl = document.getElementById('pharm-wh-orders-badge');
    const navBadgeEl = document.getElementById('space-badge-wholesalers');
    if (!window.GrossisteOrders) return;
    const pharm = getActivePharmacyProfile();
    if (!pharm || !pharm.id) return;

    const allOrders = await window.GrossisteOrders.loadOrders(null);
    // Strictement les commandes de l'officine courante (zéro ord_demo_)
    cachedB2BOrders = (allOrders || []).filter((o) =>
      o && String(o.pharmacy_id) === String(pharm.id) && !String(o.id || '').startsWith('ord_demo_')
    );

    if (badgeEl) badgeEl.textContent = String(cachedB2BOrders.length);
    if (navBadgeEl) navBadgeEl.textContent = cachedB2BOrders.length > 0 ? `${cachedB2BOrders.length} cmd` : 'B2B';
    if (!container) return;

    if (cachedB2BOrders.length === 0) {
      container.innerHTML = '<div class="pharm-card" style="text-align:center; padding:28px; color:var(--text-muted);">Aucune commande B2B enregistrée pour votre officine.</div>';
      return;
    }

    const statusMeta = {
      pending: { label: '⏳ En attente de confirmation', cls: 'chip--gold' },
      confirmed: { label: '✅ Confirmée', cls: 'chip--blue' },
      preparing: { label: '📦 En cours de préparation', cls: 'chip--blue' },
      shipped: { label: '🚚 En cours de livraison', cls: 'chip--green' },
      delivered: { label: '✔️ Livrée à l\'officine', cls: 'chip--green' },
      cancelled: { label: '🚫 Annulée', cls: 'chip--red' },
      rejected: { label: '❌ Rejetée', cls: 'chip--red' }
    };

    container.innerHTML = cachedB2BOrders.map((ord) => {
      const st = statusMeta[ord.status] || statusMeta.pending;
      const items = Array.isArray(ord.items) ? ord.items : [];
      const wh = cachedWholesalers.find((w) => w.id === ord.wholesaler_id);
      const whName = ord.wholesaler_name || (wh && wh.company_name) || 'Grossiste';
      const dateStr = new Date(ord.created_at || Date.now()).toLocaleString('fr-FR', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

      return `
        <div class="pharm-card" style="margin-bottom:12px; border-color:rgba(16,185,129,0.3);">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
            <div>
              <div style="font-size:15px; font-weight:900; color:#fff;">🧾 ${esc(ord.order_code || 'CMD-B2B')} · <span style="color:#34d399;">🏭 ${esc(whName)}</span></div>
              <div style="font-size:12px; color:var(--text-muted); margin-top:2px;">Passée le ${esc(dateStr)} · Total HT : <strong style="color:#fbbf24;">${Number(ord.total_amount || 0).toLocaleString('fr-FR')} FCFA</strong></div>
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <button type="button" class="btn btn--sm" data-space-action="chat-wh-order" data-wh-id="${esc(ord.wholesaler_id || '')}" data-wh-name="${esc(whName)}" data-order-code="${esc(ord.order_code || 'CMD-B2B')}" style="background:rgba(16,185,129,0.16); color:#34d399; border:1px solid rgba(16,185,129,0.45); font-weight:800; font-size:11px;">
                💬 Fil Commande
              </button>
              ${ord.status === 'shipped' ? `
                <button type="button" class="btn btn--sm btn--primary" data-space-action="confirm-b2b-bl" data-order-id="${esc(ord.id || '')}" data-order-code="${esc(ord.order_code || 'CMD-B2B')}" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:800; font-size:11px;">
                  ✍️ Contre-Signer Réception BL
                </button>
              ` : ''}
              <button type="button" class="btn btn--sm" data-space-action="open-wh-geo" data-wh-id="${esc(ord.wholesaler_id || '')}" data-wh-name="${esc(whName)}" style="background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid rgba(59,130,246,0.4); font-weight:800; font-size:11px;">
                🪪 Identité &amp; GPS Grossiste
              </button>
              <span class="chip ${st.cls}" style="font-size:11.5px;">${st.label}</span>
            </div>
          </div>
          <div style="background:rgba(0,0,0,0.25); border-radius:8px; padding:10px; margin-bottom:8px;">
            ${items.map((it) => `
              <div style="display:flex; justify-content:space-between; font-size:12.5px; padding:3px 0; border-bottom:1px dashed rgba(255,255,255,0.06);">
                <span style="color:#e2e8f0; font-weight:700;">💊 ${esc(it.product_name)} × <strong>${Number(it.qty || 0)}</strong></span>
                <span style="color:#fbbf24; font-weight:700;">${(Number(it.qty || 0) * Number(it.unit_price || 0)).toLocaleString('fr-FR')} FCFA</span>
              </div>
            `).join('')}
          </div>
          ${ord.notes ? `<div style="font-size:12px; color:var(--text-secondary);">💬 Note : ${esc(ord.notes)}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  function openB2BDeliveryConfirmModal(orderId, orderCode) {
    if (!orderId) return;
    const pharm = getCurrentPharmacy();
    let modal = document.getElementById('pharm-b2b-bl-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'pharm-b2b-bl-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:440px;">
          <div class="modal-header">
            <h3 style="margin:0; font-size:16px; font-weight:800; color:#34d399;">✍️ Contre-Signature Réception BL</h3>
            <button type="button" class="btn btn--icon" data-bl-close="1" aria-label="Fermer">✕</button>
          </div>
          <form id="pharm-b2b-bl-form" class="modal-body" style="padding:16px 20px;">
            <input type="hidden" id="pharm-bl-order-id">
            <div id="pharm-bl-order-label" style="font-size:12.5px; color:#cbd5e1; margin-bottom:12px;"></div>
            <div class="form-group" style="margin-bottom:10px;">
              <label class="form-label" for="pharm-bl-receiver">Nom du pharmacien / réceptionnaire *</label>
              <input type="text" id="pharm-bl-receiver" class="form-input" maxlength="120" required placeholder="Ex : Dr Kamga (Titulaire)">
            </div>
            <div class="form-group" style="margin-bottom:14px;">
              <label class="form-label" for="pharm-bl-notes">Réserves ou écarts de livraison (optionnel)</label>
              <textarea id="pharm-bl-notes" class="form-input" rows="2" maxlength="500" placeholder="Ex : Colis conforme, chaîne du froid respectée (ou signaler un manquant)..."></textarea>
            </div>
            <button type="submit" id="pharm-bl-submit" class="btn btn--primary btn--block" style="background:linear-gradient(135deg,#10b981,#059669); font-weight:800;">
              ✅ Valider la Réception &amp; Signer le BL
            </button>
          </form>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('[data-bl-close]')) modal.classList.remove('active');
      });
      modal.querySelector('#pharm-b2b-bl-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const oid = document.getElementById('pharm-bl-order-id')?.value || '';
        const receiver = (document.getElementById('pharm-bl-receiver')?.value || '').trim();
        const notes = (document.getElementById('pharm-bl-notes')?.value || '').trim();
        if (!oid || !receiver) { toast('⚠️ Indiquez le nom du réceptionnaire.', 'error'); return; }
        const btn = document.getElementById('pharm-bl-submit');
        if (btn) { btn.disabled = true; btn.textContent = '⏳ Signature sécurisée...'; }
        try {
          if (!window.supabase || typeof window.supabase.rpc !== 'function') throw new Error('Connexion Supabase requise.');
          const { data, error } = await window.supabase.rpc('pharmacy_confirm_b2b_delivery', {
            p_order_id: oid,
            p_receiver_name: receiver,
            p_discrepancy_notes: notes || null
          });
          if (error) throw error;
          if (!data || !data.ok) throw new Error((data && data.error) || 'Contre-signature refusée.');
          modal.classList.remove('active');
          toast(`✅ Réception confirmée ! Code BL officiel : ${data.bl_code || ''}`, 'success');
          await loadPharmacyB2BOrders();
        } catch (err) {
          toast('❌ ' + (err && err.message ? err.message : 'Erreur contre-signature BL'), 'error');
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = '✅ Valider la Réception & Signer le BL'; }
        }
      });
      document.body.appendChild(modal);
    }

    document.getElementById('pharm-bl-order-id').value = orderId;
    document.getElementById('pharm-bl-order-label').textContent = `Commande ${orderCode} — votre contre-signature confirme la réception physique à l'officine et passe le statut en « Livrée ».`;
    const recInp = document.getElementById('pharm-bl-receiver');
    if (recInp && !recInp.value) recInp.value = (pharm && (pharm.pharmacist_name || pharm.name)) || '';
    const notesInp = document.getElementById('pharm-bl-notes');
    if (notesInp) notesInp.value = '';
    modal.classList.add('active');
  }

  async function loadWholesalerCampaignsForPharmacy() {
    const container = document.getElementById('pharm-wh-campaigns-container');
    if (!container || !window.GrossisteCampaigns) return;
    const allCamps = await window.GrossisteCampaigns.loadCampaigns(null);
    // Filtrer strictement les campagnes destinées aux officines (jamais les alertes internes 'delegates')
    cachedB2BCampaigns = (allCamps || []).filter((c) => {
      const aud = String(c.target_audience || 'both').toLowerCase();
      return aud === 'both' || aud === 'pharmacies' || aud === 'all';
    });
    if (!cachedB2BCampaigns || cachedB2BCampaigns.length === 0) {
      container.innerHTML = '<div class="pharm-card" style="text-align:center; padding:24px; color:var(--text-muted);">Aucune annonce d\'arrivage en cours.</div>';
      return;
    }
    container.innerHTML = cachedB2BCampaigns.map((c) => {
      const pct = Number(c.discount_percent || 0);
      const badge = c.campaign_type === 'arrival'
        ? '<span class="chip chip--green">🚢 Nouvel Arrivage</span>'
        : c.campaign_type === 'promo'
          ? `<span class="chip chip--gold">${pct > 0 ? '🏷️ Promo -' + pct + '%' : '🏷️ Offre Promotionnelle'}</span>`
          : '<span class="chip chip--red">⚠️ Info Tension</span>';
      const whName = c.wholesaler_name || 'Grossiste';
      return `
        <div class="pharm-card" style="margin-bottom:12px; border-color:rgba(251,191,36,0.3);">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:6px;">
            <div style="font-size:15px; font-weight:800; color:#fff;">${esc(c.title)}</div>
            ${badge}
          </div>
          <p style="font-size:12.5px; color:var(--text-secondary); line-height:1.5; margin-bottom:10px;">${esc(c.description || '')}</p>
          <div style="display:flex; justify-content:space-between; align-items:center; font-size:11.5px; color:var(--text-muted); flex-wrap:wrap; gap:8px;">
            <span>🏭 <strong>${esc(whName)}</strong> · 📍 Zone : ${esc((c.target_cities || ['National']).join(', '))}</span>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn--sm" data-space-action="open-wh-geo" data-wh-id="${esc(c.wholesaler_id || '')}" data-wh-name="${esc(whName)}" style="background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid rgba(59,130,246,0.4); font-weight:700;">
                🪪 Identité &amp; GPS
              </button>
              <button type="button" class="btn btn--sm" data-space-action="wh-catalog" style="background:rgba(16,185,129,0.15); color:#34d399; border:1px solid rgba(16,185,129,0.4); font-weight:700;">
                📦 Voir le catalogue →
              </button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  async function autoOrderAllRupturesB2B() {
    if (window.PGLoadWholesalerModules) await window.PGLoadWholesalerModules();
    if (!window.GrossisteOrders) { notify('❌ Module commandes B2B indisponible.', 'error'); return; }
    await loadWholesalersHub();

    const pharm = getActivePharmacyProfile();
    if (!pharm || !pharm.id) { notify('⚠️ Session officine requise.', 'error'); return; }
    const ruptures = getStockList().filter((p) => p.status === 'rupture');
    if (ruptures.length === 0) {
      notify('✅ Aucun médicament en rupture dans votre inventaire.', 'success');
      return;
    }
    const wh = cachedWholesalers[0];
    if (!wh || !wh.id) {
      notify('⚠️ Aucun grossiste-répartiteur réel inscrit pour le moment.', 'warning');
      return;
    }

    let defaultQty = 10;
    if (window.PG && typeof PG.promptModal === 'function') {
      const qtyInput = await PG.promptModal(
        'Quantité par produit en rupture',
        `Indiquez la quantité par référence pour vos ${ruptures.length} produit(s) en rupture auprès de ${wh.company_name} (modifiable avant envoi) :`,
        { defaultValue: '10', placeholder: 'Ex : 10' }
      );
      if (qtyInput === null) return;
      defaultQty = Math.min(10000, Math.max(1, parseInt(qtyInput, 10) || 10));
    }

    const ok = (window.PG && PG.confirmModal)
      ? await PG.confirmModal(
          'Confirmer la commande groupée B2B',
          `Vous allez transmettre une demande de réapprovisionnement pour ${ruptures.length} produit(s) en rupture (${defaultQty} boîte(s) / réf.) auprès de ${wh.company_name}. Les prix officiels du catalogue grossiste seront appliqués côté serveur. Confirmer ?`
        )
      : window.confirm(`Commander les ${ruptures.length} produit(s) en rupture (${defaultQty} u./réf.) auprès de ${wh.company_name} ?`);
    if (!ok) return;

    const whCatalog = cachedB2BCatalog.filter((c) => String(c.wholesaler_id) === String(wh.id));
    const items = ruptures.map((r) => {
      const clean = String(r.name || '').toLowerCase().trim();
      const matched = whCatalog.find((c) => String(c.product_name || '').toLowerCase().trim() === clean);
      const unitPrice = matched ? Number(matched.wholesale_price || 0) : 0;
      const qty = defaultQty;
      return {
        catalog_id: matched ? matched.id : null,
        product_name: r.name,
        cip_code: (matched && (matched.cip_code || matched.product_code)) || '',
        qty,
        unit_price: unitPrice,
        subtotal: qty * unitPrice
      };
    });

    try {
      const order = await window.GrossisteOrders.createOrderFromPharmacy({
        wholesaler_id: wh.id,
        wholesaler_name: wh.company_name,
        pharmacy_id: pharm.id,
        pharmacy_name: pharm.name || 'Pharmacie Officine',
        pharmacy_city: pharm.city || '',
        pharmacy_phone: pharm.phone || pharm.whatsapp || '',
        delivery_address: pharm.address || pharm.city || '',
        delivery_urgency: 'critical',
        notes: `Commande groupée de ${items.length} produit(s) en rupture (${defaultQty} u./réf., prix à confirmer sur devis si hors catalogue).`,
        items
      });
      logConnectorActivity('info', `Commande B2B groupée ${order.order_code} transmise à ${wh.company_name} (${items.length} réf.).`);
      switchSpace('wholesalers');
      await loadPharmacyB2BOrders();
      switchWholesalerSubtab('orders');
      notify(`⚡ Commande B2B ${order.order_code} transmise à ${wh.company_name} !`, 'success');
    } catch (e) {
      console.error('autoOrderAllRupturesB2B error:', e);
      notify('❌ Erreur commande B2B : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  function cleanupSpaces() {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
    if (whCatalogFilterTimer) { clearTimeout(whCatalogFilterTimer); whCatalogFilterTimer = null; }
    try {
      const sk = scopedKey('pharmagarde_connector_key');
      if (sk) sessionStorage.removeItem(sk);
    } catch (e) {}
    notifications = [];
    unreadCount = 0;
    autoPrefilledCount = 0;
    activeInsurances = {};
    cachedWholesalers = [];
    cachedB2BCatalog = [];
    cachedB2BOrders = [];
    cachedB2BCampaigns = [];
    selectedB2BItem = null;
  }

  window.PharmDash = Object.assign(window.PharmDash || {}, {
    autoOrderAllRupturesB2B,
    initInsuranceConventions,
    initResponseMode,
    processPendingRequestsAuto,
    initNotifications,
    pushNotification,
    initConnectorDaemon,
    cleanupSpaces,
    switchSpace,
    switchClientSubtab,
    switchDelegateSubtab,
    switchManagementSubtab,
    switchWholesalerSubtab,
    loadWholesalersHub,
    filterWholesalerCatalog,
    filterWholesalerCatalogDebounced,
    openB2BOrderModal,
    updateB2BModalTotal,
    submitB2BOrderModal,
    quickOrderFromWholesaler,
    loadPharmacyB2BOrders,
    loadWholesalerCampaignsForPharmacy,
    exportStatsPDF,
    exportStatsCSV,
    toggleNotifications,
    markAllNotificationsRead,
    navigateToNotification,
    setResponseMode,
    triggerImmediateSync,
    testConnectorConnection,
    generatePushConnectorKey,
    loadPushConnectorStatus,
    saveConnectorConfigUI,
    loadConnectorConfigUI,
    importStockFromFile,
    toggleInsurance,
    saveInsuranceConventions,
    renderStarProducts,
    updateConsistentStats,
    parseCsvLine
  });
})(window);
