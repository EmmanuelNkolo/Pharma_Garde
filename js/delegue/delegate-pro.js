/**
 * Pharma-Garde v26.0 — Espace Délégué Médical Pro (Durci)
 * ─────────────────────────────────────────────────────────────────
 * 1. Planificateur de tournée géographique optimisée (2 à 10 officines réelles)
 * 2. Compte-rendu de visite vocal / rapide synchronisé Supabase + export PDF/CSV sûr
 * 3. Échantillonnage & traçabilité synchronisés Supabase (vérification stricte { error })
 * • 100 % délégation `data-dpro-action` (zéro `onclick` inline / zéro XSS)
 * • Zéro pharmacie fictive, `auth.getUser()` prioritaire, `resetState()` au logout
 * Expose : window.PGDelegatePro
 */
(function (window) {
  'use strict';

  const TOURS_KEY = 'pharmagarde_delegate_tours_v11';
  const REPORTS_KEY = 'pharmagarde_delegate_visit_reports_v11';
  const SAMPLES_KEY = 'pharmagarde_delegate_samples_v11';

  let selectedIds = new Set();
  let lastOptimizedRoute = [];
  let recognition = null;
  let activeSubTab = 'tour';
  let delegatedBound = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function randomCode(prefix) {
    const b = new Uint8Array(4);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(b);
    else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
    return prefix + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase().slice(0, 6);
  }

  function haversine(a, b) {
    const R = 6371, toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR, dLon = (b.lng - a.lng) * toR;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  function getCandidatePharmacies() {
    if (window.DelegateApp && typeof DelegateApp.getLoadedPharmacies === 'function') {
      return DelegateApp.getLoadedPharmacies()
        .filter((p) => p && isFinite(Number(p.lat)) && isFinite(Number(p.lng)))
        .map((p) => Object.assign({}, p, { lat: Number(p.lat), lng: Number(p.lng) }))
        .slice(0, 60);
    }
    return [];
  }

  function getStartOrigin() {
    if (window.DelegateApp && typeof DelegateApp.getCurrentCoords === 'function') {
      const c = DelegateApp.getCurrentCoords();
      if (c && isFinite(c.lat) && isFinite(c.lng)) return c;
    }
    if (window.Geolocation && Geolocation.getPosition && Geolocation.getPosition()) {
      return Geolocation.getPosition();
    }
    return { lat: 4.0511, lng: 9.7085 };
  }

  function optimizeOrder(origin, points) {
    if (points.length <= 1) return points.slice();
    const unvisited = points.slice();
    const route = [];
    let cur = origin;
    while (unvisited.length > 0) {
      let bestIdx = 0, bestD = Infinity;
      for (let i = 0; i < unvisited.length; i++) {
        const d = haversine(cur, unvisited[i]);
        if (d < bestD) { bestD = d; bestIdx = i; }
      }
      cur = unvisited.splice(bestIdx, 1)[0];
      route.push(cur);
    }
    const pathLen = (arr) => {
      let sum = haversine(origin, arr[0]);
      for (let i = 0; i < arr.length - 1; i++) sum += haversine(arr[i], arr[i + 1]);
      return sum;
    };
    let improved = true;
    while (improved) {
      improved = false;
      for (let i = 0; i < route.length - 1; i++) {
        for (let k = i + 1; k < route.length; k++) {
          const cand = route.slice(0, i).concat(route.slice(i, k + 1).reverse(), route.slice(k + 1));
          if (pathLen(cand) + 0.01 < pathLen(route)) {
            route.splice(0, route.length, ...cand);
            improved = true;
          }
        }
      }
    }
    return route;
  }

  function loadReports() { try { return JSON.parse(localStorage.getItem(REPORTS_KEY) || '[]'); } catch (e) { return []; } }
  function saveReports(l) { try { localStorage.setItem(REPORTS_KEY, JSON.stringify(l.slice(0, 100))); } catch (e) {} }
  function loadSamples() { try { return JSON.parse(localStorage.getItem(SAMPLES_KEY) || '[]'); } catch (e) { return []; } }
  function saveSamples(l) { try { localStorage.setItem(SAMPLES_KEY, JSON.stringify(l.slice(0, 100))); } catch (e) {} }

  function resetState() {
    selectedIds = new Set();
    lastOptimizedRoute = [];
    if (recognition) { try { recognition.stop(); } catch (e) {} recognition = null; }
    try {
      localStorage.removeItem(TOURS_KEY);
      localStorage.removeItem(REPORTS_KEY);
      localStorage.removeItem(SAMPLES_KEY);
    } catch (e) {}
    const body = document.getElementById('delegate-pro-body');
    if (body) body.innerHTML = '';
    document.getElementById('delegate-pro-modal')?.classList.remove('active');
  }

  async function getCurrentDelegateId() {
    if (window.supabase && window.supabase.auth) {
      try {
        const { data, error } = await window.supabase.auth.getUser();
        if (!error && data && data.user && data.user.id) return String(data.user.id);
      } catch (e) {}
    }
    return null;
  }

  async function syncFromSupabase() {
    if (!window.supabase) return;
    const did = await getCurrentDelegateId();
    if (!did) return;
    const [repRes, smpRes] = await Promise.all([
      window.supabase.from('delegate_visit_reports').select('*').eq('delegate_id', did).order('visited_at', { ascending: false }).limit(80),
      window.supabase.from('delegate_samples').select('*').eq('delegate_id', did).order('date', { ascending: false }).limit(80)
    ]);
    if (!repRes.error && Array.isArray(repRes.data)) {
      const mapped = repRes.data.map((r) => ({ id: r.id, date: r.visited_at || r.created_at, pharmacy: r.pharmacy, lab: r.lab, summary: r.summary }));
      saveReports(mapped);
    }
    if (!smpRes.error && Array.isArray(smpRes.data)) {
      saveSamples(smpRes.data);
    }
  }

  function bindDelegatedEvents() {
    if (delegatedBound) return;
    delegatedBound = true;

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-dpro-action]');
      if (!btn) return;
      const act = btn.getAttribute('data-dpro-action');
      if (act === 'close-modal') {
        document.getElementById('delegate-pro-modal')?.classList.remove('active');
      } else if (act === 'switch-tab') {
        switchTab(btn.getAttribute('data-tab'));
      } else if (act === 'pick-pharmacy') {
        togglePharmacyPick(btn.getAttribute('data-id'));
      } else if (act === 'compute-tour') {
        computeOptimizedTour();
      } else if (act === 'open-maps-tour') {
        openGoogleMapsTour();
      } else if (act === 'start-voice') {
        startVoiceDictation();
      } else if (act === 'add-tag') {
        addQuickTag(btn.getAttribute('data-tag') || '');
      } else if (act === 'save-report') {
        saveVisitReport();
      } else if (act === 'export-reports-pdf') {
        exportReportsPDF();
      } else if (act === 'export-reports-csv') {
        exportReportsCSV();
      } else if (act === 'add-sample') {
        addSampleEntry();
      } else if (act === 'export-samples-csv') {
        exportSamplesCSV();
      }
    });
  }

  function openProModal(tab) {
    bindDelegatedEvents();
    activeSubTab = tab || 'tour';
    let modal = document.getElementById('delegate-pro-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'delegate-pro-modal';
      modal.className = 'modal-overlay';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'dpro-modal-title');
      modal.innerHTML = `
        <div class="modal-content" style="max-width:760px;">
          <div class="modal-header">
            <div>
              <h3 id="dpro-modal-title" style="margin:0; font-size:17px; font-weight:900; color:#fbbf24;">🗺️ Tournée Optimisée, Compte-Rendu &amp; Échantillons</h3>
              <div style="font-size:11.5px; color:#94a3b8; margin-top:2px;">Outils terrain synchronisés pour Délégués Médicaux</div>
            </div>
            <button type="button" class="btn btn--icon" data-dpro-action="close-modal" aria-label="Fermer">✕</button>
          </div>
          <div role="tablist" style="display:flex; gap:8px; padding:10px 18px; border-bottom:1px solid var(--border-default); background:rgba(0,0,0,0.2); flex-wrap:wrap;">
            <button type="button" role="tab" aria-selected="true" class="time-pill-btn active" id="dpro-tab-tour" data-dpro-action="switch-tab" data-tab="tour" style="white-space:normal;">🗺️ Tournée (2–10)</button>
            <button type="button" role="tab" aria-selected="false" class="time-pill-btn" id="dpro-tab-reports" data-dpro-action="switch-tab" data-tab="reports" style="white-space:normal;">🎙️ Compte-Rendu</button>
            <button type="button" role="tab" aria-selected="false" class="time-pill-btn" id="dpro-tab-samples" data-dpro-action="switch-tab" data-tab="samples" style="white-space:normal;">🧪 Échantillons</button>
          </div>
          <div class="modal-body" id="delegate-pro-body" style="padding:16px 18px;"></div>
        </div>
      `;
      modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
      document.body.appendChild(modal);
    }
    try {
      const savedTour = JSON.parse(localStorage.getItem(TOURS_KEY) || 'null');
      if (savedTour && Array.isArray(savedTour.stops)) lastOptimizedRoute = savedTour.stops;
    } catch (e) {}
    modal.classList.add('active');
    switchTab(activeSubTab);
    syncFromSupabase().then(() => renderBody()).catch(() => {});
  }

  function switchTab(tab) {
    activeSubTab = tab;
    ['tour', 'reports', 'samples'].forEach((t) => {
      const b = document.getElementById('dpro-tab-' + t);
      if (b) {
        b.classList.toggle('active', t === tab);
        b.setAttribute('aria-selected', t === tab ? 'true' : 'false');
      }
    });
    renderBody();
  }

  function togglePharmacyPick(id) {
    if (!id) return;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else {
      if (selectedIds.size >= 10) { notify('⚠️ Maximum 10 officines par tournée optimisée.', 'info'); return; }
      selectedIds.add(id);
    }
    renderBody();
  }

  function computeOptimizedTour() {
    const all = getCandidatePharmacies();
    const chosen = all.filter((p) => selectedIds.has(String(p.id)));
    if (chosen.length < 2) {
      notify('⚠️ Sélectionnez entre 2 et 10 officines pour calculer l\'itinéraire optimal.', 'error');
      return;
    }
    const origin = getStartOrigin();
    lastOptimizedRoute = optimizeOrder(origin, chosen);
    try { localStorage.setItem(TOURS_KEY, JSON.stringify({ created_at: new Date().toISOString(), stops: lastOptimizedRoute })); } catch (e) {}
    notify(`✅ Tournée optimisée calculée (${lastOptimizedRoute.length} officines) !`, 'success');
    renderBody();
  }

  function openGoogleMapsTour() {
    if (!lastOptimizedRoute.length) return;
    const origin = getStartOrigin();
    const dest = lastOptimizedRoute[lastOptimizedRoute.length - 1];
    const waypoints = lastOptimizedRoute.slice(0, -1).map((p) => `${p.lat},${p.lng}`).join('|');
    const url = `https://www.google.com/maps/dir/?api=1&origin=${origin.lat},${origin.lng}&destination=${dest.lat},${dest.lng}${waypoints ? '&waypoints=' + encodeURIComponent(waypoints) : ''}&travelmode=driving`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function startVoiceDictation() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    const area = document.getElementById('dpro-report-text');
    if (!SR) {
      notify('ℹ️ Dictée vocale non supportée sur ce navigateur — saisissez directement au clavier.', 'info');
      return;
    }
    if (recognition) { try { recognition.stop(); } catch (e) {} recognition = null; }
    recognition = new SR();
    recognition.lang = (window.I18n && I18n.getLang() === 'en') ? 'en-US' : 'fr-FR';
    recognition.interimResults = false;
    recognition.onresult = (e) => {
      const txt = e.results[0][0].transcript;
      if (area) area.value = (area.value ? area.value + ' ' : '') + txt;
      notify('🎙️ Dictée ajoutée au compte-rendu.', 'success');
    };
    recognition.onerror = () => notify('⚠️ Micro indisponible ou autorisation refusée.', 'error');
    recognition.start();
    notify('🎙️ Parlez maintenant...', 'info');
  }

  function addQuickTag(tag) {
    const area = document.getElementById('dpro-report-text');
    if (area) area.value = (area.value ? area.value + ' · ' : '') + tag;
  }

  async function saveVisitReport() {
    const pharm = (document.getElementById('dpro-report-pharm')?.value || '').trim();
    const lab = (document.getElementById('dpro-report-lab')?.value || '').trim();
    const text = (document.getElementById('dpro-report-text')?.value || '').trim();
    if (!pharm || !text) { notify('⚠️ Officine et compte-rendu requis.', 'error'); return; }
    const did = await getCurrentDelegateId();
    if (!window.supabase || !did) {
      notify('❌ Connexion Supabase authentifiée requise pour enregistrer un compte-rendu.', 'error');
      return;
    }
    const nowIso = new Date().toISOString();
    const report = { id: 'cr_' + Date.now() + '_' + randomCode(''), date: nowIso, pharmacy: pharm, lab: lab || 'Laboratoire', summary: text };
    const { error } = await window.supabase.from('delegate_visit_reports').upsert([{
      id: report.id,
      delegate_id: did,
      pharmacy: report.pharmacy,
      lab: report.lab,
      summary: report.summary,
      visited_at: nowIso
    }], { onConflict: 'id' });
    if (error) {
      notify('❌ Erreur serveur : ' + (error.message || 'impossible d\'enregistrer le compte-rendu.'), 'error');
      return;
    }
    const list = loadReports();
    list.unshift(report);
    saveReports(list);
    notify('✅ Compte-rendu de visite enregistré sur Supabase !', 'success');
    renderBody();
  }

  function exportReportsCSV() {
    const list = loadReports();
    if (window.PG && PG.exportCSV) {
      PG.exportCSV('comptes_rendus_visites_labo.csv', ['Date', 'Officine', 'Laboratoire', 'Compte_Rendu'],
        list.map((r) => [r.date, r.pharmacy, r.lab, r.summary]));
    }
  }

  async function exportReportsPDF() {
    const list = loadReports();
    if (window.PG && PG.exportPDF && PG.reportShell && PG.reportTable) {
      const tbl = PG.reportTable(['Date', 'Officine', 'Laboratoire', 'Compte-rendu'],
        list.map((r) => [new Date(r.date).toLocaleString('fr-FR'), r.pharmacy, r.lab, r.summary]));
      await PG.exportPDF(PG.reportShell('Comptes-Rendus de Visites Terrain', `${list.length} visite(s) documentée(s)`, tbl), 'rapport_visites_delegue.pdf');
    }
  }

  async function addSampleEntry() {
    const product = (document.getElementById('smp-product')?.value || '').trim();
    const lab = (document.getElementById('smp-lab')?.value || '').trim() || 'Laboratoire';
    const batch = (document.getElementById('smp-batch')?.value || '').trim() || ('LOT-' + Date.now().toString().slice(-4));
    const recipient = (document.getElementById('smp-recipient')?.value || '').trim();
    const rType = document.getElementById('smp-type')?.value || 'Pharmacie';
    const qty = Math.max(1, Number(document.getElementById('smp-qty')?.value) || 1);
    if (!product || !recipient) { notify('⚠️ Produit et destinataire requis.', 'error'); return; }
    const did = await getCurrentDelegateId();
    if (!window.supabase || !did) {
      notify('❌ Connexion Supabase authentifiée requise pour enregistrer une remise d\'échantillons.', 'error');
      return;
    }
    const entry = {
      id: 'smp_' + Date.now() + '_' + randomCode(''),
      delegate_id: did,
      date: new Date().toISOString(),
      lab,
      product,
      batch_no: batch,
      recipient_name: recipient,
      recipient_type: rType,
      qty,
      receipt_code: randomCode('ECH-')
    };
    const { error } = await window.supabase.from('delegate_samples').upsert([entry], { onConflict: 'id' });
    if (error) {
      notify('❌ Erreur serveur : ' + (error.message || 'impossible d\'enregistrer la remise.'), 'error');
      return;
    }
    const list = loadSamples();
    list.unshift(entry);
    saveSamples(list);
    notify(`🧪 Remise enregistrée sur Supabase (${qty} boîte(s) · Code ${entry.receipt_code})`, 'success');
    renderBody();
  }

  function exportSamplesCSV() {
    const list = loadSamples();
    if (window.PG && PG.exportCSV) {
      PG.exportCSV('tracabilite_echantillons_medicaux.csv', ['Date', 'Code', 'Laboratoire', 'Produit', 'Lot', 'Type', 'Destinataire', 'Qte'],
        list.map((s) => [s.date, s.receipt_code, s.lab, s.product, s.batch_no, s.recipient_type, s.recipient_name, s.qty]));
    }
  }

  function renderBody() {
    const body = document.getElementById('delegate-pro-body');
    if (!body) return;

    if (activeSubTab === 'tour') {
      const all = getCandidatePharmacies();
      const origin = getStartOrigin();
      let totalKm = 0;
      if (lastOptimizedRoute.length) {
        totalKm = haversine(origin, lastOptimizedRoute[0]);
        for (let i = 0; i < lastOptimizedRoute.length - 1; i++) {
          totalKm += haversine(lastOptimizedRoute[i], lastOptimizedRoute[i + 1]);
        }
      }
      body.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:12px;">
          <span style="font-size:12.5px; color:#cbd5e1;">Sélectionnez <strong>2 à 10 officines réelles</strong> (${selectedIds.size}/10 sélectionnées) :</span>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn--primary btn--sm" data-dpro-action="compute-tour">⚡ Optimiser l'Ordre de Visite</button>
            ${lastOptimizedRoute.length ? '<button type="button" class="btn btn--secondary btn--sm" data-dpro-action="open-maps-tour" style="color:#60a5fa; border-color:rgba(96,165,250,0.4);">🧭 Google Maps Multi-Étapes</button>' : ''}
          </div>
        </div>
        ${all.length === 0
          ? '<div style="text-align:center; padding:20px; color:#94a3b8; font-size:13px;">Aucune officine géolocalisée chargée dans votre zone. Vérifiez votre rayon ou votre connexion.</div>'
          : `<div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(210px, 1fr)); gap:8px; max-height:210px; overflow-y:auto; padding:4px; margin-bottom:14px;">
              ${all.map((p) => {
                const picked = selectedIds.has(String(p.id));
                return `
                  <button type="button" data-dpro-action="pick-pharmacy" data-id="${esc(p.id)}" style="text-align:left; padding:9px 11px; border-radius:10px; cursor:pointer; background:${picked ? 'rgba(16,185,129,0.18)' : 'rgba(30,41,59,0.55)'}; border:1px solid ${picked ? '#34d399' : 'rgba(148,163,184,0.2)'}; color:#f8fafc;">
                    <div style="font-weight:800; font-size:12.5px;">${picked ? '✅ ' : '○ '}${esc(p.name)}</div>
                    <div style="font-size:11px; color:#94a3b8; margin-top:2px;">📍 ${esc(p.quarter || p.city || 'Cameroun')}</div>
                  </button>
                `;
              }).join('')}
            </div>`
        }
        ${lastOptimizedRoute.length ? `
          <div style="background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.35); border-radius:12px; padding:12px;">
            <div style="font-weight:800; color:#34d399; font-size:13px; margin-bottom:8px;">🏁 Ordre Optimal Calculé · Distance totale : ${totalKm.toFixed(1)} km (~${Math.max(10, Math.round(totalKm * 3))} min)</div>
            <ol style="margin:0; padding-left:18px; display:flex; flex-direction:column; gap:5px; font-size:12.5px; color:#e2e8f0;">
              ${lastOptimizedRoute.map((p) => `<li><strong>${esc(p.name)}</strong> — <span style="color:#94a3b8;">${esc(p.address || p.quarter || p.city || '')}</span></li>`).join('')}
            </ol>
          </div>
        ` : ''}
      `;
    } else if (activeSubTab === 'reports') {
      const list = loadReports();
      body.innerHTML = `
        <div style="background:rgba(30,41,59,0.55); border:1px solid rgba(148,163,184,0.18); border-radius:12px; padding:12px; margin-bottom:14px;">
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="text" id="dpro-report-pharm" class="form-input" placeholder="Nom de l'officine / Médecin visité *" aria-label="Nom de l'officine ou du médecin">
            <input type="text" id="dpro-report-lab" class="form-input" placeholder="Laboratoire concerné (ex: Sanofi)" aria-label="Laboratoire concerné">
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
            <button type="button" class="btn btn--sm btn--secondary" data-dpro-action="start-voice" style="color:#fbbf24; border-color:rgba(251,191,36,0.45);">🎙️ Dictée Vocale</button>
            <button type="button" class="btn btn--sm btn--secondary" data-dpro-action="add-tag" data-tag="Stock vérifié OK">+ Stock OK</button>
            <button type="button" class="btn btn--sm btn--secondary" data-dpro-action="add-tag" data-tag="Commande grossiste passée">+ Commande</button>
            <button type="button" class="btn btn--sm btn--secondary" data-dpro-action="add-tag" data-tag="Échantillons remis">+ Échantillons</button>
            <button type="button" class="btn btn--sm btn--secondary" data-dpro-action="add-tag" data-tag="Rupture signalée">+ Rupture</button>
          </div>
          <textarea id="dpro-report-text" class="form-input" rows="3" placeholder="Dictez ou saisissez votre compte-rendu de visite..." aria-label="Compte-rendu de visite" style="min-height:76px; margin-bottom:10px;"></textarea>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn--primary btn--sm" data-dpro-action="save-report">💾 Enregistrer Compte-Rendu</button>
            <button type="button" class="btn btn--secondary btn--sm" data-dpro-action="export-reports-pdf">📄 Export PDF Labo</button>
            <button type="button" class="btn btn--secondary btn--sm" data-dpro-action="export-reports-csv">📥 Export CSV</button>
          </div>
        </div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          ${list.length === 0 ? '<div style="text-align:center; padding:18px; color:#94a3b8; font-size:13px;">Aucun compte-rendu enregistré.</div>' : list.map((r) => `
            <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.65); border:1px solid rgba(148,163,184,0.16);">
              <div style="display:flex; justify-content:space-between; font-size:11.5px; color:#fbbf24; font-weight:700; gap:6px; flex-wrap:wrap;">
                <span>🏥 ${esc(r.pharmacy)} · 🔬 ${esc(r.lab)}</span>
                <span style="color:#94a3b8;">${esc(new Date(r.date).toLocaleString('fr-FR'))}</span>
              </div>
              <div style="font-size:12.5px; color:#e2e8f0; margin-top:5px; line-height:1.45;">${esc(r.summary)}</div>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      const samples = loadSamples();
      const totalBoxes = samples.reduce((s, x) => s + Number(x.qty || 0), 0);
      body.innerHTML = `
        <div style="background:rgba(30,41,59,0.55); border:1px solid rgba(148,163,184,0.18); border-radius:12px; padding:12px; margin-bottom:14px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:10px;">
            <span style="font-size:13px; font-weight:800; color:#34d399;">🧪 Nouvelle Remise d'Échantillons Médicaux</span>
            <span style="font-size:12px; color:#fbbf24; font-weight:800;">Total remis : ${totalBoxes} boîte(s)</span>
          </div>
          <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(150px, 1fr)); gap:8px; margin-bottom:10px;">
            <input type="text" id="smp-product" class="form-input" placeholder="Produit / Molécule *" aria-label="Produit ou molécule">
            <input type="text" id="smp-lab" class="form-input" placeholder="Laboratoire (ex: GSK)" aria-label="Laboratoire">
            <input type="text" id="smp-batch" class="form-input" placeholder="N° de lot" aria-label="Numéro de lot">
            <select id="smp-type" class="form-input form-select" aria-label="Type de destinataire"><option value="Pharmacie">🏥 Officine</option><option value="Médecin">👨‍⚕️ Médecin Prescripteur</option></select>
            <input type="text" id="smp-recipient" class="form-input" placeholder="Nom Officine ou Médecin *" aria-label="Nom du destinataire">
            <input type="number" id="smp-qty" class="form-input" value="3" min="1" placeholder="Boîtes" aria-label="Quantité de boîtes">
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn--primary btn--sm" data-dpro-action="add-sample">✅ Enregistrer Remise Traçable</button>
            <button type="button" class="btn btn--secondary btn--sm" data-dpro-action="export-samples-csv">📥 Export CSV Traçabilité</button>
          </div>
        </div>
        <div style="overflow-x:auto;">
          <table class="pg-admin-table">
            <thead><tr><th>Code</th><th>Produit &amp; Lot</th><th>Destinataire</th><th>Qté</th><th>Date</th></tr></thead>
            <tbody>
              ${samples.length === 0 ? '<tr><td colspan="5" style="text-align:center;color:#94a3b8;">Aucune remise enregistrée</td></tr>' : samples.map((s) => `
                <tr>
                  <td><strong style="color:#fbbf24; font-family:monospace;">${esc(s.receipt_code)}</strong></td>
                  <td><strong>${esc(s.product)}</strong><div style="font-size:11px;color:#94a3b8;">${esc(s.lab)} · ${esc(s.batch_no)}</div></td>
                  <td>${esc(s.recipient_type)} : <strong>${esc(s.recipient_name)}</strong></td>
                  <td><strong style="color:#34d399;">${esc(s.qty)}</strong></td>
                  <td style="font-size:11px;color:#94a3b8;">${esc(new Date(s.date).toLocaleDateString('fr-FR'))}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  }

  window.PGDelegatePro = {
    openProModal,
    switchTab,
    togglePharmacyPick,
    computeOptimizedTour,
    openGoogleMapsTour,
    startVoiceDictation,
    addQuickTag,
    saveVisitReport,
    exportReportsCSV,
    exportReportsPDF,
    addSampleEntry,
    exportSamplesCSV,
    resetState
  };
})(window);
