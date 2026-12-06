/**
 * Pharma-Garde v23.0 — Espace Officine Pro
 * ─────────────────────────────────────────────────────────────────
 * 1. Planning des tours de garde (clés scopées par pharmacy.id,
 *    validation stricte des dates, écriture Supabase vérifiée)
 * 2. Suivi des péremptions & Bourse d'échanges confraternelle :
 *    - Zéro lot ou annonce démo fictif (zéro faux numéro WhatsApp)
 *    - Filtre par ville, retrait/clôture par le propriétaire
 *    - Rafraîchissement Realtime sans effacer les saisies en cours
 *    - Zéro `onclick` inline + nettoyage timers/canaux à la déconnexion
 *
 * Expose : window.PGPharmacyPro
 */
(function (window) {
  'use strict';

  const PEER_KEY_PREFIX = 'pharmagarde_peer_exchanges_v23';
  let autoGuardTimer = null;
  let lastAutoState = null;
  let peerRtChannel = null;
  let peerCityFilter = 'all';

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function currentPharm() {
    return (window.PharmDash && typeof PharmDash.getCurrentPharmacy === 'function')
      ? PharmDash.getCurrentPharmacy()
      : null;
  }

  function guardKey() {
    const p = currentPharm();
    return p && p.id ? 'pharmagarde_guard_schedule_' + p.id : null;
  }

  function expiryKey() {
    const p = currentPharm();
    return p && p.id ? 'pharmagarde_expiry_batches_' + p.id : null;
  }

  function peerKey() {
    const p = currentPharm();
    return p && p.id ? PEER_KEY_PREFIX + '_' + p.id : PEER_KEY_PREFIX;
  }

  // ════════════════════════════════════════════════════════════════
  // 1. PLANNING DES TOURS DE GARDE
  // ════════════════════════════════════════════════════════════════
  function loadGuardSchedules() {
    const k = guardKey();
    if (!k) return [];
    try {
      const parsed = JSON.parse(localStorage.getItem(k) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) { return []; }
  }

  function saveGuardSchedules(list) {
    const k = guardKey();
    if (!k) return;
    try { localStorage.setItem(k, JSON.stringify(list)); } catch (e) {}
  }

  function isSlotActiveNow(slot) {
    const now = Date.now();
    const s = new Date(slot.start_at).getTime();
    const e = new Date(slot.end_at).getTime();
    return !isNaN(s) && !isNaN(e) && now >= s && now <= e;
  }

  function checkAutoGuardSwitch() {
    const p = currentPharm();
    if (!p || document.hidden) return;
    const slots = loadGuardSchedules().filter((s) => !s.pharmacy_id || String(s.pharmacy_id) === String(p.id));
    const activeSlot = slots.find(isSlotActiveNow);
    if (activeSlot && lastAutoState !== 'guard' && p.status !== 'guard') {
      lastAutoState = 'guard';
      if (window.PharmDash && typeof PharmDash.toggleStatus === 'function') {
        PharmDash.toggleStatus('guard');
        notify(`🌙 Tour de garde activé (${activeSlot.note || 'Planning mensuel'})`, 'success');
      }
    } else if (!activeSlot && lastAutoState === 'guard') {
      lastAutoState = 'open';
      if (window.PharmDash && typeof PharmDash.toggleStatus === 'function') {
        PharmDash.toggleStatus('open');
        notify('🟢 Fin du tour de garde : retour au statut Ouverte.', 'info');
      }
    }
  }

  function startAutoGuardEngine() {
    if (autoGuardTimer) clearInterval(autoGuardTimer);
    autoGuardTimer = setInterval(checkAutoGuardSwitch, 60000);
    setTimeout(checkAutoGuardSwitch, 3000);
  }

  async function addGuardSlot() {
    const p = currentPharm();
    if (!p || !p.id) { notify('⚠️ Session officine requise.', 'error'); return; }
    const dStart = document.getElementById('guard-start-date')?.value;
    const tStart = document.getElementById('guard-start-time')?.value || '19:00';
    const dEnd = document.getElementById('guard-end-date')?.value || dStart;
    const tEnd = document.getElementById('guard-end-time')?.value || '08:00';
    const note = (document.getElementById('guard-slot-note')?.value || '').trim() || 'Tour de garde officiel';
    if (!dStart) { notify('⚠️ Choisissez une date de début de garde.', 'error'); return; }

    const startDateObj = new Date(`${dStart}T${tStart}:00`);
    let endDateObj = new Date(`${dEnd}T${tEnd}:00`);
    if (isNaN(startDateObj.getTime()) || isNaN(endDateObj.getTime())) {
      notify('⚠️ Date ou heure invalide.', 'error');
      return;
    }
    // Garde de nuit sur le même jour : +24h uniquement si dEnd === dStart
    if (dEnd === dStart && endDateObj.getTime() <= startDateObj.getTime()) {
      endDateObj = new Date(endDateObj.getTime() + 24 * 3600 * 1000);
    }
    if (endDateObj.getTime() <= startDateObj.getTime()) {
      notify('⚠️ La date/heure de fin doit être postérieure au début de la garde.', 'error');
      return;
    }

    const slot = {
      id: 'grd_' + Date.now(),
      pharmacy_id: String(p.id),
      start_at: startDateObj.toISOString(),
      end_at: endDateObj.toISOString(),
      note,
      auto_switch: true
    };

    try {
      if (window.supabase) {
        const { error } = await window.supabase.from('pharmacy_guard_schedules').insert([slot]);
        if (error) throw error;
      }
      const list = loadGuardSchedules();
      list.push(slot);
      list.sort((a, b) => new Date(a.start_at) - new Date(b.start_at));
      saveGuardSchedules(list);
      notify('✅ Tour de garde enregistré en base.', 'success');
      renderGuardPanel();
      checkAutoGuardSwitch();
    } catch (e) {
      console.error('addGuardSlot error:', e);
      notify('❌ Impossible d\'enregistrer le tour de garde : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function deleteGuardSlot(id) {
    const p = currentPharm();
    if (!p || !id) return;
    try {
      if (window.supabase) {
        const { error } = await window.supabase
          .from('pharmacy_guard_schedules')
          .delete()
          .eq('id', id)
          .eq('pharmacy_id', String(p.id));
        if (error) throw error;
      }
      saveGuardSchedules(loadGuardSchedules().filter((s) => s.id !== id));
      notify('🗑️ Tour de garde supprimé.', 'info');
      renderGuardPanel();
    } catch (e) {
      console.error('deleteGuardSlot error:', e);
      notify('❌ Impossible de supprimer le tour de garde : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  function exportGuardCSV() {
    const slots = loadGuardSchedules();
    if (window.PG && typeof PG.exportCSV === 'function') {
      PG.exportCSV('planning_tours_de_garde.csv', ['Debut', 'Fin', 'Note', 'Bascule_Auto'],
        slots.map((s) => [s.start_at, s.end_at, s.note, 'OUI']));
    }
  }

  function renderGuardPanel() {
    const host = document.getElementById('subpanel-mgmt-guard-plan');
    if (!host) return;
    const slots = loadGuardSchedules();
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const activeNow = slots.find(isSlotActiveNow);

    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <div>
            <h4 style="margin:0; font-size:15px; font-weight:800; color:#fbbf24;">🌙 Planning des Tours de Garde</h4>
            <p style="font-size:12px; color:var(--text-muted); margin-top:3px;">
              Programmez vos dates de garde. La bascule automatique s'exécute tant que cet onglet reste ouvert (ou activez directement <strong>🌙 Garde</strong> dans l'en-tête).
            </p>
          </div>
          <div style="display:flex; gap:8px; align-items:center;">
            <span style="padding:5px 10px; border-radius:999px; font-size:11px; font-weight:800; background:${activeNow ? 'rgba(245,158,11,0.2)' : 'rgba(16,185,129,0.14)'}; color:${activeNow ? '#fbbf24' : '#34d399'}; border:1px solid ${activeNow ? '#f59e0b' : 'rgba(16,185,129,0.35)'};">
              ${activeNow ? '🌙 GARDE EN COURS' : '📅 Planning Synchronisé'}
            </span>
            <button type="button" class="btn btn--secondary btn--sm" data-pro-action="export-guard-csv">📥 Export CSV</button>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:10px; margin-bottom:12px;">
          <div class="form-group"><label class="form-label" for="guard-start-date">Date début</label><input type="date" id="guard-start-date" class="form-input" value="${today}"></div>
          <div class="form-group"><label class="form-label" for="guard-start-time">Heure début</label><input type="time" id="guard-start-time" class="form-input" value="19:00"></div>
          <div class="form-group"><label class="form-label" for="guard-end-date">Date fin</label><input type="date" id="guard-end-date" class="form-input" value="${today}"></div>
          <div class="form-group"><label class="form-label" for="guard-end-time">Heure fin</label><input type="time" id="guard-end-time" class="form-input" value="08:00"></div>
          <div class="form-group"><label class="form-label" for="guard-slot-note">Libellé / Secteur</label><input type="text" id="guard-slot-note" class="form-input" placeholder="Ex: Garde Nuit Secteur Akwa"></div>
        </div>
        <button type="button" class="btn btn--primary btn--sm" data-pro-action="add-guard-slot">➕ Programmer ce Tour de Garde</button>
      </div>

      <div class="pharm-card">
        <h4 style="margin:0 0 12px; font-size:14px; font-weight:800; color:#34d399;">📅 Tours de Garde Programmés (${slots.length})</h4>
        ${slots.length === 0 ? '<div style="text-align:center; padding:22px; color:#94a3b8; font-size:13px;">Aucun tour de garde programmé. Ajoutez vos dates ci-dessus.</div>' : `
          <div class="pharm-table-wrap">
            <table class="pharm-table">
              <thead><tr><th>Début</th><th>Fin</th><th>Libellé</th><th>État</th><th>Action</th></tr></thead>
              <tbody>
                ${slots.map((s) => {
                  const active = isSlotActiveNow(s);
                  const past = new Date(s.end_at).getTime() < Date.now();
                  const badge = active
                    ? '<span class="chip chip--gold">🌙 Actif maintenant</span>'
                    : (past ? '<span class="chip chip--gray">Terminé</span>' : '<span class="chip chip--green">Programmé</span>');
                  return `<tr>
                    <td>${esc(new Date(s.start_at).toLocaleString('fr-FR'))}</td>
                    <td>${esc(new Date(s.end_at).toLocaleString('fr-FR'))}</td>
                    <td><strong>${esc(s.note)}</strong></td>
                    <td>${badge}</td>
                    <td><button type="button" class="btn btn--sm" data-pro-action="delete-guard-slot" data-id="${esc(s.id)}" style="background:rgba(239,68,68,0.14); color:#f87171; border:1px solid rgba(239,68,68,0.35);">Supprimer</button></td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>
    `;
  }

  // ════════════════════════════════════════════════════════════════
  // 2. PÉREMPTIONS & BOURSE CONFRATERNELLE (ZÉRO DONNÉE DÉMO)
  // ════════════════════════════════════════════════════════════════
  function loadExpiryBatches() {
    const k = expiryKey();
    if (!k) return [];
    try {
      const list = JSON.parse(localStorage.getItem(k) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) { return []; }
  }

  function saveExpiryBatches(list) {
    const k = expiryKey();
    if (!k) return;
    try { localStorage.setItem(k, JSON.stringify(list)); } catch (e) {}
  }

  function loadPeerExchanges() {
    try {
      const list = JSON.parse(localStorage.getItem(peerKey()) || '[]');
      return Array.isArray(list) ? list.filter((r) => !String(r.id || '').startsWith('peer_demo_')) : [];
    } catch (e) { return []; }
  }

  function savePeerExchanges(list) {
    try { localStorage.setItem(peerKey(), JSON.stringify(list)); } catch (e) {}
  }

  async function syncPeerExchangesOnly() {
    if (!window.supabase) return;
    try {
      const { data: peerRows, error } = await window.supabase
        .from('pharmacy_peer_exchanges')
        .select('id, pharmacy_id, pharmacy_name, phone, city, type, product, qty, expiry_date, unit_price, status, created_at')
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(60);
      if (!error && Array.isArray(peerRows)) {
        savePeerExchanges(peerRows);
      }
    } catch (e) {}
  }

  async function syncFromSupabase() {
    if (!window.supabase) return;
    const p = currentPharm();
    const pid = p && p.id ? String(p.id) : null;
    try {
      if (pid) {
        const [{ data: gRows, error: gErr }, { data: eRows, error: eErr }] = await Promise.all([
          window.supabase.from('pharmacy_guard_schedules').select('id, pharmacy_id, start_at, end_at, note, auto_switch').eq('pharmacy_id', pid).order('start_at', { ascending: true }),
          window.supabase.from('pharmacy_expiry_batches').select('id, pharmacy_id, product, batch_no, expiry_date, qty, unit_price, shared').eq('pharmacy_id', pid).order('expiry_date', { ascending: true })
        ]);
        if (!gErr && Array.isArray(gRows)) saveGuardSchedules(gRows);
        if (!eErr && Array.isArray(eRows)) saveExpiryBatches(eRows);
      }
      await syncPeerExchangesOnly();
    } catch (e) {}

    initPeerRealtime();
  }

  function initPeerRealtime() {
    if (peerRtChannel || !window.supabase || typeof window.supabase.channel !== 'function') return;
    try {
      peerRtChannel = window.supabase
        .channel('pg_peer_exchanges_live')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'pharmacy_peer_exchanges' }, async (payload) => {
          await syncPeerExchangesOnly();
          const host = document.getElementById('subpanel-mgmt-expiry');
          if (host && host.style.display !== 'none') renderExpiryListsOnly();

          const row = payload && payload.new;
          const myPh = currentPharm();
          if (payload && payload.eventType === 'INSERT' && row && myPh && String(row.pharmacy_id) !== String(myPh.id)) {
            if (row.type === 'urgent_need') {
              const title = `🆘 Entraide Confraternelle : ${row.product || 'Dépannage urgent'}`;
              const desc = `${row.pharmacy_name || 'Une officine'} (${row.city || 'Cameroun'}) recherche en urgence (${row.qty || 1} u.)`;
              notify(title + ' — ' + desc, 'warning');
              if (window.PharmDash && typeof window.PharmDash.pushNotification === 'function') {
                window.PharmDash.pushNotification({
                  type: 'stock',
                  title,
                  desc,
                  space: 'management',
                  subtab: 'expiry',
                  targetId: 'subpanel-mgmt-expiry'
                });
              }
              if (window.PGNotify && typeof window.PGNotify.alert === 'function') {
                window.PGNotify.alert('🆘 Demande d\'entraide confraternelle urgente', {
                  body: `${row.pharmacy_name || 'Une officine'} (${row.city || 'Cameroun'}) signale un besoin de dépannage urgent.`,
                  tag: 'pg_peer_' + (row.id || Date.now()),
                  url: '/pharmacien.html',
                  critical: true
                });
              }
            }
          }
        })
        .subscribe();
    } catch (e) {}
  }

  async function addExpiryBatch() {
    const p = currentPharm();
    if (!p || !p.id) { notify('⚠️ Session officine requise.', 'error'); return; }
    const product = (document.getElementById('exp-product')?.value || '').trim();
    const batch = (document.getElementById('exp-batch')?.value || '').trim() || ('LOT-' + Date.now().toString().slice(-4));
    const expiry = document.getElementById('exp-date')?.value;
    const qty = Math.max(1, Number(document.getElementById('exp-qty')?.value) || 1);
    const price = Math.max(0, Number(document.getElementById('exp-price')?.value) || 0);
    if (!product || !expiry) { notify('⚠️ Produit et date de péremption requis.', 'error'); return; }

    const row = {
      id: 'exp_' + Date.now(),
      pharmacy_id: String(p.id),
      product,
      batch_no: batch,
      expiry_date: expiry,
      qty,
      unit_price: price,
      shared: false
    };
    try {
      if (window.supabase) {
        const { error } = await window.supabase.from('pharmacy_expiry_batches').upsert([row], { onConflict: 'id' });
        if (error) throw error;
      }
      const list = loadExpiryBatches();
      list.unshift(row);
      saveExpiryBatches(list);
      const inp = document.getElementById('exp-product'); if (inp) inp.value = '';
      const bInp = document.getElementById('exp-batch'); if (bInp) bInp.value = '';
      notify(`✅ Lot ${product} ajouté au suivi des péremptions.`, 'success');
      renderExpiryListsOnly();
    } catch (e) {
      console.error('addExpiryBatch error:', e);
      notify('❌ Erreur d\'enregistrement du lot : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function publishBatchToPeers(batchId) {
    const p = currentPharm();
    if (!p || !p.id) return;
    const batches = loadExpiryBatches();
    const b = batches.find((x) => x.id === batchId);
    if (!b || b.shared) return;

    const item = {
      id: 'peer_' + Date.now(),
      type: 'offer_short_expiry',
      pharmacy_id: String(p.id),
      pharmacy_name: p.name || 'Mon Officine',
      phone: p.phone || '',
      city: p.city || 'Cameroun',
      product: `${b.product} (${b.batch_no})`,
      qty: b.qty,
      expiry_date: b.expiry_date,
      unit_price: b.unit_price,
      status: 'open',
      created_at: new Date().toISOString()
    };

    try {
      if (window.supabase) {
        const { error: iErr } = await window.supabase.from('pharmacy_peer_exchanges').insert([item]);
        if (iErr) throw iErr;
        const { error: uErr } = await window.supabase
          .from('pharmacy_expiry_batches')
          .update({ shared: true })
          .eq('id', batchId)
          .eq('pharmacy_id', String(p.id));
        if (uErr) throw uErr;
      }
      b.shared = true;
      saveExpiryBatches(batches);
      const peers = loadPeerExchanges();
      peers.unshift(item);
      savePeerExchanges(peers);
      notify('🤝 Lot publié sur la Bourse de Dépannage Confraternel.', 'success');
      renderExpiryListsOnly();
    } catch (e) {
      console.error('publishBatchToPeers error:', e);
      notify('❌ Impossible de publier ce lot : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function publishUrgentNeed() {
    const p = currentPharm();
    if (!p || !p.id) return;
    const product = (document.getElementById('peer-need-product')?.value || '').trim();
    const qty = Math.max(1, Number(document.getElementById('peer-need-qty')?.value) || 5);
    if (!product) { notify('⚠️ Indiquez le médicament recherché en dépannage.', 'error'); return; }

    const item = {
      id: 'peer_' + Date.now(),
      type: 'urgent_need',
      pharmacy_id: String(p.id),
      pharmacy_name: p.name || 'Mon Officine',
      phone: p.phone || '',
      city: p.city || 'Cameroun',
      product,
      qty,
      expiry_date: '',
      unit_price: 0,
      status: 'open',
      created_at: new Date().toISOString()
    };

    try {
      if (window.supabase) {
        const { error } = await window.supabase.from('pharmacy_peer_exchanges').insert([item]);
        if (error) throw error;
      }
      const peers = loadPeerExchanges();
      peers.unshift(item);
      savePeerExchanges(peers);
      const inp = document.getElementById('peer-need-product'); if (inp) inp.value = '';
      notify(`🆘 Demande de dépannage diffusée pour ${product}.`, 'success');
      renderExpiryListsOnly();
    } catch (e) {
      console.error('publishUrgentNeed error:', e);
      notify('❌ Impossible de publier la demande : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  async function closePeerExchange(peerId) {
    const p = currentPharm();
    if (!p || !peerId) return;
    try {
      if (window.supabase) {
        const { error } = await window.supabase
          .from('pharmacy_peer_exchanges')
          .update({ status: 'closed' })
          .eq('id', peerId)
          .eq('pharmacy_id', String(p.id));
        if (error) throw error;
      }
      savePeerExchanges(loadPeerExchanges().filter((r) => r.id !== peerId));
      notify('✅ Annonce retirée de la bourse confraternelle.', 'info');
      renderExpiryListsOnly();
    } catch (e) {
      console.error('closePeerExchange error:', e);
      notify('❌ Impossible de retirer l\'annonce : ' + (e && e.message ? e.message : 'erreur serveur'), 'error');
    }
  }

  function renderExpiryListsOnly() {
    const bHost = document.getElementById('expiry-batches-list');
    const pHost = document.getElementById('peer-exchanges-list');
    const citySel = document.getElementById('peer-city-filter');
    if (!bHost || !pHost) {
      renderExpiryPeerPanel();
      return;
    }

    const p = currentPharm();
    const myPid = p && p.id ? String(p.id) : '';
    const batches = loadExpiryBatches();
    const allPeers = loadPeerExchanges();
    const now = Date.now();

    if (citySel) {
      const cities = [...new Set(allPeers.map((r) => r.city).filter(Boolean))].sort();
      citySel.innerHTML = '<option value="all">Toutes les villes</option>' +
        cities.map((c) => `<option value="${esc(c)}" ${peerCityFilter === c ? 'selected' : ''}>📍 ${esc(c)}</option>`).join('');
    }

    bHost.innerHTML = batches.length === 0
      ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12.5px;">Aucun lot à date courte enregistré.</div>'
      : batches.map((b) => {
          const expTime = new Date(b.expiry_date).getTime();
          const daysLeft = Number.isFinite(expTime) ? Math.ceil((expTime - now) / 86400000) : NaN;
          const badgeColor = !Number.isFinite(daysLeft)
            ? '#94a3b8'
            : (daysLeft <= 30 ? '#f87171' : (daysLeft <= 90 ? '#fbbf24' : '#34d399'));
          const label = !Number.isFinite(daysLeft)
            ? 'Date invalide'
            : (daysLeft <= 0 ? 'EXPIRÉ' : `J-${daysLeft}`);
          return `
            <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.65); border:1px solid ${badgeColor}; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <div>
                <div style="font-weight:800; color:#fff; font-size:13px;">💊 ${esc(b.product)} <span style="font-size:11px; color:#94a3b8;">(${esc(b.batch_no)})</span></div>
                <div style="font-size:11.5px; color:${badgeColor}; font-weight:700;">⏳ Exp. ${esc(b.expiry_date)} (${label}) · ${b.qty} boîtes${b.unit_price ? ` · ${Number(b.unit_price).toLocaleString('fr-FR')} F` : ''}</div>
              </div>
              <button type="button" class="btn btn--sm" data-pro-action="publish-batch" data-id="${esc(b.id)}" ${b.shared ? 'disabled' : ''} style="background:rgba(251,191,36,0.16); color:#fbbf24; border:1px solid rgba(251,191,36,0.45); font-size:11px; font-weight:800; ${b.shared ? 'opacity:0.65; cursor:default;' : ''}">
                ${b.shared ? '✅ Publié Confrères' : '🤝 Proposer Confrères'}
              </button>
            </div>
          `;
        }).join('');

    const peers = peerCityFilter === 'all'
      ? allPeers
      : allPeers.filter((r) => String(r.city || '').toLowerCase() === peerCityFilter.toLowerCase());

    pHost.innerHTML = peers.length === 0
      ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:12.5px;">Aucune annonce confraternelle ouverte pour ce filtre.</div>'
      : peers.map((pr) => {
          const isNeed = pr.type === 'urgent_need';
          const isMine = myPid && String(pr.pharmacy_id) === myPid;
          const cleanPh = String(pr.phone || '').replace(/\D/g, '').replace(/^237/, '');
          const waMsg = encodeURIComponent(`Bonjour Confrère (${pr.pharmacy_name}), je vous contacte via Pharma-Garde au sujet de : ${pr.product} (${pr.qty} boîtes).`);
          return `
            <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.65); border:1px solid ${isNeed ? 'rgba(239,68,68,0.45)' : 'rgba(16,185,129,0.4)'};">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:4px;">
                <span style="font-size:11px; font-weight:900; color:${isNeed ? '#f87171' : '#34d399'};">${isNeed ? '🆘 BESOIN DÉPANNAGE' : '📦 LOT DATE COURTE DISPONIBLE'}</span>
                <span style="font-size:11px; color:#94a3b8;">📍 ${esc(pr.city || 'Cameroun')}</span>
              </div>
              <div style="font-weight:800; color:#fff; font-size:13.5px;">${esc(pr.product)} · <span style="color:#fbbf24;">${pr.qty} boîtes</span></div>
              <div style="font-size:11.5px; color:#cbd5e1; margin:3px 0 8px;">🏥 ${esc(pr.pharmacy_name)} ${pr.expiry_date ? `· Exp. ${esc(pr.expiry_date)}` : ''} ${pr.unit_price ? `· ${Number(pr.unit_price).toLocaleString('fr-FR')} F/u` : ''}</div>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                ${(!isMine && pr.pharmacy_id) ? `<button type="button" class="btn btn--sm btn--primary" data-pro-action="chat-peer" data-peer-id="${esc(pr.pharmacy_id)}" data-peer-name="${esc(pr.pharmacy_name || 'Officine Confrère')}" data-ex-id="${esc(pr.id || '')}" data-product="${esc(pr.product || '')}" style="font-size:11.5px; font-weight:800;">💬 Messagerie Confrère</button>` : ''}
                ${(!isMine && cleanPh) ? `<a href="https://wa.me/237${cleanPh}?text=${waMsg}" target="_blank" rel="noopener noreferrer" class="btn btn--sm btn--secondary" style="text-decoration:none; font-size:11.5px;">📱 WhatsApp</a>` : ''}
                ${isMine ? `<button type="button" class="btn btn--sm" data-pro-action="close-peer" data-id="${esc(pr.id)}" style="background:rgba(239,68,68,0.14); color:#f87171; border:1px solid rgba(239,68,68,0.35); font-size:11.5px;">❌ Retirer mon annonce</button>` : ''}
              </div>
            </div>
          `;
        }).join('');
  }

  function renderExpiryPeerPanel() {
    const host = document.getElementById('subpanel-mgmt-expiry');
    if (!host) return;
    host.innerHTML = `
      <div class="pg-two-col-grid">
        <div class="pharm-card">
          <h4 style="margin:0 0 8px; font-size:14.5px; font-weight:800; color:#fbbf24;">⏳ Suivi des Péremptions (Lots à Date Courte)</h4>
          <p style="font-size:12px; color:var(--text-muted); margin-bottom:12px;">Anticipez les pertes et proposez en 1 clic vos lots à date courte aux officines voisines.</p>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:10px;">
            <input type="text" id="exp-product" class="form-input" placeholder="Médicament (ex: Doliprane)">
            <input type="text" id="exp-batch" class="form-input" placeholder="N° Lot (ex: LOT-24B)">
            <input type="date" id="exp-date" class="form-input">
            <div style="display:flex; gap:6px;">
              <input type="number" id="exp-qty" class="form-input" placeholder="Qté" value="10" min="1">
              <input type="number" id="exp-price" class="form-input" placeholder="Prix F" value="" min="0">
            </div>
          </div>
          <button type="button" class="btn btn--primary btn--sm btn--block" data-pro-action="add-expiry-batch" style="margin-bottom:14px;">➕ Ajouter au Suivi Péremptions</button>
          <div id="expiry-batches-list" style="display:flex; flex-direction:column; gap:8px;"></div>
        </div>

        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
            <h4 style="margin:0; font-size:14.5px; font-weight:800; color:#34d399;">🤝 Échanges Inter-Officines</h4>
            <select id="peer-city-filter" class="form-input form-select" data-pro-change="peer-city" style="width:auto; min-width:140px; padding:4px 8px; font-size:11.5px;">
              <option value="all">Toutes les villes</option>
            </select>
          </div>
          <p style="font-size:12px; color:var(--text-muted); margin-bottom:12px;">Signalez un besoin urgent de dépannage ou contactez une officine consoeur.</p>
          <div style="display:flex; gap:8px; margin-bottom:14px; flex-wrap:wrap;">
            <input type="text" id="peer-need-product" class="form-input" placeholder="Produit urgent recherché..." style="flex:1; min-width:160px;">
            <input type="number" id="peer-need-qty" class="form-input" value="5" min="1" style="width:76px;">
            <button type="button" class="btn btn--primary btn--sm" data-pro-action="publish-need">🆘 Demander</button>
          </div>
          <div id="peer-exchanges-list" style="display:flex; flex-direction:column; gap:8px;"></div>
        </div>
      </div>
    `;
    renderExpiryListsOnly();
  }

  // Montage des 2 sous-onglets dans #space-management + délégation d'événements
  function mountPharmacyPro() {
    const subtabs = document.querySelector('#space-management .pharm-subtabs');
    const spaceMgmt = document.getElementById('space-management');
    if (!subtabs || !spaceMgmt || document.getElementById('subtab-mgmt-guard-plan')) return;

    const btnGuard = document.createElement('button');
    btnGuard.type = 'button';
    btnGuard.className = 'pharm-subtab-btn';
    btnGuard.id = 'subtab-mgmt-guard-plan';
    btnGuard.innerHTML = '<span>🌙</span> Planning Tours de Garde';
    btnGuard.addEventListener('click', () => switchMgmtProTab('guard-plan'));

    const btnExpiry = document.createElement('button');
    btnExpiry.type = 'button';
    btnExpiry.className = 'pharm-subtab-btn';
    btnExpiry.id = 'subtab-mgmt-expiry';
    btnExpiry.innerHTML = '<span>⏳</span> Péremptions &amp; Dépannage';
    btnExpiry.addEventListener('click', () => switchMgmtProTab('expiry'));

    subtabs.appendChild(btnGuard);
    subtabs.appendChild(btnExpiry);

    const pGuard = document.createElement('div');
    pGuard.id = 'subpanel-mgmt-guard-plan';
    pGuard.style.display = 'none';
    const pExpiry = document.createElement('div');
    pExpiry.id = 'subpanel-mgmt-expiry';
    pExpiry.style.display = 'none';
    spaceMgmt.appendChild(pGuard);
    spaceMgmt.appendChild(pExpiry);

    // Délégation stricte (zéro onclick inline)
    spaceMgmt.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pro-action]');
      if (!btn) return;
      const act = btn.getAttribute('data-pro-action');
      if (act === 'export-guard-csv') exportGuardCSV();
      else if (act === 'add-guard-slot') addGuardSlot();
      else if (act === 'delete-guard-slot') deleteGuardSlot(btn.getAttribute('data-id'));
      else if (act === 'add-expiry-batch') addExpiryBatch();
      else if (act === 'publish-batch') publishBatchToPeers(btn.getAttribute('data-id'));
      else if (act === 'publish-need') publishUrgentNeed();
      else if (act === 'close-peer') closePeerExchange(btn.getAttribute('data-id'));
      else if (act === 'chat-peer') {
        if (window.PGMessaging && typeof window.PGMessaging.openThread === 'function') {
          const peerId = btn.getAttribute('data-peer-id') || '';
          const peerName = btn.getAttribute('data-peer-name') || 'Officine Confrère';
          const exId = btn.getAttribute('data-ex-id') || '';
          const prod = btn.getAttribute('data-product') || 'Entraide';
          window.PGMessaging.openThread({
            contextType: 'peer_exchange',
            contextRef: exId || prod,
            title: 'Entraide · ' + prod,
            myRole: 'pharmacy',
            peerRole: 'pharmacy',
            peerActorId: peerId,
            peerName: peerName,
            quickReplies: [
              'Bonjour Confrère, j\'ai ce produit disponible pour dépannage.',
              'Le lot est-il toujours disponible ? Je peux envoyer un coursier.',
              'Merci Confrère, échange confirmé !'
            ]
          });
        } else {
          toast('Messagerie confraternelle indisponible.', 'error');
        }
      }
    });

    spaceMgmt.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-pro-change="peer-city"]');
      if (!sel) return;
      peerCityFilter = sel.value || 'all';
      renderExpiryListsOnly();
    });

    startAutoGuardEngine();
  }

  function switchMgmtProTab(tab) {
    ['stats', 'stock', 'insurance', 'connector', 'guard-plan', 'expiry'].forEach((t) => {
      const b = document.getElementById('subtab-mgmt-' + t);
      const p = document.getElementById('subpanel-mgmt-' + t);
      if (b) b.classList.toggle('active', t === tab);
      if (p) p.style.display = (t === tab) ? 'block' : 'none';
    });
    if (tab === 'guard-plan') {
      renderGuardPanel();
      syncFromSupabase().then(() => renderGuardPanel()).catch(() => {});
    }
    if (tab === 'expiry') {
      renderExpiryPeerPanel();
      syncFromSupabase().then(() => renderExpiryListsOnly()).catch(() => {});
    }
  }

  function cleanup() {
    if (autoGuardTimer) { clearInterval(autoGuardTimer); autoGuardTimer = null; }
    if (peerRtChannel && window.supabase) {
      try { window.supabase.removeChannel(peerRtChannel); } catch (e) {}
      peerRtChannel = null;
    }
    lastAutoState = null;
    peerCityFilter = 'all';
  }

  window.PGPharmacyPro = {
    switchMgmtProTab,
    syncFromSupabase,
    initPeerRealtime,
    addGuardSlot,
    deleteGuardSlot,
    exportGuardCSV,
    addExpiryBatch,
    publishBatchToPeers,
    publishUrgentNeed,
    closePeerExchange,
    checkAutoGuardSwitch,
    cleanup
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountPharmacyPro);
  } else {
    mountPharmacyPro();
  }
})(window);
