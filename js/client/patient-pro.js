/**
 * Pharma-Garde v22.0 — Espace Patient Pro
 * ─────────────────────────────────────────────────────────────────
 * 1. Comparateur équitable des réponses officines :
 *    - Aucun prix inventé : affiche « Prix non communiqué » si absent
 *    - Les officines à 0 stock / sans prix ne passent jamais 1res au tri Prix
 *    - Poids assurance = 0 % si le patient n'a pas déclaré d'assurance
 *    - Mode « 100 % Dispo » filtre réellement sur les officines complètes
 *    - Distance exacte (fallback sur coordonnées réponse / cache inscrit)
 * 2. Rappels de prise fiables :
 *    - Date locale (non UTC), notifications via Service Worker (PGNotify)
 *    - Export calendrier .ics 1-clic pour alarmes écran verrouillé
 * 3. 🚨 SOS Urgence accessible dans TOUS les onglets (0 ms via cache,
 *    fallback dernière position connue, numéros configurables Cameroun)
 * • Zéro `onclick` inline (délégation d'événements stricte).
 *
 * Expose : window.PGPatientPro
 */
(function (window) {
  'use strict';

  const RX_HISTORY_KEY = 'pharmagarde_patient_rx_history_v11';
  const REMINDERS_KEY = 'pharmagarde_patient_reminders_v11';
  let currentSortMode = 'best'; // best | availability | insurance | distance | price
  let reminderLoop = null;
  let lastNotifiedMin = '';

  // Numéros d'urgence configurables (Cameroun — surchargeables via window.PG_EMERGENCY_NUMBERS)
  const DEFAULT_EMERGENCY_NUMBERS = [
    { key: 'samu', icon: '🚑', label: 'SAMU', number: '119', border: '#ef4444', color: '#f87171' },
    { key: 'fire', icon: '🚒', label: 'Pompiers', number: '118', border: '#f97316', color: '#fb923c' },
    { key: 'health', icon: '☎️', label: 'Urgence Santé', number: '1510', border: '#10b981', color: '#34d399' },
    { key: 'police', icon: '🚓', label: 'Police', number: '117', border: '#60a5fa', color: '#93c5fd' }
  ];

  function getEmergencyNumbers() {
    if (Array.isArray(window.PG_EMERGENCY_NUMBERS) && window.PG_EMERGENCY_NUMBERS.length > 0) {
      return window.PG_EMERGENCY_NUMBERS;
    }
    return DEFAULT_EMERGENCY_NUMBERS;
  }

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.App && typeof window.App.showToast === 'function') {
      window.App.showToast(msg, type || 'info');
    } else if (window.PG && typeof window.PG.toast === 'function') {
      window.PG.toast(msg, type || 'info');
    }
  }

  function getRegisteredCache() {
    try {
      const raw = JSON.parse(localStorage.getItem('pg_reg_pharmacies') || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (e) { return []; }
  }

  function resolvePharmacyCoords(resp, findPharmacyFn) {
    if (resp && isFinite(Number(resp.pharmacy_lat)) && isFinite(Number(resp.pharmacy_lng))) {
      return { lat: Number(resp.pharmacy_lat), lng: Number(resp.pharmacy_lng) };
    }
    const p = typeof findPharmacyFn === 'function' ? findPharmacyFn(resp.pharmacy_id) : null;
    if (p && isFinite(Number(p.lat)) && isFinite(Number(p.lng))) {
      return { lat: Number(p.lat), lng: Number(p.lng) };
    }
    const reg = getRegisteredCache().find((x) => String(x.id) === String(resp.pharmacy_id));
    if (reg && isFinite(Number(reg.lat)) && isFinite(Number(reg.lng))) {
      return { lat: Number(reg.lat), lng: Number(reg.lng) };
    }
    return null;
  }

  // ════════════════════════════════════════════════════════════════
  // 1. COMPARATEUR ÉQUITABLE DES RÉPONSES OFFICINES
  // ════════════════════════════════════════════════════════════════
  function scoreResponse(resp, userPos, findPharmacyFn, opts) {
    const o = opts || {};
    const hasInsurance = Boolean(o.hasInsurance);
    const entries = Object.entries(resp.medicines_status || {});
    const totalMeds = entries.length || 1;
    let inStockCount = 0;
    let insuredCount = 0;
    entries.forEach(([, st]) => {
      const s = String(st || '');
      if (s.startsWith('en_stock')) inStockCount++;
      if (s === 'en_stock_assure') insuredCount++;
    });

    const availabilityPct = Math.round((inStockCount / totalMeds) * 100);
    const insuredPct = Math.round((insuredCount / totalMeds) * 100);

    // Distance réelle (jamais 99 km inventé : null si coordonnées inconnues)
    let distanceKm = null;
    const coords = resolvePharmacyCoords(resp, findPharmacyFn);
    if (userPos && coords && window.Geolocation && typeof Geolocation.haversine === 'function') {
      distanceKm = parseFloat(Geolocation.haversine(userPos.lat, userPos.lng, coords.lat, coords.lng).toFixed(1));
    }

    // Prix RÉEL uniquement (jamais d'estimation arbitraire à 2 200 F)
    let catalogSum = 0;
    if (resp.medicines_prices && typeof resp.medicines_prices === 'object') {
      entries.forEach(([med, st]) => {
        if (String(st || '').startsWith('en_stock')) {
          const val = Number(resp.medicines_prices[med] || 0);
          if (val > 0) catalogSum += val;
        }
      });
    }
    const explicitPrice = Number(resp.estimated_price || resp.total_price || catalogSum || 0);
    const hasPrice = inStockCount > 0 && explicitPrice > 0;
    const estimatedPrice = hasPrice ? explicitPrice : null;

    // Pondération dynamique : assurance = 0 % si non déclarée ; prix redistribué si non communiqué
    const distScore = distanceKm !== null ? Math.max(0, 100 - Math.min(distanceKm, 20) * 5) : 50;
    const priceScore = hasPrice ? Math.max(0, 100 - Math.min(estimatedPrice / 500, 100)) : 0;

    let wAvail = 0.60, wIns = hasInsurance ? 0.20 : 0, wDist = hasInsurance ? 0.15 : 0.30, wPrice = hasPrice ? (hasInsurance ? 0.05 : 0.10) : 0;
    const wSum = wAvail + wIns + wDist + wPrice;
    const globalScore = Math.round(
      (availabilityPct * wAvail + insuredPct * wIns + distScore * wDist + priceScore * wPrice) / (wSum || 1)
    );

    return {
      availabilityPct,
      insuredPct,
      inStockCount,
      totalMeds,
      distanceKm,
      estimatedPrice,
      hasPrice,
      hasInsurance,
      globalScore
    };
  }

  function sortResponses(responses, userPos, findPharmacyFn, opts) {
    let decorated = (responses || []).map((r) => ({
      resp: r,
      meta: scoreResponse(r, userPos, findPharmacyFn, opts)
    }));

    // En mode « 100 % Dispo », filtrer réellement les officines disposant de 100 % des produits
    if (currentSortMode === 'availability') {
      const fullOnly = decorated.filter((d) => d.meta.availabilityPct === 100);
      if (fullOnly.length > 0) {
        decorated = fullOnly;
      }
    }

    const distVal = (d) => (d.meta.distanceKm !== null ? d.meta.distanceKm : Number.POSITIVE_INFINITY);
    // En tri prix, toute pharmacie à 0 stock ou sans prix communiqué passe en fin de liste (Infinity)
    const priceVal = (d) => (d.meta.inStockCount > 0 && d.meta.hasPrice ? d.meta.estimatedPrice : Number.POSITIVE_INFINITY);

    decorated.sort((a, b) => {
      if (currentSortMode === 'availability') {
        if (b.meta.availabilityPct !== a.meta.availabilityPct) return b.meta.availabilityPct - a.meta.availabilityPct;
        return distVal(a) - distVal(b);
      }
      if (currentSortMode === 'insurance') {
        if (b.meta.insuredPct !== a.meta.insuredPct) return b.meta.insuredPct - a.meta.insuredPct;
        return b.meta.globalScore - a.meta.globalScore;
      }
      if (currentSortMode === 'distance') {
        return distVal(a) - distVal(b);
      }
      if (currentSortMode === 'price') {
        const pa = priceVal(a), pb = priceVal(b);
        if (pa !== pb) return pa - pb;
        return b.meta.availabilityPct - a.meta.availabilityPct;
      }
      if (b.meta.globalScore !== a.meta.globalScore) return b.meta.globalScore - a.meta.globalScore;
      return distVal(a) - distVal(b);
    });

    return decorated;
  }

  function renderComparatorBar(shownCount, totalCount) {
    const total = typeof totalCount === 'number' ? totalCount : shownCount;
    const btns = [
      { id: 'best', label: '🏆 Meilleur Score' },
      { id: 'availability', label: '✅ 100% Dispo' },
      { id: 'insurance', label: '🛡️ Assurance' },
      { id: 'distance', label: '📍 Plus proche' },
      { id: 'price', label: '💰 Prix communiqué' }
    ];
    const filterInfo = (currentSortMode === 'availability' && shownCount < total)
      ? `<span style="font-size:10.5px; color:#34d399;">Filtré : ${shownCount}/${total} complètes</span>`
      : '<span style="font-size:10.5px; color:#94a3b8;">Tri multi-critères transparent</span>';

    return `
      <div class="pg-comparator-bar" style="background:rgba(15,23,42,0.82); border:1px solid rgba(52,211,153,0.35); border-radius:12px; padding:10px 12px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:6px; flex-wrap:wrap;">
          <span style="font-size:11.5px; font-weight:800; color:#fbbf24; text-transform:uppercase;">⚖️ Comparateur (${shownCount})</span>
          ${filterInfo}
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap;">
          ${btns.map((b) => `
            <button type="button" data-action="sort-mode" data-sort-mode="${b.id}" style="padding:5px 9px; border-radius:999px; font-size:11px; font-weight:700; cursor:pointer; border:1px solid ${currentSortMode === b.id ? '#34d399' : 'rgba(148,163,184,0.25)'}; background:${currentSortMode === b.id ? 'rgba(16,185,129,0.22)' : 'rgba(255,255,255,0.04)'}; color:${currentSortMode === b.id ? '#34d399' : '#cbd5e1'};">
              ${b.label}
            </button>
          `).join('')}
        </div>
      </div>
    `;
  }

  function renderScoreBadge(meta) {
    const color = meta.globalScore >= 80 ? '#34d399' : (meta.globalScore >= 55 ? '#fbbf24' : '#f87171');
    const bg = meta.globalScore >= 80 ? 'rgba(16,185,129,0.16)' : (meta.globalScore >= 55 ? 'rgba(251,191,36,0.15)' : 'rgba(239,68,68,0.15)');
    const tags = [
      `Score ${meta.globalScore}%`,
      `${meta.availabilityPct}% dispo`,
      meta.insuredPct > 0 ? 'Assuré' : null,
      meta.hasPrice ? `${meta.estimatedPrice.toLocaleString('fr-FR')} F` : 'Prix non communiqué'
    ].filter(Boolean).join(' · ');
    return `<div style="display:inline-flex; align-items:center; gap:6px; margin-top:4px; padding:3px 9px; border-radius:999px; background:${bg}; border:1px solid ${color}; color:${color}; font-size:10.5px; font-weight:800;">⚖️ ${esc(tags)}</div>`;
  }

  function setSortMode(mode) {
    currentSortMode = mode || 'best';
    if (window.App && typeof window.App.renderPatientResponses === 'function') {
      window.App.renderPatientResponses();
    }
  }

  // ════════════════════════════════════════════════════════════════
  // 2. HISTORIQUE LOCAL & RAPPELS DE PRISE (HEURE LOCALE + SW + ICS)
  // ════════════════════════════════════════════════════════════════
  function getRxHistory() {
    try { return JSON.parse(localStorage.getItem(RX_HISTORY_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveRxHistory(list) {
    try { localStorage.setItem(RX_HISTORY_KEY, JSON.stringify(list.slice(0, 60))); } catch (e) {}
  }
  function recordPrescriptionSearch(medicines, insuranceName) {
    if (!Array.isArray(medicines) || !medicines.length) return;
    const list = getRxHistory();
    list.unshift({
      id: 'rx_' + Date.now(),
      date: new Date().toISOString(),
      medicines: medicines.slice(),
      insurance: insuranceName || '',
      note: ''
    });
    saveRxHistory(list);
  }

  function getReminders() {
    try { return JSON.parse(localStorage.getItem(REMINDERS_KEY) || '[]'); } catch (e) { return []; }
  }
  function saveReminders(list) {
    try { localStorage.setItem(REMINDERS_KEY, JSON.stringify(list)); } catch (e) {}
  }

  // Date locale du téléphone (évite la bascule UTC à 01h00 à Douala !)
  function todayStr(refDate) {
    const d = refDate instanceof Date ? refDate : new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function deliverReminderNotification(hhmm, names) {
    notify(`⏰ Rappel médicament (${hhmm}) : ${names}`, 'info');
    if (window.PG && typeof PG.sound === 'function') PG.sound();
    // v28.0 : Ne jamais exposer le nom/dosage du médicament (PHI) sur l'écran de verrouillage OS
    const safeOsBody = 'Rappel de prise de médicament programmé — ouvrez Pharma-Garde pour voir les détails.';
    // Passer en priorité par PGNotify / Service Worker (compatible Android Chrome)
    if (window.PGNotify && typeof PGNotify.notify === 'function') {
      PGNotify.notify(`💊 Rappel de prise (${hhmm})`, {
        body: safeOsBody,
        tag: 'pg_rem_' + hhmm,
        url: '/index.html',
        force: true
      });
      return;
    }
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then((reg) => {
        if (reg && typeof reg.showNotification === 'function') {
          reg.showNotification(`Pharma-Garde — Rappel (${hhmm})`, { body: safeOsBody, icon: '/icon-192.png' });
        }
      }).catch(() => {});
    }
  }

  function startReminderWatcher() {
    if (reminderLoop) return;
    reminderLoop = setInterval(() => {
      const now = new Date();
      const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
      const key = todayStr(now) + '_' + hhmm;
      if (key === lastNotifiedMin) return;
      const list = getReminders().filter((r) => r.active !== false);
      const due = list.filter((r) => (r.times || []).includes(hhmm));
      if (due.length > 0) {
        lastNotifiedMin = key;
        const names = due.map((d) => `${d.medicine} (${d.dosage || '1 prise'})`).join(', ');
        deliverReminderNotification(hhmm, names);
      }
    }, 20000);
  }

  // Export calendrier .ics (alarmes natives téléphone même application fermée)
  function buildRemindersIcs(reminders) {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const dtStamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Pharma-Garde Cameroun//Rappels Traitement//FR'
    ];
    (reminders || []).forEach((r) => {
      (r.times || ['08:00']).forEach((t, idx) => {
        const [hh, mm] = String(t).split(':');
        const dtStart = `${y}${m}${day}T${String(hh || '08').padStart(2, '0')}${String(mm || '00').padStart(2, '0')}00`;
        const summary = `${r.medicine} (${r.dosage || '1 prise'})`.replace(/[\r\n,;]/g, ' ');
        lines.push(
          'BEGIN:VEVENT',
          `UID:${r.id}_${idx}@pharmagarde.cm`,
          `DTSTAMP:${dtStamp}`,
          `DTSTART:${dtStart}`,
          'RRULE:FREQ=DAILY;COUNT=14',
          `SUMMARY:Prise medicament - ${summary}`,
          'BEGIN:VALARM',
          'TRIGGER:PT0M',
          'ACTION:DISPLAY',
          `DESCRIPTION:Rappel Pharma-Garde : ${summary}`,
          'END:VALARM',
          'END:VEVENT'
        );
      });
    });
    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  function exportRemindersIcs() {
    const list = getReminders();
    if (!list.length) {
      notify('⚠️ Ajoutez au moins un rappel avant d\'exporter vers votre agenda.', 'error');
      return;
    }
    try {
      const ics = buildRemindersIcs(list);
      const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'PharmaGarde_Rappels_Traitement.ics';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('📅 Fichier agenda (.ics) téléchargé ! Ouvrez-le pour activer vos alarmes téléphone.', 'success');
    } catch (e) {
      notify('❌ Impossible d\'exporter le calendrier.', 'error');
    }
  }

  let activeCarnetTab = 'reminders';

  function openCarnetModal(tab) {
    activeCarnetTab = tab || 'reminders';
    let modal = document.getElementById('patient-carnet-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'patient-carnet-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'patient-carnet-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:560px;">
          <div class="modal-header">
            <div>
              <h3 id="patient-carnet-title" style="margin:0; font-size:16.5px; font-weight:800; color:#34d399;">📋 Rappels de Prise &amp; Historique</h3>
              <div style="font-size:11px; color:#94a3b8; margin-top:2px;">Stocké sur cet appareil (effaçable en 1 clic — pensez à effacer sur un téléphone partagé)</div>
            </div>
            <button type="button" class="btn btn--icon" data-pro-action="close-carnet" aria-label="Fermer">✕</button>
          </div>
          <div style="display:flex; gap:8px; padding:10px 18px; border-bottom:1px solid var(--border-default); background:rgba(0,0,0,0.2);">
            <button type="button" class="time-pill-btn active" id="carnet-tab-reminders" data-pro-action="tab" data-tab="reminders">⏰ Rappels de Prise</button>
            <button type="button" class="time-pill-btn" id="carnet-tab-history" data-pro-action="tab" data-tab="history">📜 Historique Recherches</button>
          </div>
          <div class="modal-body" id="patient-carnet-body" style="padding:16px 18px;"></div>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal) { modal.classList.remove('active'); return; }
        const actEl = e.target.closest('[data-pro-action]');
        if (!actEl) return;
        const act = actEl.getAttribute('data-pro-action');
        if (act === 'close-carnet') modal.classList.remove('active');
        else if (act === 'tab') switchCarnetTab(actEl.getAttribute('data-tab'));
        else if (act === 'add-reminder') addReminder();
        else if (act === 'export-ics') exportRemindersIcs();
        else if (act === 'toggle-taken') toggleTakenToday(actEl.getAttribute('data-id'));
        else if (act === 'delete-rem') deleteReminder(actEl.getAttribute('data-id'));
        else if (act === 'clear-history') clearRxHistory();
        else if (act === 'relaunch-rx') relaunchedRx(actEl);
      });
      document.body.appendChild(modal);
    }
    modal.classList.add('active');
    renderCarnetBody();
  }

  function switchCarnetTab(tab) {
    activeCarnetTab = tab;
    const b1 = document.getElementById('carnet-tab-reminders');
    const b2 = document.getElementById('carnet-tab-history');
    if (b1) b1.classList.toggle('active', tab === 'reminders');
    if (b2) b2.classList.toggle('active', tab === 'history');
    renderCarnetBody();
  }

  function renderCarnetBody() {
    const body = document.getElementById('patient-carnet-body');
    if (!body) return;

    if (activeCarnetTab === 'reminders') {
      const reminders = getReminders();
      const today = todayStr();
      body.innerHTML = `
        <div style="background:rgba(59,130,246,0.1); border:1px solid rgba(59,130,246,0.3); border-radius:10px; padding:9px 11px; margin-bottom:12px; font-size:11.5px; color:#cbd5e1; line-height:1.45;">
          ℹ️ Les alertes navigateur fonctionnent tant que l'application reste ouverte. Pour des alarmes fiables même téléphone verrouillé, utilisez <strong>📅 Exporter vers mon Agenda (.ics)</strong>.
        </div>
        <div style="background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.28); border-radius:12px; padding:12px; margin-bottom:14px;">
          <div style="font-size:12px; font-weight:800; color:#34d399; margin-bottom:8px;">➕ Nouveau Rappel de Prise</div>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="text" id="rem-med-name" class="form-input" maxlength="80" placeholder="Médicament (ex: Coartem)">
            <input type="text" id="rem-dosage" class="form-input" maxlength="80" placeholder="Posologie (ex: 1 cp matin/soir)">
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
            <input type="time" id="rem-time-1" class="form-input" value="08:00" style="flex:1; min-width:105px;">
            <input type="time" id="rem-time-2" class="form-input" value="20:00" style="flex:1; min-width:105px;">
            <button type="button" class="btn btn--primary btn--sm" data-pro-action="add-reminder">+ Programmer</button>
          </div>
        </div>
        ${reminders.length > 0 ? `
          <div style="margin-bottom:10px;">
            <button type="button" class="btn btn--secondary btn--sm btn--block" data-pro-action="export-ics">📅 Exporter mes rappels vers l'Agenda téléphone (.ics)</button>
          </div>
        ` : ''}
        <div style="display:flex; flex-direction:column; gap:10px;">
          ${reminders.length === 0 ? '<div style="text-align:center; padding:20px; color:#94a3b8; font-size:13px;">Aucun rappel programmé. Ajoutez votre traitement ci-dessus.</div>' : reminders.map((r) => {
            const takenToday = (r.takenDates || []).includes(today);
            return `
              <div style="background:rgba(30,41,59,0.6); border:1px solid ${takenToday ? 'rgba(16,185,129,0.5)' : 'rgba(148,163,184,0.18)'}; border-radius:12px; padding:12px; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
                <div>
                  <div style="font-weight:800; font-size:14px; color:#fff;">💊 ${esc(r.medicine)} <span style="font-size:12px; color:#94a3b8; font-weight:600;">· ${esc(r.dosage || '1 prise')}</span></div>
                  <div style="font-size:12px; color:#fbbf24; margin-top:3px;">⏰ ${(r.times || []).map(esc).join(' · ')}</div>
                </div>
                <div style="display:flex; gap:6px;">
                  <button type="button" class="btn btn--sm" data-pro-action="toggle-taken" data-id="${esc(r.id)}" style="background:${takenToday ? '#10b981' : 'rgba(16,185,129,0.15)'}; color:${takenToday ? '#0f172a' : '#34d399'}; border:1px solid rgba(16,185,129,0.4); font-weight:800;">
                    ${takenToday ? '✅ Pris aujourd\'hui' : 'Marquer pris'}
                  </button>
                  <button type="button" class="btn btn--sm" data-pro-action="delete-rem" data-id="${esc(r.id)}" aria-label="Supprimer ce rappel" style="background:rgba(239,68,68,0.12); color:#f87171; border:1px solid rgba(239,68,68,0.3);">🗑️</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    } else {
      const history = getRxHistory();
      body.innerHTML = `
        <div style="font-size:11.5px; color:#94a3b8; margin-bottom:10px; line-height:1.45;">
          🔒 Conservé localement sur ce navigateur (et synchronisé dans votre Carnet Médical uniquement si vous y êtes connecté). Sur un appareil partagé, effacez l'historique après usage.
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px;">
          <span style="font-size:12.5px; color:#cbd5e1; font-weight:700;">${history.length} recherche(s) enregistrée(s)</span>
          ${history.length > 0 ? '<button type="button" class="btn btn--sm btn--secondary" data-pro-action="clear-history" style="color:#f87171; border-color:rgba(239,68,68,0.35);">Effacer historique</button>' : ''}
        </div>
        <div style="display:flex; flex-direction:column; gap:10px;">
          ${history.length === 0 ? '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:13px;">Vos recherches et scans d\'ordonnances apparaîtront ici automatiquement.</div>' : history.map((h) => `
            <div style="background:rgba(30,41,59,0.55); border:1px solid rgba(148,163,184,0.18); border-radius:12px; padding:12px;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                <span style="font-size:12px; font-weight:700; color:#fbbf24;">📅 ${esc(new Date(h.date).toLocaleString('fr-FR'))}</span>
                ${h.insurance ? `<span style="font-size:11px; color:#60a5fa; font-weight:700;">🛡️ ${esc(h.insurance)}</span>` : ''}
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
                ${(h.medicines || []).map((m) => `<span style="padding:3px 9px; border-radius:999px; background:rgba(16,185,129,0.14); color:#34d399; font-size:11.5px; font-weight:700;">💊 ${esc(m)}</span>`).join('')}
              </div>
              <button type="button" class="btn btn--sm btn--secondary" data-pro-action="relaunch-rx" data-meds="${esc(JSON.stringify(h.medicines || []))}">
                🔄 Relancer cette recherche
              </button>
            </div>
          `).join('')}
        </div>
      `;
    }
  }

  function addReminder() {
    const med = (document.getElementById('rem-med-name')?.value || '').trim();
    const dosage = (document.getElementById('rem-dosage')?.value || '').trim();
    const t1 = document.getElementById('rem-time-1')?.value || '';
    const t2 = document.getElementById('rem-time-2')?.value || '';
    if (!med) { notify('⚠️ Indiquez le nom du médicament.', 'error'); return; }
    const times = Array.from(new Set([t1, t2].filter(Boolean)));
    if (!times.length) times.push('08:00');
    const list = getReminders();
    list.unshift({ id: 'rem_' + Date.now(), medicine: med, dosage: dosage || '1 prise', times, active: true, takenDates: [] });
    saveReminders(list);
    if (window.PGNotify && typeof PGNotify.requestPermission === 'function') {
      PGNotify.requestPermission(true);
    }
    notify(`⏰ Rappel programmé pour ${med} (${times.join(', ')})`, 'success');
    renderCarnetBody();
  }

  function toggleTakenToday(id) {
    const today = todayStr();
    const list = getReminders();
    const item = list.find((r) => r.id === id);
    if (!item) return;
    item.takenDates = item.takenDates || [];
    const idx = item.takenDates.indexOf(today);
    if (idx >= 0) item.takenDates.splice(idx, 1);
    else item.takenDates.push(today);
    saveReminders(list);
    renderCarnetBody();
  }

  function deleteReminder(id) {
    saveReminders(getReminders().filter((r) => r.id !== id));
    renderCarnetBody();
  }

  function clearRxHistory() {
    saveRxHistory([]);
    renderCarnetBody();
    notify('Historique local effacé.', 'info');
  }

  function relaunchedRx(btn) {
    try {
      const meds = JSON.parse(btn.dataset.meds || '[]');
      const modal = document.getElementById('patient-carnet-modal');
      if (modal) modal.classList.remove('active');
      if (window.PGPatientCare && typeof PGPatientCare.switchMode === 'function') {
        PGPatientCare.switchMode('pharmacies');
      }
      const searchBtn = document.getElementById('search-btn');
      if (searchBtn) searchBtn.click();
      if (window.App && typeof App.addMedicine === 'function') {
        meds.forEach((m) => App.addMedicine(m));
      }
    } catch (e) {}
  }

  // ════════════════════════════════════════════════════════════════
  // 3. SOS URGENCE INSTANTANÉ (0 ms CACHE + DERNIÈRE POSITION CONNUE)
  // ════════════════════════════════════════════════════════════════
  function getBestEmergencyPosition() {
    const live = window.Geolocation && Geolocation.getPosition ? Geolocation.getPosition() : null;
    if (live && isFinite(live.lat) && isFinite(live.lng)) return live;
    try {
      const saved = JSON.parse(sessionStorage.getItem('pg_last_fix') || 'null');
      if (saved && isFinite(saved.lat) && isFinite(saved.lng)) return saved;
    } catch (e) {}
    return null;
  }

  function findNearestGuardPharmacyFast() {
    const pos = getBestEmergencyPosition();
    if (!pos) {
      notify('📍 Position GPS introuvable — activez votre géolocalisation.', 'error');
      return null;
    }
    // Lecture INSTANTANÉE du cache (officines inscrites + base locale, sans JAMAIS attendre Overpass 10-20s !)
    const reg = getRegisteredCache();
    const local = (typeof LOCAL_PHARMACIES !== 'undefined' && Array.isArray(LOCAL_PHARMACIES)) ? LOCAL_PHARMACIES : [];
    const evalFn = window.PGPharmacyService && PGPharmacyService.evaluateOpeningHours;
    const hav = (window.Geolocation && Geolocation.haversine)
      || (window.PGPharmacyService && PGPharmacyService.haversine)
      || ((a, b, c, d) => Math.hypot(c - a, d - b) * 111);

    const pool = [...reg, ...local.map((p) => {
      const ev = evalFn && p.hours ? evalFn(p.hours) : { isOpen: null, hoursVerified: false };
      return Object.assign({}, p, {
        isOnDuty: !!p.isOnDuty,
        isOpen: p.isOnDuty ? true : (p.isOpen === false ? false : (ev.hoursVerified ? ev.isOpen : null)),
        hoursVerified: !!p.isOnDuty || ev.hoursVerified
      });
    })]
      .filter((p) => p && isFinite(Number(p.lat)) && isFinite(Number(p.lng)))
      .map((p) => Object.assign({}, p, { distance: parseFloat(hav(pos.lat, pos.lng, Number(p.lat), Number(p.lng)).toFixed(1)) }));

    // 1. Priorité absolue : pharmacie DE GARDE la plus proche
    const guards = pool.filter((p) => p.isOnDuty).sort((a, b) => a.distance - b.distance);
    if (guards.length > 0) return Object.assign({}, guards[0], { _sosTag: 'DE GARDE' });

    // 2. Sinon : pharmacie VÉRIFIÉE OUVERTE à l'heure actuelle de Douala (jamais une officine OSM non vérifiée)
    const verifiedOpen = pool.filter((p) => p.isOpen === true && p.hoursVerified !== false).sort((a, b) => a.distance - b.distance);
    if (verifiedOpen.length > 0) return Object.assign({}, verifiedOpen[0], { _sosTag: 'OUVERTE' });

    // 3. Dernier recours : plus proche officine inscrite avec avertissement explicite
    const registeredAny = pool.filter((p) => p.isRegistered).sort((a, b) => a.distance - b.distance);
    if (registeredAny.length > 0) return Object.assign({}, registeredAny[0], { _sosTag: 'HORAIRES À VÉRIFIER PAR TÉL.' });

    const anyNearest = pool.sort((a, b) => a.distance - b.distance);
    return anyNearest[0] ? Object.assign({}, anyNearest[0], { _sosTag: 'HORAIRES À VÉRIFIER' }) : null;
  }

  function triggerNearestGuardRoute() {
    const modal = document.getElementById('patient-sos-modal');
    if (modal) modal.classList.remove('active');
    const nearest = findNearestGuardPharmacyFast();
    if (!nearest) {
      notify('❌ Aucune pharmacie de garde localisée — appelez directement le SAMU (119).', 'error');
      return;
    }
    if (window.PGPatientCare && typeof PGPatientCare.switchMode === 'function') {
      PGPatientCare.switchMode('pharmacies');
    }
    if (window.App && typeof App.getRoute === 'function') {
      App.getRoute(Number(nearest.lat), Number(nearest.lng), `${nearest.name} (${nearest._sosTag})`);
    }
  }

  function shareMyEmergencyGPS() {
    const pos = getBestEmergencyPosition();
    if (!pos) { notify('Position GPS non détectée.', 'error'); return; }
    const mapsUrl = `https://www.google.com/maps?q=${pos.lat},${pos.lng}`;
    const txt = `🚨 URGENCE SANTÉ (Pharma-Garde) — Voici ma position GPS : ${mapsUrl}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(txt)}`, '_blank', 'noopener,noreferrer');
  }

  function shareMyEmergencySms() {
    const pos = getBestEmergencyPosition();
    if (!pos) { notify('Position GPS non détectée.', 'error'); return; }
    const mapsUrl = `https://www.google.com/maps?q=${pos.lat},${pos.lng}`;
    const txt = `URGENCE SANTE (Pharma-Garde) - Ma position GPS : ${mapsUrl}`;
    window.location.href = `sms:?body=${encodeURIComponent(txt)}`;
  }

  function openSosModal() {
    let modal = document.getElementById('patient-sos-modal');
    if (!modal) {
      const nums = getEmergencyNumbers();
      modal = document.createElement('div');
      modal.id = 'patient-sos-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'patient-sos-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:440px; border:1.5px solid rgba(239,68,68,0.6);">
          <div class="modal-header" style="background:rgba(239,68,68,0.12);">
            <h3 id="patient-sos-title" style="margin:0; font-size:17px; font-weight:900; color:#f87171;">🚨 SOS Urgence Santé — Cameroun</h3>
            <button type="button" class="btn btn--icon" data-sos-action="close" aria-label="Fermer SOS Urgence">✕</button>
          </div>
          <div class="modal-body" style="padding:18px; display:flex; flex-direction:column; gap:12px;">
            <button type="button" class="btn btn--primary btn--block" data-sos-action="nearest-guard" style="background:linear-gradient(135deg,#f59e0b,#d97706)!important; color:#0f172a!important; border:none!important; font-weight:900; min-height:50px;">
              🌙 Pharmacie de Garde la Plus Proche (Itinéraire Immédiat)
            </button>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              ${nums.map((n) => `
                <a href="tel:${esc(n.number)}" class="btn btn--secondary" style="border-color:${esc(n.border)}!important; color:${esc(n.color)}!important; text-decoration:none;">
                  ${n.icon} ${esc(n.label)} (${esc(n.number)})
                </a>
              `).join('')}
            </div>
            <p style="font-size:11px; color:#94a3b8; margin:0; text-align:center;">
              Numéros abrégés d'urgence au Cameroun — vérifiez leur joignabilité auprès de votre opérateur local.
            </p>
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
              <button type="button" class="btn btn--secondary btn--sm" data-sos-action="share-gps">
                📍 Position GPS (WhatsApp)
              </button>
              <button type="button" class="btn btn--secondary btn--sm" data-sos-action="share-gps-sms">
                📱 Partager par SMS
              </button>
            </div>
          </div>
        </div>
      `;
      modal.addEventListener('click', (e) => {
        if (e.target === modal) { modal.classList.remove('active'); return; }
        const actEl = e.target.closest('[data-sos-action]');
        if (!actEl) return;
        const act = actEl.getAttribute('data-sos-action');
        if (act === 'close') modal.classList.remove('active');
        else if (act === 'nearest-guard') triggerNearestGuardRoute();
        else if (act === 'share-gps') shareMyEmergencyGPS();
        else if (act === 'share-gps-sms') shareMyEmergencySms();
      });
      document.body.appendChild(modal);
    }
    modal.classList.add('active');
  }

  // Connexion aux boutons statiques `#btn-patient-carnet` et `#btn-sos-urgence` (zéro onclick inline)
  function mountPatientTools() {
    let btnCarnet = document.getElementById('btn-patient-carnet');
    let btnSos = document.getElementById('btn-sos-urgence');

    if (!btnCarnet || !btnSos) {
      const actions = document.getElementById('main-actions');
      if (actions && !document.getElementById('patient-pro-strip')) {
        const strip = document.createElement('div');
        strip.id = 'patient-pro-strip';
        strip.style.cssText = 'display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:12px;';
        strip.innerHTML = `
          <button type="button" id="btn-patient-carnet" class="btn btn--sm" style="background:rgba(59,130,246,0.12); color:#93c5fd; border:1px solid rgba(59,130,246,0.35); border-radius:10px; font-size:12px; font-weight:700; min-height:38px;">
            📋 Rappels &amp; Historique
          </button>
          <button type="button" id="btn-sos-urgence" class="btn btn--sm" style="background:rgba(239,68,68,0.16); color:#f87171; border:1px solid rgba(239,68,68,0.48); border-radius:10px; font-size:12px; font-weight:800; min-height:38px;">
            🚨 SOS Urgence
          </button>
        `;
        actions.insertAdjacentElement('beforebegin', strip);
        btnCarnet = document.getElementById('btn-patient-carnet');
        btnSos = document.getElementById('btn-sos-urgence');
      }
    }

    if (btnCarnet && !btnCarnet._pgBound) {
      btnCarnet._pgBound = true;
      btnCarnet.addEventListener('click', () => openCarnetModal('reminders'));
    }
    if (btnSos && !btnSos._pgBound) {
      btnSos._pgBound = true;
      btnSos.addEventListener('click', () => openSosModal());
    }
    startReminderWatcher();
  }

  window.PGPatientPro = {
    scoreResponse,
    sortResponses,
    renderComparatorBar,
    renderScoreBadge,
    setSortMode,
    recordPrescriptionSearch,
    openCarnetModal,
    switchCarnetTab,
    addReminder,
    toggleTakenToday,
    deleteReminder,
    clearRxHistory,
    relaunchedRx,
    exportRemindersIcs,
    buildRemindersIcs,
    todayStr,
    openSosModal,
    findNearestGuardPharmacyFast,
    triggerNearestGuardRoute,
    shareMyEmergencyGPS,
    shareMyEmergencySms
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountPatientTools);
  } else {
    mountPatientTools();
  }
})(window);
