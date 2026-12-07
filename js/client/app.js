/**
 * Pharma-Garde — Main Application Controller
 * Coordinates all modules: map, geolocation, search, payment
 */

const App = (() => {
  // ── State ──────────────────────────────────────────────
  let currentRadius = 5; // km
  let autoRadiusMode = true; // v27.0 : rayon dynamique auto-adaptatif partout au Cameroun
  const AUTO_RADIUS_STEPS = [2, 5, 10, 20, 50, 100];
  let mapActorFilter = 'all'; // 'all' | 'pharmacy' | 'lab' | 'hospital'
  let pharmaciesInRadius = [];
  let labsInRadius = [];
  let hospitalsInRadius = [];
  let loadedAllPharmacies = [];
  let loadedAllLabs = [];
  let loadedAllHospitals = [];
  let selectedMedicines = [];
  let selectedPaymentMethod = 'momo';
  let insuranceName = null;
  let modalStack = [];
  let handlingPopState = false;

  const MAX_MED_LENGTH = 80;
  const MAX_MED_COUNT = 30;
  const MAX_MARKERS = 100;
  const MAX_LAB_MARKERS = 80;
  const MAX_HOSP_MARKERS = 80;
  const SAVED_RESERVATIONS_KEY = 'pharma_my_reservations';

  // ── DOM References ─────────────────────────────────────
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  let reservationInterval = null;

  function escapeHtml(unsafe) {
    if (unsafe === null || unsafe === undefined) return '';
    return unsafe.toString()
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
  }

  function normalizeMedKey(str) {
    return String(str || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
  }

  function getPatientSessionId() {
    let sid = '';
    try { sid = localStorage.getItem('pharma_session_id') || sessionStorage.getItem('pharma_session_id') || ''; } catch (e) {}
    if (!sid || sid.length < 24) {
      const b = new Uint8Array(16);
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') window.crypto.getRandomValues(b);
      else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
      sid = 'PGS_' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      try { localStorage.setItem('pharma_session_id', sid); } catch (e) {}
      try { sessionStorage.setItem('pharma_session_id', sid); } catch (e) {}
    }
    return sid;
  }


  // ── Leaflet Map Management ─────────────────────────────
  let leafletMap = null;
  let userMarker = null;
  let radiusCircle = null;
  let mapMask = null;
  let lastCircleSig = '';
  let routeLayer = null;
  let pharmacyMarkers = [];
  let labMarkers = [];
  let hospitalMarkers = [];
  let focusedTempMarker = null;
  let lastDisplayedPharmacies = [];
  let filterGardeOnly = false;

  function initLeafletMap(containerId, pos, zoom) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.style.display = 'block';
    
    // Show header + bottom sheet + map controls + multi-actor filter bar
    const header = $('#app-header');
    const sheet = $('#bottom-sheet');
    const controls = $('#map-controls');
    const filtersBar = $('#map-actor-filters');
    if (header) header.classList.remove('hidden');
    if (sheet) sheet.classList.remove('hidden');
    if (controls) controls.classList.remove('hidden');
    if (filtersBar) filtersBar.classList.remove('hidden');
    
    if (leafletMap) { leafletMap.remove(); leafletMap = null; }
    leafletMap = L.map(containerId, {
      center: [pos.lat, pos.lng],
      zoom: zoom || 13,
      zoomControl: false,
      attributionControl: true
    });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors',
      maxZoom: 19
    }).addTo(leafletMap);
    if (window.PG && typeof PG.registerMap === 'function') PG.registerMap(leafletMap);

    // Délégation des actions des popups carte multi-acteurs (zéro onclick inline)
    if (!container._pgMapPopupBound) {
      container._pgMapPopupBound = true;
      container.addEventListener('click', (e) => {
        const routeBtn = e.target.closest('[data-map-route]');
        if (routeBtn) {
          e.preventDefault();
          e.stopPropagation();
          getRoute(Number(routeBtn.getAttribute('data-lat')), Number(routeBtn.getAttribute('data-lng')), routeBtn.getAttribute('data-name') || 'Destination');
          return;
        }
        const detailBtn = e.target.closest('[data-map-detail]');
        if (detailBtn) {
          e.preventDefault();
          e.stopPropagation();
          const ph = findPharmacy(detailBtn.getAttribute('data-pid'));
          if (ph) openDetail(ph);
          return;
        }
        const bookBtn = e.target.closest('[data-map-book]');
        if (bookBtn) {
          e.preventDefault();
          e.stopPropagation();
          const facId = bookBtn.getAttribute('data-fac-id');
          if (facId && window.PGPatientCare && typeof PGPatientCare.openFacilityBookModal === 'function') {
            PGPatientCare.openFacilityBookModal(facId);
          }
          return;
        }
        const callBtn = e.target.closest('[data-map-call]');
        if (callBtn) {
          e.preventDefault();
          e.stopPropagation();
          callPharmacy(callBtn.getAttribute('data-phone'));
          return;
        }
        const waBtn = e.target.closest('[data-map-wa]');
        if (waBtn) {
          e.preventDefault();
          e.stopPropagation();
          openWhatsApp(waBtn.getAttribute('data-phone'));
        }
      });
    }

    // Zoom controls
    const zoomIn = $('#btn-zoom-in');
    const zoomOut = $('#btn-zoom-out');
    const recenter = $('#btn-recenter');
    if (zoomIn) zoomIn.onclick = () => leafletMap.zoomIn();
    if (zoomOut) zoomOut.onclick = () => leafletMap.zoomOut();
    if (recenter) recenter.onclick = () => recenterOnUser();
  }

  function setUserMarker(lat, lng) {
    if (!leafletMap) return;
    if (userMarker) leafletMap.removeLayer(userMarker);
    const icon = L.divIcon({
      className: 'user-marker',
      html: '<div style="width:18px;height:18px;background:#3b82f6;border:3px solid white;border-radius:50%;box-shadow:0 0 15px rgba(59,130,246,0.8);position:relative;"><div style="position:absolute;top:-10px;left:-10px;width:32px;height:32px;border-radius:50%;background:rgba(59,130,246,0.3);animation:pulse 2s infinite;"></div></div>',
      iconSize: [18, 18], iconAnchor: [9, 9]
    });
    userMarker = L.marker([lat, lng], { icon: icon, zIndexOffset: 1000 }).addTo(leafletMap);
    // Ré-applique l'étiquette « 📍 <Quartier> » si elle est déjà connue
    if (lastLocationInfo && window.PGLocation) PGLocation.labelUserMarker(userMarker, lastLocationInfo, lastAccuracy);
  }

  // ── Localisation précise : nom exact du quartier partout au Cameroun ─────
  let lastLocationInfo = null;
  let lastAccuracy = null;
  let lastRevPos = null;

  async function refreshLocationLabels(pos, opts) {
    if (!window.PGLocation) return;
    const o = opts || {};
    // Évite les appels inutiles : nouveau géocodage seulement après 120 m de déplacement
    if (!o.force && lastRevPos && Geolocation.haversine(pos.lat, pos.lng, lastRevPos.lat, lastRevPos.lng) < 0.12) return;
    lastRevPos = { lat: pos.lat, lng: pos.lng };
    const info = await PGLocation.reverse(pos.lat, pos.lng);
    if (o.fallbackQuarter && !info.quarter) {
      info.quarter = o.fallbackQuarter;
      info.quarterLabel = o.fallbackQuarter;
      info.short = o.fallbackQuarter + (info.city && info.city.toLowerCase() !== o.fallbackQuarter.toLowerCase() ? ', ' + info.city : '');
    }
    lastLocationInfo = info;
    const cityEl = $('#city-name');
    if (cityEl) {
      // Priorité absolue au nom exact du quartier (ex : "Bonapriso", "Bastos", "Nkolbisson")
      const quarterDisplay = info.quarter || info.quarterLabel || info.short || info.city || 'Position détectée';
      cityEl.textContent = quarterDisplay;
      const badge = $('#city-badge');
      if (badge) {
        const sub = info.full || info.short || info.display || quarterDisplay;
        badge.title = `📍 ${sub} — Cliquer pour changer de position`;
      }
    }
    if (userMarker) PGLocation.labelUserMarker(userMarker, info, lastAccuracy);
    return info;
  }

  function fitRadius() {
    if (leafletMap && radiusCircle) {
      try { leafletMap.fitBounds(radiusCircle.getBounds(), { padding: [22, 22], maxZoom: 16 }); } catch (e) { /* carte non prête */ }
    }
  }

  function drawRadiusCircle(pos, radiusKm, force) {
    if (!leafletMap || !pos) return;
    const sig = `${Number(pos.lat).toFixed(5)}_${Number(pos.lng).toFixed(5)}_${radiusKm}`;
    if (!force && sig === lastCircleSig && radiusCircle && mapMask) return;
    lastCircleSig = sig;

    if (radiusCircle) leafletMap.removeLayer(radiusCircle);
    if (mapMask) leafletMap.removeLayer(mapMask);

    radiusCircle = L.circle([pos.lat, pos.lng], {
      radius: radiusKm * 1000,
      color: '#3b82f6', fillColor: '#bfdbfe', fillOpacity: 0.1, weight: 2, dashArray: ''
    }).addTo(leafletMap);

    const hole = [];
    const R = 6371;
    const lat1 = pos.lat * Math.PI / 180;
    const lon1 = pos.lng * Math.PI / 180;
    const d = radiusKm / R;
    for (let i = 0; i < 64; i++) {
      const brng = (i * 360 / 64) * Math.PI / 180;
      const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng));
      const lon2 = lon1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
      hole.push([lat2 * 180 / Math.PI, lon2 * 180 / Math.PI]);
    }

    const outerBounds = [
      [90, -360],
      [90, 360],
      [-90, 360],
      [-90, -360]
    ];

    mapMask = L.polygon([outerBounds, hole], {
      stroke: false,
      fillColor: '#0f172a',
      fillOpacity: 0.5
    }).addTo(leafletMap);
  }

  function updateMapActorCounts() {
    const phEl = $('#map-count-pharmacy');
    const labEl = $('#map-count-lab');
    const hospEl = $('#map-count-hospital');
    if (phEl) phEl.textContent = String(lastDisplayedPharmacies.length);
    if (labEl) labEl.textContent = String(labsInRadius.length);
    if (hospEl) hospEl.textContent = String(hospitalsInRadius.length);
  }

  function buildPharmacyPopupHtml(p) {
    const isGuard = !!p.isOnDuty;
    const badgeBg = isGuard ? '#fef3c7' : '#d1fae5';
    const badgeColor = isGuard ? '#92400e' : '#065f46';
    const badgeText = isGuard ? '🌙 Pharmacie de Garde 24h' : '✚ Pharmacie';
    const srcTag = p.isRegistered
      ? '<span style="display:inline-block;margin-left:4px;font-size:10px;font-weight:800;color:#047857;">✓ Partenaire</span>'
      : (p.source === 'directory'
        ? '<span style="display:inline-block;margin-left:4px;font-size:10px;color:#0369a1;font-weight:700;">🗺️ Annuaire Cameroun</span>'
        : '<span style="display:inline-block;margin-left:4px;font-size:10px;color:#64748b;">OpenStreetMap</span>');
    return `<div class="pg-map-popup">` +
      `<div class="pg-map-popup__type" style="background:${badgeBg};color:${badgeColor};">${badgeText}</div>${srcTag}` +
      `<div style="font-weight:800;font-size:13px;color:#0f172a;">${escapeHtml(p.name || 'Pharmacie')}</div>` +
      `<div style="font-size:11.5px;color:#475569;margin-top:2px;">📍 ${escapeHtml(p.address || 'Adresse non renseignée')}</div>` +
      `<div style="font-size:11.5px;font-weight:700;color:#0f172a;margin-top:2px;">📏 ${escapeHtml(p.distance != null ? p.distance : '?')} km${p.hours ? ' · 🕒 ' + escapeHtml(p.hours) : ''}</div>` +
      `<div class="pg-map-popup__actions">` +
      `<button type="button" class="pg-map-popup__btn pg-map-popup__btn--primary" data-map-detail="1" data-pid="${escapeHtml(p.id)}">📋 Fiche</button>` +
      `<button type="button" class="pg-map-popup__btn" data-map-route="1" data-lat="${escapeHtml(p.lat)}" data-lng="${escapeHtml(p.lng)}" data-name="${escapeHtml(p.name || 'Pharmacie')}">🧭 Y aller</button>` +
      `</div></div>`;
  }

  function buildFacilityPopupHtml(f) {
    const isLab = f.actorType === 'lab' || f.facility_type === 'laboratory' || f.facility_type === 'imaging';
    const badgeBg = isLab ? '#ede9fe' : '#fee2e2';
    const badgeColor = isLab ? '#5b21b6' : '#991b1b';
    const badgeText = isLab
      ? (f.facility_type === 'imaging' ? '🔬 Centre d\'Imagerie' : '🔬 Laboratoire d\'Analyses')
      : (f.facility_type === 'clinic' ? '🏥 Clinique / Centre de Santé' : '🏥 Hôpital');
    const srcTag = f.isRegistered
      ? '<span style="display:inline-block;margin-left:4px;font-size:10px;font-weight:800;color:#047857;">✓ Partenaire vérifié</span>'
      : (f.source === 'directory'
        ? '<span style="display:inline-block;margin-left:4px;font-size:10px;color:#0369a1;font-weight:700;">🗺️ Annuaire Cameroun</span>'
        : '<span style="display:inline-block;margin-left:4px;font-size:10px;color:#64748b;">OpenStreetMap</span>');
    const urgentBadge = f.emergency_24_7
      ? '<div style="font-size:10.5px;font-weight:800;color:#dc2626;margin-top:2px;">🚨 Urgences 24h/24</div>'
      : '';
    const cleanPh = String(f.phone || '').replace(/\D/g, '').replace(/^237/, '');
    return `<div class="pg-map-popup">` +
      `<div class="pg-map-popup__type" style="background:${badgeBg};color:${badgeColor};">${badgeText}</div>${srcTag}` +
      `<div style="font-weight:800;font-size:13px;color:#0f172a;">${escapeHtml(f.name || (isLab ? 'Laboratoire' : 'Hôpital'))}</div>` +
      `${urgentBadge}` +
      `<div style="font-size:11.5px;color:#475569;margin-top:2px;">📍 ${escapeHtml(f.address || f.city || 'Cameroun')}</div>` +
      `<div style="font-size:11.5px;font-weight:700;color:#0f172a;margin-top:2px;">📏 ${escapeHtml(f.distance != null ? f.distance : '?')} km${f.opening_hours ? ' · 🕒 ' + escapeHtml(f.opening_hours) : ''}</div>` +
      `<div class="pg-map-popup__actions">` +
      `<button type="button" class="pg-map-popup__btn" data-map-route="1" data-lat="${escapeHtml(f.lat)}" data-lng="${escapeHtml(f.lng)}" data-name="${escapeHtml(f.name || 'Établissement')}">🧭 Y aller</button>` +
      `${cleanPh ? `<button type="button" class="pg-map-popup__btn pg-map-popup__btn--primary" data-map-call="1" data-phone="${escapeHtml(cleanPh)}">📞 Appeler</button>` : ''}` +
      `${f.isRegistered && !f.is_demo ? `<button type="button" class="pg-map-popup__btn pg-map-popup__btn--violet" data-map-book="1" data-fac-id="${escapeHtml(f.id)}">📅 RDV</button>` : ''}` +
      `</div></div>`;
  }

  function addPharmacyMarkers(pharmacies, onClick) {
    if (!leafletMap) return;
    pharmacyMarkers.forEach(m => leafletMap.removeLayer(m));
    pharmacyMarkers = [];
    lastDisplayedPharmacies = Array.isArray(pharmacies) ? pharmacies.slice() : [];
    updateMapActorCounts();
    if (mapActorFilter !== 'all' && mapActorFilter !== 'pharmacy') return;

    // Icônes distinctes v27.0 : 🌙 ambre pulsant (Garde 24h), ✚ émeraude (Pharmacie ouverte), ✚ gris (fermée) — jamais 🏥 (réservé aux hôpitaux)
    lastDisplayedPharmacies.slice(0, MAX_MARKERS).forEach(p => {
      let pinCls = 'pg-actor-pin pg-actor-pin--pharmacy';
      let symbol = '✚';
      let size = 26;
      if (p.isOnDuty) {
        pinCls = 'pg-actor-pin pg-actor-pin--guard';
        symbol = '🌙';
        size = 28;
      } else if (p.isOpen === false) {
        pinCls = 'pg-actor-pin pg-actor-pin--pharmacy-closed';
        symbol = '✚';
        size = 24;
      }
      if (p.isRegistered) pinCls += ' pg-actor-pin--verified';

      const icon = L.divIcon({
        className: 'pharm-marker',
        html: `<div class="${pinCls}" aria-label="${escapeHtml(p.name || 'Pharmacie')}">${symbol}</div>`,
        iconSize: [size, size],
        iconAnchor: [Math.round(size / 2), Math.round(size / 2)]
      });
      const marker = L.marker([p.lat, p.lng], {
        icon,
        zIndexOffset: p.isOnDuty ? 650 : (p.isRegistered ? 420 : 250)
      }).addTo(leafletMap);
      marker._pgMeta = { id: p.id, lat: Number(p.lat), lng: Number(p.lng), name: p.name || '', actorType: 'pharmacy' };
      marker.bindPopup(buildPharmacyPopupHtml(p));
      if (onClick) marker.on('dblclick', () => onClick(p));
      pharmacyMarkers.push(marker);
    });
  }

  function addFacilityMarkersOnMap() {
    if (!leafletMap) return;
    labMarkers.forEach(m => leafletMap.removeLayer(m));
    labMarkers = [];
    hospitalMarkers.forEach(m => leafletMap.removeLayer(m));
    hospitalMarkers = [];
    updateMapActorCounts();

    // Laboratoires & Imagerie : carré arrondi violet (#8b5cf6) avec icône 🔬
    if (mapActorFilter === 'all' || mapActorFilter === 'lab') {
      labsInRadius.slice(0, MAX_LAB_MARKERS).forEach(f => {
        const pinCls = 'pg-actor-pin pg-actor-pin--lab' + (f.isRegistered ? ' pg-actor-pin--verified' : '');
        const icon = L.divIcon({
          className: 'lab-marker',
          html: `<div class="${pinCls}" aria-label="${escapeHtml(f.name || 'Laboratoire')}">🔬</div>`,
          iconSize: [27, 27],
          iconAnchor: [13, 13]
        });
        const marker = L.marker([f.lat, f.lng], {
          icon,
          zIndexOffset: f.isRegistered ? 520 : 320
        }).addTo(leafletMap);
        marker._pgMeta = { id: f.id, lat: Number(f.lat), lng: Number(f.lng), name: f.name || '', actorType: 'lab' };
        marker.bindPopup(buildFacilityPopupHtml(f));
        labMarkers.push(marker);
      });
    }

    // Hôpitaux & Cliniques : carré arrondi rouge (#ef4444) avec icône 🏥 (+ halo urgence 24/7)
    if (mapActorFilter === 'all' || mapActorFilter === 'hospital') {
      hospitalsInRadius.slice(0, MAX_HOSP_MARKERS).forEach(f => {
        const pinCls = 'pg-actor-pin pg-actor-pin--hospital' +
          (f.emergency_24_7 ? ' pg-actor-pin--urgent' : '') +
          (f.isRegistered ? ' pg-actor-pin--verified' : '');
        const icon = L.divIcon({
          className: 'hospital-marker',
          html: `<div class="${pinCls}" aria-label="${escapeHtml(f.name || 'Hôpital')}">🏥</div>`,
          iconSize: [28, 28],
          iconAnchor: [14, 14]
        });
        const marker = L.marker([f.lat, f.lng], {
          icon,
          zIndexOffset: f.emergency_24_7 ? 600 : (f.isRegistered ? 510 : 310)
        }).addTo(leafletMap);
        marker._pgMeta = { id: f.id, lat: Number(f.lat), lng: Number(f.lng), name: f.name || '', actorType: 'hospital' };
        marker.bindPopup(buildFacilityPopupHtml(f));
        hospitalMarkers.push(marker);
      });
    }
  }

  function clearFocusedTempMarker() {
    if (focusedTempMarker && leafletMap) {
      try { leafletMap.removeLayer(focusedTempMarker); } catch (e) {}
    }
    focusedTempMarker = null;
  }

  function setMapActorFilter(filter, opts) {
    const o = opts || {};
    const allowed = ['all', 'pharmacy', 'lab', 'hospital'];
    mapActorFilter = allowed.includes(filter) ? filter : 'all';
    clearFocusedTempMarker();

    $$('#map-actor-filters .map-actor-chip').forEach((chip) => {
      const isAct = chip.getAttribute('data-map-filter') === mapActorFilter;
      chip.classList.toggle('active', isAct);
      chip.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });
    addPharmacyMarkers(lastDisplayedPharmacies, (p) => openDetail(p));
    addFacilityMarkersOnMap();

    // Synchronisation bidirectionnelle v32.0 : les boutons carte (Pharmacies / Labos / Hôpitaux)
    // basculent aussi la liste latérale pour afficher les mêmes structures
    if (!o.fromHubTab && window.PGPatientCare && typeof PGPatientCare.switchMode === 'function') {
      const targetHub = mapActorFilter === 'lab'
        ? 'labs'
        : (mapActorFilter === 'hospital' ? 'hospitals' : (mapActorFilter === 'pharmacy' ? 'pharmacies' : null));
      if (targetHub && PGPatientCare.getMode && PGPatientCare.getMode() !== targetHub) {
        PGPatientCare.switchMode(targetHub, { fromMapFilter: true });
      }
    }

    if (leafletMap && radiusCircle && !o.skipFit) {
      fitRadius();
    }

    if (!o.silent && !o.fromHubTab) {
      if (mapActorFilter === 'pharmacy') {
        showToast(lastDisplayedPharmacies.length > 0
          ? `✚ ${lastDisplayedPharmacies.length} pharmacie(s) localisée(s) dans ${currentRadius} km`
          : `✚ Aucune pharmacie dans ${currentRadius} km — essayez d'élargir le rayon.`, 'info');
      } else if (mapActorFilter === 'lab') {
        showToast(labsInRadius.length > 0
          ? `🔬 ${labsInRadius.length} laboratoire(s) localisé(s) dans ${currentRadius} km`
          : `🔬 Aucun laboratoire dans ${currentRadius} km — élargissez le rayon ou cliquez « 📍 Localiser ».`, 'info');
      } else if (mapActorFilter === 'hospital') {
        showToast(hospitalsInRadius.length > 0
          ? `🏥 ${hospitalsInRadius.length} hôpital(aux) & clinique(s) localisé(s) dans ${currentRadius} km`
          : `🏥 Aucun hôpital dans ${currentRadius} km — élargissez le rayon ou cliquez « 📍 Localiser ».`, 'info');
      } else {
        showToast(`🗺️ Carte complète : ${lastDisplayedPharmacies.length} pharm. · ${labsInRadius.length} labo(s) · ${hospitalsInRadius.length} hôp.`, 'info');
      }
    }
  }

  function focusActorOnMap(lat, lng, name, actorType) {
    const la = Number(lat), lo = Number(lng);
    if (!leafletMap || !isFinite(la) || !isFinite(lo)) return false;
    const type = (actorType === 'lab' || actorType === 'hospital' || actorType === 'pharmacy') ? actorType : 'pharmacy';

    // S'assurer que la couche correspondante est affichée sur la carte
    if (mapActorFilter !== 'all' && mapActorFilter !== type) {
      setMapActorFilter(type, { fromHubTab: true, silent: true, skipFit: true });
    }

    const pool = type === 'lab' ? labMarkers : (type === 'hospital' ? hospitalMarkers : pharmacyMarkers);
    const normName = String(name || '').trim().toLowerCase();
    const match = pool.find((m) => m && m._pgMeta && (
      (Math.abs(m._pgMeta.lat - la) < 0.0006 && Math.abs(m._pgMeta.lng - lo) < 0.0006) ||
      (normName && String(m._pgMeta.name || '').trim().toLowerCase() === normName)
    ));

    // Replier le bottom-sheet sur mobile pour voir immédiatement le marqueur
    if (window.innerWidth < 768) {
      const sheet = $('#bottom-sheet');
      if (sheet) { sheet.classList.remove('expanded'); sheet.classList.add('collapsed'); }
    }

    leafletMap.setView([la, lo], Math.max(leafletMap.getZoom() || 14, 15), { animate: true });

    if (match) {
      clearFocusedTempMarker();
      try { match.openPopup(); } catch (e) {}
      return true;
    }

    // Si hors rayon actuel, poser un marqueur focalisé temporaire avec popup
    clearFocusedTempMarker();
    const pinCls = type === 'lab'
      ? 'pg-actor-pin pg-actor-pin--lab'
      : (type === 'hospital' ? 'pg-actor-pin pg-actor-pin--hospital' : 'pg-actor-pin pg-actor-pin--pharmacy');
    const symbol = type === 'lab' ? '🔬' : (type === 'hospital' ? '🏥' : '✚');
    const icon = L.divIcon({
      className: 'focused-actor-marker',
      html: `<div class="${pinCls}" aria-label="${escapeHtml(name || 'Établissement')}">${symbol}</div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });
    focusedTempMarker = L.marker([la, lo], { icon, zIndexOffset: 900 }).addTo(leafletMap);
    const titleLabel = type === 'lab' ? '🔬 Laboratoire d\'Analyses' : (type === 'hospital' ? '🏥 Hôpital / Clinique' : '✚ Pharmacie');
    const popupHtml = `<div class="pg-map-popup">` +
      `<div class="pg-map-popup__type" style="background:#e0f2fe;color:#0369a1;">${titleLabel}</div>` +
      `<div style="font-weight:800;font-size:13px;color:#0f172a;">${escapeHtml(name || 'Établissement')}</div>` +
      `<div class="pg-map-popup__actions">` +
      `<button type="button" class="pg-map-popup__btn pg-map-popup__btn--primary" data-map-route="1" data-lat="${escapeHtml(la)}" data-lng="${escapeHtml(lo)}" data-name="${escapeHtml(name || 'Établissement')}">🧭 Y aller</button>` +
      `</div></div>`;
    focusedTempMarker.bindPopup(popupHtml).openPopup();
    return true;
  }

  function setRadiusManual(km) {
    const val = parseInt(km, 10);
    if (!isFinite(val) || val <= 0) return;
    autoRadiusMode = false;
    currentRadius = val;
    $$('.radius-pill').forEach((p) => p.classList.toggle('active', String(p.dataset.radius) === String(val)));
    updateAutoPillUI();
    const pos = Geolocation.getPosition();
    if (pos && leafletMap) {
      drawRadiusCircle(pos, currentRadius, true);
      fitRadius();
      if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
    }
    updatePharmacies();
  }

  function recenterOnUser() {
    const pos = Geolocation.getPosition();
    if (pos && leafletMap) {
      if (radiusCircle) fitRadius(); else leafletMap.setView([pos.lat, pos.lng], 14);
    }
  }

  function getRouteToPharmacy(pharmacyId) {
    var p = findPharmacy(pharmacyId);
    if (p) {
      getRoute(p.lat, p.lng, p.name);
    } else {
      const respMatch = (typeof realResponses !== 'undefined') ? realResponses.find(r => String(r.pharmacy_id) === String(pharmacyId)) : null;
      const match = (typeof pharmaciesInRadius !== 'undefined') ? pharmaciesInRadius.find(x => String(x.id) === String(pharmacyId)) : null;
      if (match && match.lat && match.lng) {
        getRoute(match.lat, match.lng, match.name || (respMatch && respMatch.pharmacy_name));
      } else {
        showToast('Position introuvable pour le calcul de l\'itinéraire.', 'error');
      }
    }
  }

  // ── Automatic 24h Pass Restoration (Startup + Return from USSD / NotchPay tab) ──
  let _lastSessionCheckAt = 0;
  async function restoreClientSessionAndRefresh(silent, onlyIfPending) {
    if (typeof Payment === 'undefined' || typeof Payment.restoreSessionIfAvailable !== 'function') return false;
    if (onlyIfPending && (!Payment.getPendingTx || !Payment.getPendingTx())) {
      return Payment.hasActiveSession();
    }
    const now = Date.now();
    if (now - _lastSessionCheckAt < 10000) return Payment.hasActiveSession();
    _lastSessionCheckAt = now;

    const wasActive = Payment.hasActiveSession();
    try {
      const active = await Payment.restoreSessionIfAvailable();
      updateSessionUI();
      if (active && !wasActive) {
        const info = Payment.getSessionInfo();
        const redirectBox = $('#payment-redirect-box');
        if (redirectBox) redirectBox.remove();
        if (!silent) {
          showToast(`✅ Pass 24h confirmé et actif (${info.formatted} restantes) !`, 'success');
        }
        // Si l'utilisateur était encore sur l'étape 2 de paiement avec des médicaments prêts, lancer la recherche automatiquement
        const step2 = $('#search-step-2');
        const searchModal = $('#search-modal');
        if (searchModal && searchModal.classList.contains('active') && step2 && !step2.classList.contains('hidden') && selectedMedicines.length > 0) {
          handleSearchRequest();
        }
      }
      return active;
    } catch (e) {
      return Payment.hasActiveSession();
    }
  }

  // ── Initialize (0ms instant boot) ─────────────────────
  function init() {
    // Nettoyer d'éventuelles coordonnées GPS précises stockées anciennement en localStorage (confidentialité v21.0)
    try { localStorage.removeItem('pg_last_fix'); } catch (e) {}

    requestAnimationFrame(() => {
      const splash = $('#splash-screen');
      if (splash) splash.classList.add('hidden');
      const welcomeScreen = $('#welcome-screen');
      if (welcomeScreen) {
        welcomeScreen.classList.remove('hidden');
      } else {
        showLocationModal();
      }
    });

    bindEvents();
    updateSessionUI();
    renderSavedReservationsBanner();
    restoreClientSessionAndRefresh(true, false);
    setInterval(() => {
      updateSessionUI();
      renderSavedReservationsBanner();
    }, 30000); // Synchronisation automatique du compte à rebours 24h & réservations

    // Cycle de vie onglet : économie batterie GPS en arrière-plan + vérification paiement UNIQUEMENT si TX en attente
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (watchStarted) {
          Geolocation.stopWatching();
          watchStarted = false;
        }
      } else if (document.visibilityState === 'visible') {
        if (watchEnabled && !watchStarted) {
          watchStarted = true;
          Geolocation.watchPosition((newPos) => applyFix(newPos));
        }
        // Ne déclencher verify_session au retour sur l'onglet QUE s'il existe un paiement en attente
        restoreClientSessionAndRefresh(false, true);
      }
    });

    // Gestion native du bouton Retour Android / navigateur pour fermer les modales au lieu de quitter la PWA
    window.addEventListener('popstate', handlePopState);

    document.addEventListener('languageChanged', () => {
      updatePharmacies();
      updateSessionUI();
    });
    
    // Load active requests for patient
    loadActiveRequests();

    // v29.0 : Veille Messagerie Unifiée (réservations anonymisées & retours pro)
    if (window.PGMessaging && typeof window.PGMessaging.startInboxWatch === 'function') {
      window.PGMessaging.startInboxWatch({ myRole: 'patient', sessionId: getPatientSessionId() });
    }
  }

  // ── Chargement différé à la demande : html2pdf (905 Ko, SRI SHA-384) & Portail Admin ──
  let html2pdfPromise = null;
  function loadHtml2Pdf() {
    if (typeof window.html2pdf === 'function') return Promise.resolve();
    if (!html2pdfPromise) {
      html2pdfPromise = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/html2pdf.js@0.10.1/dist/html2pdf.bundle.min.js';
        s.integrity = 'sha384-Yv5O+t3uE3hunW8uyrbpPW3iw6/5/Y7HitWJBLgqfMoA36NogMmy+8wWZMpn3HWc';
        s.crossOrigin = 'anonymous';
        s.onload = () => resolve();
        s.onerror = () => { html2pdfPromise = null; resolve(); };
        document.head.appendChild(s);
      });
    }
    return html2pdfPromise;
  }
  window.PGLoadHtml2Pdf = loadHtml2Pdf;

  let adminPortalPromise = null;
  function loadAdminPortal() {
    if (window.PGAdmin) return Promise.resolve(window.PGAdmin);
    if (!adminPortalPromise) {
      adminPortalPromise = new Promise((resolve) => {
        if (!document.querySelector('link[href*="admin-portal.css"]')) {
          const l = document.createElement('link');
          l.rel = 'stylesheet';
          l.href = 'css/admin-portal.css?v=32.0';
          document.head.appendChild(l);
        }
        const s = document.createElement('script');
        s.src = 'js/shared/admin-portal.js?v=32.0';
        s.onload = () => resolve(window.PGAdmin || null);
        s.onerror = () => { adminPortalPromise = null; resolve(null); };
        document.head.appendChild(s);
      });
    }
    return adminPortalPromise;
  }

  // ── Event Bindings ─────────────────────────────────────
  function bindEvents() {
    // Portail Admin : chargé UNIQUEMENT à la demande (session admin active, ?admin=1 ou Ctrl+Shift+A)
    try {
      const hasAdminSess = !!(sessionStorage.getItem('pharmagarde_super_admin_session') || sessionStorage.getItem('pharmagarde_admin_session_v13'));
      const wantsAdmin = typeof location !== 'undefined' && /[?&]admin=1\b/.test(location.search || '');
      if (hasAdminSess || wantsAdmin) loadAdminPortal();
    } catch (e) {}
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.shiftKey && String(e.key || '').toLowerCase() === 'a') {
        if (!window.PGAdmin) {
          e.preventDefault();
          loadAdminPortal().then((adm) => {
            if (!adm) return;
            if (adm.isAdmin && adm.isAdmin() && adm.openConsoleModal) adm.openConsoleModal();
            else if (typeof adm.openUnlockModal === 'function') adm.openUnlockModal(adm.openConsoleModal);
          });
        }
      }
    });

    // Liens d'accès aux autres espaces (nettoie proprement l'ancienne session avant navigation)
    $$('[data-clear-session]').forEach((link) => {
      link.addEventListener('click', () => {
        const key = link.getAttribute('data-clear-session');
        if (!key) return;
        try { sessionStorage.removeItem(key); localStorage.removeItem(key); } catch (e) {}
      });
    });

    // Actions rapides écran d'accueil (zéro onclick inline)
    const btnShare = $('#btn-open-share-modal');
    const btnQr = $('#btn-open-qr-modal');
    const btnInstall = $('#btn-welcome-install');
    if (btnShare) btnShare.addEventListener('click', () => { if (window.PharmaShare) PharmaShare.openModal('share'); });
    if (btnQr) btnQr.addEventListener('click', () => { if (window.PharmaShare) PharmaShare.openModal('qr'); });
    if (btnInstall) btnInstall.addEventListener('click', () => { if (window.PharmaShare) PharmaShare.promptInstall(); });

    // Bouton Accueil dans l'en-tête (recentrage propre sans recharger la page entière)
    const btnHomeHeader = $('#btn-home-header');
    if (btnHomeHeader) btnHomeHeader.addEventListener('click', goHome);

    // Politique de confidentialité & CGU
    document.addEventListener('click', (e) => {
      if (e.target.closest('[data-open-legal]')) openLegalModal();
    });
    const legalClose = $('#close-legal-modal');
    const legalBackdrop = $('#legal-backdrop');
    if (legalClose) legalClose.addEventListener('click', () => closeLegalModal());
    if (legalBackdrop) legalBackdrop.addEventListener('click', () => closeLegalModal());

    // Welcome screen Client choice
    const btnClient = $('#btn-espace-client');
    if (btnClient) {
      btnClient.addEventListener('click', () => {
        $('#welcome-screen').classList.add('hidden');
        showLocationModal();
        const pharmBtn = document.querySelector('.pharmacist-btn');
        if (pharmBtn) pharmBtn.style.display = 'none';
        restoreClientSessionAndRefresh(true, true);
      });
    }

    // GPS Permission & Sélecteur Manuel tout Cameroun (58 départements + recherche quartier)
    const btnGps = $('#btn-gps');
    if (btnGps) {
      btnGps.addEventListener('click', handleGPSRequest);
    }

    const btnCloseLocModal = $('#btn-close-location-modal');
    if (btnCloseLocModal) {
      btnCloseLocModal.addEventListener('click', hideLocationModal);
    }

    // Cliquer sur le badge du quartier permet de changer de position / relancer le GPS
    const cityBadge = $('#city-badge');
    if (cityBadge) {
      cityBadge.addEventListener('click', showLocationModal);
      cityBadge.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          showLocationModal();
        }
      });
    }

    // Peupler le sélecteur des 58 départements du Cameroun (groupés par 10 régions)
    populateCameroonHubSelect();
    const btnManualHubGo = $('#btn-manual-hub-go');
    const manualHubSel = $('#manual-hub-select');
    const goSelectedHub = () => {
      if (!manualHubSel || !manualHubSel.value) return;
      const parts = manualHubSel.value.split(',');
      const lat = parseFloat(parts[0]);
      const lng = parseFloat(parts[1]);
      const opt = manualHubSel.options[manualHubSel.selectedIndex];
      const label = opt ? (opt.getAttribute('data-label') || opt.textContent || '').trim() : '';
      if (isFinite(lat) && isFinite(lng)) applyManualLocation(lat, lng, label);
    };
    if (btnManualHubGo) btnManualHubGo.addEventListener('click', goSelectedHub);
    if (manualHubSel) manualHubSel.addEventListener('change', () => { if (manualHubSel.value) goSelectedHub(); });

    // Recherche textuelle d'un quartier ou village au Cameroun
    const manualPlaceInput = $('#manual-place-input');
    const btnManualPlaceSearch = $('#btn-manual-place-search');
    const manualPlaceResults = $('#manual-place-results');
    if (btnManualPlaceSearch) btnManualPlaceSearch.addEventListener('click', runManualPlaceSearch);
    if (manualPlaceInput) {
      manualPlaceInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          runManualPlaceSearch();
        }
      });
    }
    if (manualPlaceResults) {
      manualPlaceResults.addEventListener('click', (e) => {
        const item = e.target.closest('[data-place-lat]');
        if (!item) return;
        const lat = parseFloat(item.getAttribute('data-place-lat'));
        const lng = parseFloat(item.getAttribute('data-place-lng'));
        const label = item.getAttribute('data-place-label') || '';
        if (isFinite(lat) && isFinite(lng)) applyManualLocation(lat, lng, label);
      });
    }

    // Barre filtres multi-acteurs sur la carte (Tous / Pharmacies / Labos / Hôpitaux)
    const actorFiltersBar = $('#map-actor-filters');
    if (actorFiltersBar) {
      actorFiltersBar.addEventListener('click', (e) => {
        const chip = e.target.closest('.map-actor-chip[data-map-filter]');
        if (chip) setMapActorFilter(chip.getAttribute('data-map-filter'));
      });
    }

    // Radius pills (Auto dynamique + rayons manuels 2..50 km)
    $$('.radius-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        $$('.radius-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        const raw = pill.dataset.radius;
        if (raw === 'auto') {
          autoRadiusMode = true;
          currentRadius = 5;
          updateAutoPillUI();
        } else {
          autoRadiusMode = false;
          currentRadius = parseInt(raw, 10) || 5;
          updateAutoPillUI();
        }
        const pos = Geolocation.getPosition();
        if (pos && leafletMap) {
          drawRadiusCircle(pos, currentRadius, true);
          fitRadius();
          if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
        }
        updatePharmacies();
      });
    });

    // Search button
    const searchBtn = $('#search-btn');
    if (searchBtn) searchBtn.addEventListener('click', openSearchModal);

    // Camera/Ordonnance button
    const cameraBtn = document.getElementById('btn-ordonnance');
    if (cameraBtn) cameraBtn.addEventListener('click', openOCRModal);

    // Search modal
    const searchClose = document.getElementById('close-search-modal');
    const searchBackdrop = $('#search-modal');
    if (searchClose) searchClose.addEventListener('click', closeSearchModal);
    if (searchBackdrop) {
      searchBackdrop.addEventListener('click', (e) => {
        if (e.target === searchBackdrop) closeSearchModal();
      });
    }

    // Medicine input
    const medicineInput = $('#medicine-input');
    if (medicineInput) {
      medicineInput.addEventListener('input', handleMedicineInput);
      medicineInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addMedicine(medicineInput.value.trim());
        }
      });
    }

    // Add medicine button
    const btnAdd = document.getElementById('add-medicine-btn');
    if (btnAdd) {
      btnAdd.addEventListener('click', () => {
        addMedicine($('#medicine-input').value.trim());
      });
    }

    // Proceed to payment
    const btnProceed = document.getElementById('proceed-search-btn');
    const insuranceSelect = $('#insurance-select');
    const customInsuranceInput = $('#custom-insurance-input');

    if (insuranceSelect && customInsuranceInput) {
      insuranceSelect.addEventListener('change', (e) => {
        if (e.target.value === 'Autres') {
          customInsuranceInput.classList.remove('hidden');
        } else {
          customInsuranceInput.classList.add('hidden');
          customInsuranceInput.value = '';
        }
      });
    }

    if (btnProceed) {
      btnProceed.addEventListener('click', () => {
        const medInput = $('#medicine-input');
        if (selectedMedicines.length === 0 && medInput && medInput.value.trim()) {
          addMedicine(medInput.value.trim());
        }
        if (selectedMedicines.length === 0) {
          showToast('⚠️ Ajoutez au moins un médicament', 'error');
          return;
        }
        if (insuranceSelect) {
          if (insuranceSelect.value === 'Autres') {
            insuranceName = customInsuranceInput.value.trim() || 'Autres';
          } else {
            insuranceName = insuranceSelect.value || null;
          }
        }
        proceedToPayment();
      });
    }

    // Bind static fixed Confirm Reservations button
    const btnConfirmAllRes = $('#btn-confirm-all-reservations');
    if (btnConfirmAllRes) {
      btnConfirmAllRes.addEventListener('click', () => confirmAllReservations());
    }


    // Payment methods
    // Payment method tabs in search modal
    document.querySelectorAll('#search-step-2 .tab-bar__item').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('#search-step-2 .tab-bar__item').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');
        selectedPaymentMethod = tab.dataset.method || 'momo';
      });
    });

    // Confirm payment
    const btnConfirmPayment = $('#btn-confirm-payment');
    if (btnConfirmPayment) btnConfirmPayment.addEventListener('click', handlePayment);

    // Back to search from payment
    const btnBackSearch = $('#btn-back-search');
    if (btnBackSearch) btnBackSearch.addEventListener('click', () => showSearchStep(1));

    // New search button on live response banner
    const btnNewSearch = $('#btn-new-search');
    if (btnNewSearch) {
      btnNewSearch.addEventListener('click', () => {
        openNewSearchWithoutCancel();
      });
    }

    // Cancel / Quitter search (annulation réelle côté serveur via RPC patient_cancel_requests)
    const btnCancelSearch = $('#btn-cancel-search');
    if (btnCancelSearch) {
      btnCancelSearch.addEventListener('click', async () => {
        const idsToCancel = [...activeRequestIds];
        activeRequestIds = [];
        try { localStorage.removeItem('pharma_active_requests'); } catch (e) {}
        if (responsePollTimer) { clearInterval(responsePollTimer); responsePollTimer = null; }
        responseChannels.forEach(ch => { try { supabase.removeChannel(ch); } catch (e) {} });
        responseChannels = [];
        realtimeSubscribed = false;
        realResponses = [];
        reservedMedicines = {};

        const banner = $('#responses-banner');
        if (banner) banner.style.display = 'none';
        const confirmBarFixed = $('#confirm-reservations-bar');
        if (confirmBarFixed) confirmBarFixed.style.display = 'none';
        const actions = $('#main-actions');
        if (actions) actions.style.display = '';
        const list = $('#pharmacy-list');
        if (list) list.innerHTML = '';

        updatePharmacies();

        if (idsToCancel.length > 0 && window.supabase && typeof supabase.rpc === 'function') {
          try {
            await supabase.rpc('patient_cancel_requests', {
              p_session_id: getPatientSessionId(),
              p_request_ids: idsToCancel
            });
            showToast('🛑 Recherche annulée auprès des pharmacies.', 'info');
          } catch (err) {
            console.warn('[App] Cancel request warning:', err);
          }
        }
      });
    }

    // Detail modal
    const detailBackdrop = $('#detail-backdrop');
    const detailClose = $('#close-detail-modal');
    if (detailBackdrop) detailBackdrop.addEventListener('click', closeDetail);
    if (detailClose) detailClose.addEventListener('click', closeDetail);

    // Autocomplete & medicine tags delegated listeners (zéro onclick inline)
    const autocompleteList = $('#autocomplete-list');
    if (autocompleteList) {
      autocompleteList.addEventListener('click', (e) => {
        const item = e.target.closest('[data-med]');
        if (item) addMedicine(item.getAttribute('data-med'));
      });
    }
    const medTagsEl = $('#medicine-tags');
    if (medTagsEl) {
      medTagsEl.addEventListener('click', (e) => {
        const rm = e.target.closest('[data-remove-idx]');
        if (rm) removeMedicine(parseInt(rm.getAttribute('data-remove-idx'), 10));
      });
    }
    const ocrReviewBox = $('#ocr-review-box');
    if (ocrReviewBox) {
      ocrReviewBox.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ocr-action]');
        if (!btn) return;
        const act = btn.getAttribute('data-ocr-action');
        if (act === 'confirm') {
          const checked = Array.from(ocrReviewBox.querySelectorAll('input[type="checkbox"]:checked'))
            .map(cb => cb.value)
            .filter(Boolean);
          checked.forEach(m => addMedicine(m));
          ocrReviewBox.innerHTML = '';
          ocrReviewBox.classList.add('hidden');
          if (checked.length > 0) {
            showToast(`✅ ${checked.length} médicament(s) ajouté(s) depuis l'ordonnance`, 'success');
          }
        } else if (act === 'dismiss') {
          ocrReviewBox.innerHTML = '';
          ocrReviewBox.classList.add('hidden');
        }
      });
    }
    const connWarnBox = $('#connected-warning-box');
    if (connWarnBox) {
      connWarnBox.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-conn-action]');
        if (!btn) return;
        const act = btn.getAttribute('data-conn-action');
        connWarnBox.classList.add('hidden');
        connWarnBox.innerHTML = '';
        if (act === 'widen') {
          autoRadiusMode = false;
          currentRadius = 20;
          $$('.radius-pill').forEach(p => p.classList.toggle('active', parseInt(p.dataset.radius, 10) === 20));
          updateAutoPillUI();
          const pos = Geolocation.getPosition();
          if (pos && leafletMap) {
            drawRadiusCircle(pos, currentRadius, true);
            fitRadius();
            if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
          }
          updatePharmacies();
          proceedToPayment(false);
        } else if (act === 'directory') {
          closeSearchModal();
          showToast('🗺️ Annuaire gratuit affiché — appelez ou lancez un itinéraire sans payer 100 FCFA.', 'info');
        } else if (act === 'force') {
          proceedToPayment(true);
        }
      });
    }
    const pingErrActions = $('#ping-error-actions');
    if (pingErrActions) {
      pingErrActions.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ping-action]');
        if (!btn) return;
        const act = btn.getAttribute('data-ping-action');
        if (act === 'retry') handleSearchRequest();
        else if (act === 'pay') {
          showSearchStep(2);
        } else if (act === 'edit') {
          showSearchStep(1);
        }
      });
    }
    const myResBanner = $('#my-reservations-banner');
    if (myResBanner) {
      myResBanner.addEventListener('click', (e) => {
        if (e.target.closest('[data-open-reservations]')) openSavedReservations();
      });
    }

    // Recenter button
    const btnRecenter = $('#btn-recenter');
    if (btnRecenter) btnRecenter.addEventListener('click', () => {
      recenterOnUser();
    });

    // Fullscreen button
    const btnFullscreen = $('#btn-fullscreen');
    if (btnFullscreen) {
      btnFullscreen.addEventListener('click', () => {
        if (!document.fullscreenElement) {
          document.documentElement.requestFullscreen().catch(err => {
            console.error(`Erreur plein écran: ${err.message} (${err.name})`);
          });
        } else {
          document.exitFullscreen();
        }
      });
    }

    // Garde button
    const btnGarde = document.getElementById('btn-garde');
    if (btnGarde) btnGarde.addEventListener('click', () => {
      filterGardeOnly = !filterGardeOnly;
      btnGarde.classList.toggle('is-on', filterGardeOnly);
      btnGarde.setAttribute('aria-pressed', filterGardeOnly ? 'true' : 'false');
      updatePharmacies();
    });

    // Bottom sheet drag
    setupBottomSheet();

    // OCR modal
    setupOCRModal();
  }

  // ── Location Modal & Sélecteur tout Cameroun (58 Départements / Quartiers) ─────
  function populateCameroonHubSelect() {
    const sel = $('#manual-hub-select');
    if (!sel || sel._pgPopulated) return;
    const hubs = (window.PGProGeo && Array.isArray(PGProGeo.CAMEROON_DEPARTMENT_HUBS))
      ? PGProGeo.CAMEROON_DEPARTMENT_HUBS
      : [];
    if (!hubs.length) return;
    sel._pgPopulated = true;
    const byRegion = new Map();
    hubs.forEach((h) => {
      const reg = h.region || 'Cameroun';
      if (!byRegion.has(reg)) byRegion.set(reg, []);
      byRegion.get(reg).push(h);
    });
    const frag = document.createDocumentFragment();
    byRegion.forEach((items, regionName) => {
      const grp = document.createElement('optgroup');
      grp.label = `🇨🇲 ${regionName}`;
      items.forEach((h) => {
        const opt = document.createElement('option');
        opt.value = `${h.lat},${h.lng}`;
        opt.setAttribute('data-label', h.city);
        opt.textContent = `${h.city} (${h.department})`;
        grp.appendChild(opt);
      });
      frag.appendChild(grp);
    });
    sel.appendChild(frag);
  }

  function searchOfflineCameroonPlaces(query) {
    const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const q = norm(query);
    if (!q || q.length < 2) return [];
    const hits = [];
    const seen = new Set();
    if (typeof CITIES_AND_QUARTERS !== 'undefined' && CITIES_AND_QUARTERS) {
      Object.entries(CITIES_AND_QUARTERS).forEach(([cityName, cityData]) => {
        if (!cityData || !cityData.center) return;
        if (norm(cityName).includes(q)) {
          const k = 'c_' + norm(cityName);
          if (!seen.has(k)) {
            seen.add(k);
            hits.push({ label: cityName, sub: 'Ville · Cameroun', lat: cityData.center.lat, lng: cityData.center.lng });
          }
        }
        if (Array.isArray(cityData.quarters)) {
          cityData.quarters.forEach((qr) => {
            if (qr && qr.name && norm(qr.name).includes(q)) {
              const k = 'q_' + norm(qr.name) + '_' + norm(cityName);
              if (!seen.has(k)) {
                seen.add(k);
                hits.push({ label: qr.name, sub: `Quartier · ${cityName}`, lat: qr.lat, lng: qr.lng });
              }
            }
          });
        }
      });
    }
    const hubs = (window.PGProGeo && Array.isArray(PGProGeo.CAMEROON_DEPARTMENT_HUBS))
      ? PGProGeo.CAMEROON_DEPARTMENT_HUBS
      : [];
    hubs.forEach((h) => {
      if (norm(h.city).includes(q) || norm(h.department).includes(q) || norm(h.region).includes(q)) {
        const k = 'h_' + norm(h.city);
        if (!seen.has(k)) {
          seen.add(k);
          hits.push({ label: h.city, sub: `${h.department} · ${h.region}`, lat: h.lat, lng: h.lng });
        }
      }
    });
    return hits.slice(0, 6);
  }

  async function runManualPlaceSearch() {
    const inp = $('#manual-place-input');
    const box = $('#manual-place-results');
    if (!inp || !box) return;
    const q = inp.value.trim();
    if (q.length < 2) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const offline = searchOfflineCameroonPlaces(q);
    box.classList.remove('hidden');
    if (offline.length > 0) {
      box.innerHTML = offline.map((r) =>
        `<button type="button" class="manual-place-item" role="option" data-place-lat="${escapeHtml(r.lat)}" data-place-lng="${escapeHtml(r.lng)}" data-place-label="${escapeHtml(r.label)}"><strong>📍 ${escapeHtml(r.label)}</strong><span>${escapeHtml(r.sub)}</span></button>`
      ).join('');
    } else {
      box.innerHTML = '<div style="padding:10px;font-size:12px;color:#94a3b8;text-align:center;">🔎 Recherche au Cameroun...</div>';
    }
    if (window.PG && typeof PG.searchPlace === 'function') {
      try {
        const remote = await PG.searchPlace(q);
        const combined = offline.slice();
        (remote || []).forEach((r) => {
          const shortLbl = String(r.label || '').split(',')[0].trim();
          if (!combined.some((x) => x.label.toLowerCase() === shortLbl.toLowerCase())) {
            combined.push({ label: shortLbl || r.label, sub: r.label, lat: r.lat, lng: r.lng });
          }
        });
        if (!combined.length) {
          box.innerHTML = '<div style="padding:10px;font-size:12px;color:#fbbf24;text-align:center;">Aucune localité trouvée au Cameroun pour « ' + escapeHtml(q) + ' ».</div>';
          return;
        }
        box.innerHTML = combined.slice(0, 7).map((r) =>
          `<button type="button" class="manual-place-item" role="option" data-place-lat="${escapeHtml(r.lat)}" data-place-lng="${escapeHtml(r.lng)}" data-place-label="${escapeHtml(r.label)}"><strong>📍 ${escapeHtml(r.label)}</strong><span>${escapeHtml(r.sub)}</span></button>`
        ).join('');
      } catch (e) { /* conserve résultats hors-ligne */ }
    }
  }

  function applyManualLocation(lat, lng, label) {
    if (!isFinite(lat) || !isFinite(lng)) return;
    // Arrêter le suivi GPS continu si l'utilisateur choisit manuellement une autre localité
    watchEnabled = false;
    if (watchStarted) {
      Geolocation.stopWatching();
      watchStarted = false;
    }
    lastAccuracy = null;
    Geolocation.setPosition(lat, lng);
    try {
      sessionStorage.setItem('pg_last_fix', JSON.stringify({
        lat: Math.round(lat * 1000) / 1000,
        lng: Math.round(lng * 1000) / 1000,
        ts: Date.now()
      }));
    } catch (e) {}

    // Réactive le rayon dynamique auto-adaptatif pour la nouvelle zone choisie
    autoRadiusMode = true;
    currentRadius = 5;
    $$('.radius-pill').forEach(p => p.classList.toggle('active', p.dataset.radius === 'auto'));
    updateAutoPillUI();

    if (label) {
      const cityEl = $('#city-name');
      if (cityEl) cityEl.textContent = label;
    }
    const resBox = $('#manual-place-results');
    if (resBox) { resBox.classList.add('hidden'); resBox.innerHTML = ''; }
    hideLocationModal();

    const pos = { lat, lng };
    if (!leafletMap) {
      gpsMapReady = true;
      setupMapWithPosition(pos, label);
    } else {
      gpsMapReady = true;
      setUserMarker(lat, lng);
      drawRadiusCircle(pos, currentRadius, true);
      fitRadius();
      refreshLocationLabels(pos, { force: true, fallbackQuarter: label });
      if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
      updatePharmacies();
    }
    showToast(`📍 Position définie : ${label || 'Cameroun'}`, 'success');
  }

  function showLocationModal() {
    const modal = $('#location-modal');
    if (modal) {
      modal.classList.add('active');
      const closeBtn = $('#btn-close-location-modal');
      if (closeBtn) closeBtn.classList.toggle('hidden', !leafletMap);
    }
  }

  function hideLocationModal() {
    const modal = $('#location-modal');
    if (modal) {
      modal.classList.remove('active');
    }
  }

  function updateAutoPillUI() {
    const autoPill = $('#radius-pill-auto');
    if (!autoPill) return;
    if (autoRadiusMode) {
      autoPill.textContent = `⚡ Auto · ${currentRadius} km`;
      autoPill.title = `Rayon dynamique actif : ${currentRadius} km (adapté à votre quartier)`;
    } else {
      autoPill.textContent = '⚡ Auto';
      autoPill.title = 'Réactiver le rayon dynamique auto-adaptatif';
    }
  }

  // ── GPS Request (affichage dès le 1er relevé réseau/cellule, affinage GNSS) ──
  let watchEnabled = false;
  let watchStarted = false;
  let gpsMapReady = false;

  function applyFix(fix) {
    if (!fix || !isFinite(fix.lat) || !isFinite(fix.lng)) return;
    const prev = Geolocation.getPosition();
    if (fix.accuracy) lastAccuracy = fix.accuracy;
    Geolocation.setPosition(fix.lat, fix.lng);
    // Confidentialité v21.0 : position arrondie (~110 m) en sessionStorage uniquement (jamais en localStorage persistant)
    try {
      sessionStorage.setItem('pg_last_fix', JSON.stringify({
        lat: Math.round(fix.lat * 1000) / 1000,
        lng: Math.round(fix.lng * 1000) / 1000,
        ts: Date.now()
      }));
    } catch (e) { /* quota */ }
    if (!gpsMapReady) {
      gpsMapReady = true;
      hideLocationModal();
      setupMapWithPosition(fix);
      setTimeout(() => { if (leafletMap) leafletMap.invalidateSize(); }, 400);
      return;
    }
    // Affinage : on ne redessine que si le déplacement est significatif (> 25 m)
    const moved = prev ? Geolocation.haversine(prev.lat, prev.lng, fix.lat, fix.lng) : 1;
    setUserMarker(fix.lat, fix.lng);
    if (moved > 0.025) {
      drawRadiusCircle(fix, currentRadius);
      refreshLocationLabels(fix);
      scheduleUpdatePharmacies();
    }
  }

  async function handleGPSRequest() {
    const btn = $('#btn-gps');
    if (btn) {
      btn.textContent = 'Détection GPS en cours...';
      btn.disabled = true;
    }
    gpsMapReady = !!leafletMap;
    // Réactive le mode rayon dynamique sur une nouvelle détection GPS
    autoRadiusMode = true;
    currentRadius = 5;
    $$('.radius-pill').forEach(p => p.classList.toggle('active', p.dataset.radius === 'auto'));
    updateAutoPillUI();

    try {
      let best;
      if (window.PG && typeof PG.locate === 'function') {
        // Détection 2 étages (réseau/cellule rapide < 3 s + affinage GNSS haute précision)
        best = await PG.locate({ desired: 25, coarseWait: 4500, maxWait: 18000, onProgress: applyFix });
      } else {
        best = await Geolocation.getCurrentPosition();
      }
      applyFix(best);
      if (leafletMap && best) {
        drawRadiusCircle(best, currentRadius, true);
        fitRadius();
        refreshLocationLabels(best, { force: true });
        scheduleUpdatePharmacies();
      }
      const acc = best && best.accuracy ? ` (±${Math.round(best.accuracy)} m)` : '';
      showToast(`📍 Position détectée${acc}`, 'success');

      // Suivi continu (une seule fois), automatiquement mis en pause en arrière-plan
      watchEnabled = true;
      if (!watchStarted && document.visibilityState !== 'hidden') {
        watchStarted = true;
        Geolocation.watchPosition((newPos) => applyFix(newPos));
      }
    } catch (error) {
      console.error('GPS error:', error);
      if (gpsMapReady) {
        showToast('📍 Position conservée — activez le GPS ou choisissez un quartier manuellement.', 'info');
      } else {
        let fallback = null;
        try {
          const last = JSON.parse(sessionStorage.getItem('pg_last_fix') || 'null');
          if (last && Date.now() - last.ts < 6 * 3600 * 1000) fallback = last;
        } catch (e) { /* ignore */ }
        if (fallback) {
          Geolocation.setPosition(fallback.lat, fallback.lng);
          hideLocationModal();
          gpsMapReady = true;
          setupMapWithPosition(fallback);
          showToast('⚠️ GPS indisponible — dernière position connue utilisée', 'info');
        } else {
          // Laisse la modale ouverte pour permettre le choix exact parmi les 58 départements / quartiers du Cameroun
          showToast('⚠️ GPS refusé ou indisponible — choisissez votre quartier ou département ci-dessous.', 'info');
          const inp = $('#manual-place-input');
          if (inp) inp.focus();
        }
      }
    } finally {
      if (btn) {
        btn.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg> Détecter ma position`;
        btn.disabled = false;
      }
    }
  }

  // ── Map Setup ──────────────────────────────────────────
  function setupMapWithPosition(pos, fallbackQuarter) {
    initLeafletMap('client-map', pos, (window.PG && PG.radiusZoom) ? PG.radiusZoom(currentRadius) : 13);
    setUserMarker(pos.lat, pos.lng);
    drawRadiusCircle(pos, currentRadius, true);
    fitRadius();
    updateAutoPillUI();

    // En parallèle (non bloquant) : pharmacies + labos + hôpitaux, nom exact du quartier, étiquettes zones
    updatePharmacies();
    refreshLocationLabels(pos, { force: true, fallbackQuarter });
    if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
  }

  // ── Multi-Acteurs Santé (Pharmacies + Labos + Hôpitaux) & Rayon Dynamique ─────────
  let updateGen = 0;
  let updateTimer = null;

  function scheduleUpdatePharmacies() {
    clearTimeout(updateTimer);
    updateTimer = setTimeout(updatePharmacies, 350);
  }

  function countActorsWithin(pharmacies, labs, hospitals, radiusKm) {
    const ph = (pharmacies || []).filter(p => p.distance <= radiusKm).length;
    const lb = (labs || []).filter(f => f.distance <= radiusKm).length;
    const hs = (hospitals || []).filter(f => f.distance <= radiusKm).length;
    return { ph, lb, hs, total: ph + lb + hs };
  }

  function isDensitySatisfied(counts, radiusKm) {
    if (radiusKm <= 2) {
      // Zone urbaine très dense : >= 2 pharmacies ET au moins 1 labo ou hôpital ET >= 4 structures
      return counts.ph >= 2 && (counts.lb >= 1 || counts.hs >= 1) && counts.total >= 4;
    }
    if (radiusKm <= 10) {
      // Zone urbaine / périurbaine : au moins 1 pharmacie et >= 3 structures au total (ou >= 2 pharmacies)
      return (counts.ph >= 1 && counts.total >= 3) || counts.ph >= 2;
    }
    if (radiusKm <= 50) {
      // Zone semi-rurale / départementale : au moins 2 structures ou 1 pharmacie + 1 établissement
      return counts.total >= 2 || (counts.ph >= 1 && (counts.lb + counts.hs) >= 1);
    }
    return counts.total >= 1;
  }

  function displayFacilities(allLabs, allHospitals, pos) {
    loadedAllLabs = Array.isArray(allLabs) ? allLabs : [];
    loadedAllHospitals = Array.isArray(allHospitals) ? allHospitals : [];
    labsInRadius = loadedAllLabs
      .filter(f => f.distance <= currentRadius)
      .sort((a, b) => (a.isRegistered !== b.isRegistered ? (a.isRegistered ? -1 : 1) : a.distance - b.distance));
    hospitalsInRadius = loadedAllHospitals
      .filter(f => f.distance <= currentRadius)
      .sort((a, b) => {
        if (a.isRegistered !== b.isRegistered) return a.isRegistered ? -1 : 1;
        if (a.emergency_24_7 !== b.emergency_24_7) return a.emergency_24_7 ? -1 : 1;
        return a.distance - b.distance;
      });
    addFacilityMarkersOnMap();
    document.dispatchEvent(new CustomEvent('pg:actors-updated', {
      detail: {
        radius: currentRadius,
        pharmacies: pharmaciesInRadius.length,
        labs: labsInRadius.length,
        hospitals: hospitalsInRadius.length
      }
    }));
  }

  async function updatePharmacies() {
    const pos = Geolocation.getPosition();
    if (!pos) return;
    const gen = ++updateGen;

    if (!window.PGPharmacyService) {
      console.error('PGPharmacyService manquant');
      return;
    }

    const initialProbeRadius = autoRadiusMode ? Math.max(currentRadius, 5) : currentRadius;
    const loadFac = typeof PGPharmacyService.loadFacilities === 'function'
      ? (r, cb) => PGPharmacyService.loadFacilities(pos, cb, r)
      : () => Promise.resolve({ labs: [], hospitals: [], all: [] });

    // 1er rendu progressif instantané (caches locaux) — sans déclencher l'auto-adaptation prématurée
    const [allPhFirst, facFirst] = await Promise.all([
      PGPharmacyService.load(pos, (partial) => {
        if (gen === updateGen) displayPharmacies(partial, pos);
      }, initialProbeRadius),
      loadFac(initialProbeRadius, (partialFac) => {
        if (gen === updateGen && partialFac) displayFacilities(partialFac.labs, partialFac.hospitals, pos);
      })
    ]);
    if (gen !== updateGen) return;

    let allPh = allPhFirst || [];
    let allLabs = (facFirst && facFirst.labs) || [];
    let allHosp = (facFirst && facFirst.hospitals) || [];
    let fetchedRadius = initialProbeRadius;

    // ── Rayon dynamique auto-adaptatif (APRÈS retour réseau complet) ──
    if (autoRadiusMode) {
      const prevRadius = currentRadius;
      let chosenRadius = null;

      // 1) Vérifie si une zone urbaine dense peut se resserrer à 2 km ou rester à 5 km
      for (const step of AUTO_RADIUS_STEPS) {
        if (step > fetchedRadius) break;
        const c = countActorsWithin(allPh, allLabs, allHosp, step);
        if (isDensitySatisfied(c, step)) {
          chosenRadius = step;
          break;
        }
      }

      // 2) Sinon élargit progressivement 10 -> 20 -> 50 -> 100 km partout au Cameroun
      if (chosenRadius === null) {
        for (const step of AUTO_RADIUS_STEPS) {
          if (step <= fetchedRadius) continue;
          const [morePh, moreFac] = await Promise.all([
            PGPharmacyService.load(pos, null, step),
            loadFac(step, null)
          ]);
          if (gen !== updateGen) return;
          allPh = morePh || allPh;
          allLabs = (moreFac && moreFac.labs) || allLabs;
          allHosp = (moreFac && moreFac.hospitals) || allHosp;
          fetchedRadius = step;
          const c = countActorsWithin(allPh, allLabs, allHosp, step);
          if (isDensitySatisfied(c, step) || step === AUTO_RADIUS_STEPS[AUTO_RADIUS_STEPS.length - 1]) {
            chosenRadius = step;
            break;
          }
        }
      }

      if (chosenRadius === null) chosenRadius = fetchedRadius;
      currentRadius = chosenRadius;
      updateAutoPillUI();

      if (leafletMap && (chosenRadius !== prevRadius || !radiusCircle)) {
        drawRadiusCircle(pos, currentRadius, true);
        fitRadius();
        if (window.PGLocation) PGLocation.showAreaLabels(leafletMap, pos, currentRadius);
        const cFinal = countActorsWithin(allPh, allLabs, allHosp, currentRadius);
        if (chosenRadius !== prevRadius && cFinal.total > 0) {
          const qName = (lastLocationInfo && (lastLocationInfo.quarter || lastLocationInfo.city)) || 'votre zone';
          showToast(`⚡ Rayon adapté à ${currentRadius} km (${qName}) : ${cFinal.ph} pharm. · ${cFinal.lb} labo(s) · ${cFinal.hs} hôp.`, 'info');
        }
      }
    }

    loadedAllPharmacies = allPh;
    displayPharmacies(allPh, pos);
    displayFacilities(allLabs, allHosp, pos);
  }

  function displayPharmacies(allPharmacies, pos) {
    // Filter by radius
    pharmaciesInRadius = allPharmacies.filter(p => p.distance <= currentRadius);

    // Show/hide closed pharmacies based on setting (masque uniquement les officines confirmées fermées)
    const toggleEl = $('#toggle-closed'); const showClosed = toggleEl ? toggleEl.classList.contains('active') : true;
    let displayList = showClosed
      ? pharmaciesInRadius.slice()
      : pharmaciesInRadius.filter(p => p.isOnDuty || p.isOpen !== false);

    if (filterGardeOnly) {
      displayList = displayList.filter(p => p.isOnDuty);
    }

    // If an active search is ongoing, only show pharmacies that have responded
    if (activeRequestIds.length > 0) {
      const respondedPharmacyIds = new Set(realResponses.map(r => String(r.pharmacy_id)));
      displayList = displayList.filter(p => respondedPharmacyIds.has(String(p.id)));
    }

    // Sort: on-duty -> connected -> open -> unknown hours -> closed -> nearest distance
    const openRank = (p) => (p.isOnDuty ? 0 : (p.isOpen === true ? 1 : (p.isOpen === null ? 2 : 3)));
    displayList.sort((a, b) => {
      if (a.isOnDuty !== b.isOnDuty) return a.isOnDuty ? -1 : 1;
      if (a.isRegistered !== b.isRegistered) return a.isRegistered ? -1 : 1;
      const ra = openRank(a), rb = openRank(b);
      if (ra !== rb) return ra - rb;
      return a.distance - b.distance;
    });

    // Update map markers (plafonné à 80) ; le cercle n'est redessiné que si pos/rayon a changé
    addPharmacyMarkers(displayList, (p) => openDetail(p));
    drawRadiusCircle(pos, currentRadius);

    // Update stats (compte uniquement les officines réellement ouvertes ou de garde)
    const openCount = displayList.filter(p => p.isOpen === true || p.isOnDuty).length;
    const guardCount = displayList.filter(p => p.isOnDuty).length;
    const openCountEl = $('#open-count');
    const guardCountEl = $('#guard-count');
    if (openCountEl) {
      let txt = I18n ? I18n.t('map.open_count', { n: openCount }) : '';
      openCountEl.textContent = (!txt || txt === 'map.open_count') ? `${openCount} pharmacie(s) ouverte(s)` : txt;
    }
    if (guardCountEl) {
      let txt = I18n ? I18n.t('map.guard_count', { n: guardCount }) : '';
      guardCountEl.textContent = (!txt || txt === 'map.guard_count') ? `${guardCount} de garde` : txt;
    }

    // Render pharmacy list
    if (activeRequestIds.length === 0) {
      renderPharmacyList(displayList);
    }
  }

  // ── Pharmacy List Rendering (délégation d'événements, zéro code inline, clavier accessible) ──
  const ICON_PIN = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>';
  const ICON_CLOCK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
  const ICON_MOON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const ICON_CALL = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ec4899" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
  const ICON_WA = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#d8b4e2" stroke-width="2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>';
  const ICON_ROUTE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>';
  const MAX_LIST = 80; // rendu limité pour rester fluide même avec des centaines d'officines

  function handlePharmacyListInteraction(e) {
    const list = $('#pharmacy-list');
    if (!list) return;

    // 1. Actions directes par `data-action` (réponses, réservations confirmées, boutons de cartes)
    const actionEl = e.target.closest('[data-action]');
    if (actionEl && list.contains(actionEl)) {
      const action = actionEl.getAttribute('data-action');
      const card = actionEl.closest('[data-pharma-id]');
      const p = card ? findPharmacy(card.getAttribute('data-pharma-id')) : null;
      e.stopPropagation();

      if (action === 'call') {
        callPharmacy(actionEl.getAttribute('data-phone') || (p && p.phone) || '');
        return;
      }
      if (action === 'whatsapp') {
        openWhatsApp(actionEl.getAttribute('data-phone') || (p && (p.whatsapp || p.phone)) || '');
        return;
      }
      if (action === 'route') {
        if (p) getRoute(p.lat, p.lng, p.name);
        return;
      }
      if (action === 'focus-ph') {
        if (p) focusActorOnMap(p.lat, p.lng, p.name, 'pharmacy');
        return;
      }
      if (action === 'route-pid') {
        getRouteToPharmacy(actionEl.getAttribute('data-pid'));
        return;
      }
      if (action === 'detail-pid') {
        const target = findPharmacy(actionEl.getAttribute('data-pid'));
        if (target) openDetail(target);
        return;
      }
      if (action === 'identity') {
        if (window.PGProGeo) {
          const actor = p
            ? { id: p.id, name: p.name, lat: Number(p.lat) || 4.0511, lng: Number(p.lng) || 9.7085, phone: p.phone || '', address: p.address || '' }
            : { id: actionEl.getAttribute('data-pid') || '', name: actionEl.getAttribute('data-name') || 'Pharmacie', phone: actionEl.getAttribute('data-phone') || '', address: actionEl.getAttribute('data-address') || '' };
          PGProGeo.openActorModal('pharmacy', actor);
        }
        return;
      }
      if (action === 'toggle-reserve') {
        toggleReserveMedicine(actionEl);
        return;
      }
      if (action === 'confirm-all-res') {
        confirmAllReservations();
        return;
      }
      if (action === 'chat-res') {
        if (window.PGMessaging && typeof window.PGMessaging.openThread === 'function') {
          const pid = actionEl.getAttribute('data-pid') || '';
          const pname = actionEl.getAttribute('data-pname') || 'Pharmacie';
          const code = actionEl.getAttribute('data-code') || '';
          window.PGMessaging.openThread({
            contextType: 'reservation',
            contextRef: code,
            title: 'Réservation ' + code,
            myRole: 'patient',
            peerRole: 'pharmacy',
            peerActorId: pid,
            peerName: pname,
            sessionId: getPatientSessionId(),
            quickReplies: [
              'Bonjour, j\'arrive dans 15 minutes pour retirer le code ' + code + '.',
              'Acceptez-vous le paiement Mobile Money (OM/MoMo) au comptoir ?',
              'Un équivalent générique DCI est-il disponible si besoin ?'
            ]
          });
        } else {
          showToast('Messagerie patient indisponible.', 'error');
        }
        return;
      }
      if (action === 'new-search') {
        openNewSearchWithoutCancel();
        return;
      }
      if (action === 'reset-after-res') {
        resetAfterReservation();
        return;
      }
      if (action === 'close-saved-res') {
        updatePharmacies();
        return;
      }
      if (action === 'sort-mode') {
        if (window.PGPatientPro && typeof PGPatientPro.setSortMode === 'function') {
          PGPatientPro.setSortMode(actionEl.getAttribute('data-sort-mode'));
        }
        return;
      }
    }

    // 2. Clic / clavier sur la carte pharmacie -> fiche détail
    const card = e.target.closest('[data-pharma-id]');
    if (card && list.contains(card)) {
      const p = findPharmacy(card.getAttribute('data-pharma-id'));
      if (p) {
        e.stopPropagation();
        openDetail(p);
      }
    }
  }

  function bindPharmacyListDelegation() {
    const list = $('#pharmacy-list');
    if (!list || list._pgDelegated) return;
    list._pgDelegated = true;
    list.addEventListener('click', handlePharmacyListInteraction);
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const interactive = e.target.closest('[role="button"]');
        if (interactive && list.contains(interactive) && interactive.tagName !== 'BUTTON') {
          e.preventDefault();
          handlePharmacyListInteraction(e);
        }
      }
    });
  }

  function renderStatusPill(p) {
    if (p.isOnDuty) {
      return `<div style="background:rgba(217,119,6,0.15); border:1px solid #d97706; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#fbbf24; display:flex; align-items:center; gap:4px;">${ICON_MOON} DE GARDE</div>`;
    }
    if (p.isOpen === true) {
      return '<div style="background:rgba(16,185,129,0.15); border:1px solid #10b981; border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#10b981; display:flex; align-items:center; gap:4px;">OUVERT</div>';
    }
    if (p.isOpen === false) {
      return '<div style="background:rgba(239,68,68,0.14); border:1px solid rgba(239,68,68,0.6); border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#f87171; display:flex; align-items:center; gap:4px;">FERMÉ</div>';
    }
    return '<div style="background:rgba(148,163,184,0.14); border:1px solid rgba(148,163,184,0.45); border-radius:12px; padding:4px 10px; font-size:11px; font-weight:700; color:#cbd5e1; display:flex; align-items:center; gap:4px;">🕒 HORAIRES NON VÉRIFIÉS</div>';
  }

  function renderPharmacyList(pharmacies) {
    const list = $('#pharmacy-list');
    if (!list) return;
    bindPharmacyListDelegation();

    if (pharmacies.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-state__icon">🔍</div>
          <div class="empty-state__desc">${I18n ? I18n.t('map.empty', { r: currentRadius }) : `Aucune pharmacie trouvée dans un rayon de ${currentRadius} km. Essayez d'élargir le rayon de recherche.`}</div>
        </div>
      `;
      return;
    }

    list.innerHTML = pharmacies.slice(0, MAX_LIST).map(p => `
<div class="pharma-card ${p.isOnDuty ? 'pharma-card--guard' : ''}" data-pharma-id="${escapeHtml(p.id)}" role="button" tabindex="0" aria-label="${escapeHtml(p.name)}">
  <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px; gap:10px;">
    <div style="min-width:0;">
      <div style="font-weight:700; font-size:16px; color:#fff; margin-bottom:4px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">${escapeHtml(p.name)} ${window.PGAdmin && PGAdmin.verifiedBadge ? PGAdmin.verifiedBadge('pharmacy', p.id) : ''}</div>
      <div style="font-size:13px; color:#94a3b8; display:flex; align-items:center; gap:4px;">${ICON_PIN} ${escapeHtml(p.address || 'Adresse inconnue')}</div>
    </div>
    <div style="text-align:right; flex-shrink:0;">
      <div style="font-weight:700; font-size:16px; color:#10b981;">${escapeHtml(p.distance)}</div>
      <div style="font-size:12px; color:#64748b;">km</div>
    </div>
  </div>
  <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:16px;">
    ${renderStatusPill(p)}
    ${p.isRegistered
      ? '<div style="background:rgba(56,189,248,0.14); border:1px solid rgba(56,189,248,0.45); border-radius:12px; padding:4px 9px; font-size:10.5px; font-weight:800; color:#38bdf8;" title="Officine inscrite sur Pharma-Garde — reçoit vos recherches en temps réel">⚡ Connectée</div>'
      : '<div style="background:rgba(148,163,184,0.12); border:1px solid rgba(148,163,184,0.3); border-radius:12px; padding:4px 9px; font-size:10.5px; font-weight:700; color:#94a3b8;" title="Pharmacie référencée sur la carte (appel / itinéraire disponible)">🗺️ Annuaire</div>'}
    <div style="font-size:12px; color:#94a3b8; display:flex; align-items:center; gap:4px;">${ICON_CLOCK} ${escapeHtml(p.hours || 'Horaires non renseignés')}</div>
  </div>
  <div style="display:flex; gap:8px; flex-wrap:wrap;">
    <button type="button" class="pharma-btn" data-action="focus-ph" style="background:rgba(16,185,129,0.14); border:1px solid rgba(52,211,153,0.45); color:#6ee7b7;">📍 Localiser</button>
    <button type="button" class="pharma-btn btn-call" data-action="call">${ICON_CALL} Appeler</button>
    <button type="button" class="pharma-btn btn-whatsapp" data-action="whatsapp">${ICON_WA} WhatsApp</button>
    <button type="button" class="pharma-btn btn-route" data-action="route">${ICON_ROUTE} Y aller</button>
    <button type="button" class="pharma-btn" data-action="identity" style="background:rgba(59,130,246,0.14); border:1px solid rgba(59,130,246,0.4); color:#93c5fd;">🪪 Identité &amp; GPS</button>
  </div>
</div>`).join('') + (pharmacies.length > MAX_LIST
      ? `<div style="text-align:center; font-size:12px; color:#94a3b8; padding:10px;">+ ${pharmacies.length - MAX_LIST} autres officines — réduisez le rayon pour affiner.</div>`
      : '');
  }

  // ── Search Modal ───────────────────────────────────────
  function openSearchModal() {
    const modal = document.getElementById('search-modal');
    if (modal) modal.classList.add('active');
    pushModalHistory('search');
    showSearchStep(1);
    selectedMedicines = [];
    renderMedicineTags();
    const ocrBox = $('#ocr-review-box');
    if (ocrBox) { ocrBox.innerHTML = ''; ocrBox.classList.add('hidden'); }
    const connBox = $('#connected-warning-box');
    if (connBox) { connBox.innerHTML = ''; connBox.classList.add('hidden'); }
    const proceedBtn = $('#proceed-search-btn');
    if (proceedBtn) proceedBtn.disabled = false;
    const redirectBox = $('#payment-redirect-box');
    if (redirectBox) redirectBox.remove();
    const confirmPayBtn = $('#btn-confirm-payment');
    if (confirmPayBtn) {
      confirmPayBtn.disabled = false;
      confirmPayBtn.textContent = 'Confirmer le paiement';
    }
    updateSessionUI();
    restoreClientSessionAndRefresh(true, true);
  }

  function closeSearchModal(fromPopState) {
    const modal = document.getElementById('search-modal');
    if (modal) modal.classList.remove('active');
    if (!fromPopState) removeModalFromStack('search');
  }

  function showSearchStep(step) {
    ['1', '2', '3', '4'].forEach(s => {
      const el = $(`#search-step-${s}`);
      if (el) el.classList.add('hidden');
    });
    const stepEl = $(`#search-step-${step}`);
    if (stepEl) stepEl.classList.remove('hidden');
  }

  // ── Medicine Input (autocomplétion accessible, max 80 car., déduplication insensible à la casse) ──
  function getMedicineCatalog() {
    if (typeof LOCAL_MEDICINES !== 'undefined' && Array.isArray(LOCAL_MEDICINES)) return LOCAL_MEDICINES;
    if (typeof COMMON_MEDICATIONS !== 'undefined' && Array.isArray(COMMON_MEDICATIONS)) return COMMON_MEDICATIONS;
    return [];
  }

  function handleMedicineInput(e) {
    const value = e.target.value.trim();
    const autocompleteList = $('#autocomplete-list');
    if (!autocompleteList) return;

    if (value.length < 2) {
      autocompleteList.classList.remove('visible');
      return;
    }

    const needle = normalizeMedKey(value);
    const medications = getMedicineCatalog();
    const matches = medications.filter(med => normalizeMedKey(med).includes(needle)).slice(0, 8);

    if (matches.length === 0) {
      autocompleteList.classList.remove('visible');
      return;
    }

    const escapedNeedleRe = new RegExp(`(${escapeHtml(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    autocompleteList.innerHTML = matches.map(med => {
      const safeMed = escapeHtml(med);
      const highlighted = safeMed.replace(escapedNeedleRe, '<mark>$1</mark>');
      return `<button type="button" class="autocomplete-item" data-med="${safeMed}" style="width:100%; text-align:left; background:transparent; border:none; color:inherit; font:inherit;">${highlighted}</button>`;
    }).join('');

    autocompleteList.classList.add('visible');
  }

  function addMedicine(rawName) {
    const cleaned = String(rawName || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    if (cleaned.length > MAX_MED_LENGTH) {
      showToast(`⚠️ Nom de médicament limité à ${MAX_MED_LENGTH} caractères.`, 'error');
      return;
    }
    if (selectedMedicines.length >= MAX_MED_COUNT) {
      showToast(`⚠️ Maximum ${MAX_MED_COUNT} médicaments par recherche.`, 'error');
      return;
    }
    const key = normalizeMedKey(cleaned);
    if (selectedMedicines.some(m => normalizeMedKey(m) === key)) {
      showToast('Ce médicament est déjà dans la liste', 'info');
      return;
    }

    selectedMedicines.push(cleaned);
    renderMedicineTags();
    updateSessionUI();

    const input = $('#medicine-input');
    if (input) input.value = '';

    const autocompleteList = $('#autocomplete-list');
    if (autocompleteList) autocompleteList.classList.remove('visible');

    const btn = $('#proceed-search-btn');
    if (btn) btn.disabled = selectedMedicines.length === 0;

    const info = $('#search-cost');
    if (info) info.classList.add('visible');
  }

  function removeMedicine(index) {
    if (isNaN(index) || index < 0 || index >= selectedMedicines.length) return;
    selectedMedicines.splice(index, 1);
    renderMedicineTags();
    updateSessionUI();

    const btn = $('#proceed-search-btn');
    if (btn) btn.disabled = selectedMedicines.length === 0;

    if (selectedMedicines.length === 0) {
      const info = $('#search-cost');
      if (info) info.classList.remove('visible');
    }
  }

  function renderMedicineTags() {
    const container = document.getElementById('medicine-tags');
    if (!container) return;

    container.innerHTML = selectedMedicines.map((med, i) => `
      <span class="medicine-tag">
        ${escapeHtml(med)}
        <button type="button" class="remove-tag" data-remove-idx="${i}" aria-label="Retirer ${escapeHtml(med)}" style="background:none; border:none; color:inherit; cursor:pointer; padding:0 2px; font:inherit;">✕</button>
      </span>
    `).join('');
  }

  // ── Session UI Synchronization ─────────────────────────
  function updateSessionUI() {
    if (typeof Payment === 'undefined') return;

    const hasSession = Payment.hasActiveSession();
    const sessionInfo = Payment.getSessionInfo();
    const costVal = $('#cost-value');
    const costSubtitle = $('#cost-subtitle');
    const proceedBtn = $('#proceed-search-btn');
    const sessionTimer = $('#session-timer');
    const phoneInput = $('#phone-input');

    // 1. Floating Session Timer Badge
    if (sessionTimer) {
      if (hasSession) {
        sessionTimer.classList.remove('hidden');
        sessionTimer.innerHTML = `
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #34d399; box-shadow: 0 0 10px #34d399; animation: pulse 2s infinite;"></span>
            <span>Pass 24h Actif · Recherches illimitées (${sessionInfo.formatted})</span>
          </div>
        `;
        sessionTimer.onclick = () => {
          showToast(`🟢 Pass 24h actif (${sessionInfo.formatted} restantes) : Toutes vos recherches de médicaments sont gratuites et illimitées.`, 'info');
        };
      } else {
        sessionTimer.classList.add('hidden');
        sessionTimer.innerHTML = '';
        sessionTimer.onclick = null;
      }
    }

    // 2. Pre-fill phone in payment step if available
    if (phoneInput && !phoneInput.value && sessionInfo.phone) {
      phoneInput.value = sessionInfo.phone;
    }

    // 3. Search Modal Cost & Button
    if (costVal) {
      if (hasSession) {
        costVal.innerHTML = `<span style="color: var(--emerald-400);">0 FCFA</span> <span style="display: inline-block; font-size: 11px; background: rgba(16,185,129,0.2); color: #6ee7b7; padding: 2px 8px; border-radius: 12px; margin-left: 6px; font-weight: 700; vertical-align: middle;">PASS 24H ACTIF</span>`;
        if (costSubtitle) {
          costSubtitle.innerHTML = `Inclus dans votre session active (${sessionInfo.formatted} restantes)`;
          costSubtitle.style.color = '#34d399';
        }
      } else {
        costVal.textContent = `${Payment.SEARCH_COST} FCFA`;
        if (costSubtitle) {
          costSubtitle.textContent = `Valable pour 24h de recherches illimitées`;
          costSubtitle.style.color = 'var(--text-secondary)';
        }
      }
    }

    if (proceedBtn) {
      const btnText = proceedBtn.querySelector('span[data-i18n]') || proceedBtn;
      if (hasSession) {
        btnText.innerHTML = `🚀 Lancer la recherche <small style="font-weight: 500; opacity: 0.9;">(Gratuit · Pass 24h)</small>`;
      } else {
        btnText.textContent = `Suivant`;
      }
    }
  }

  async function getConnectedPharmaciesInRadius(pos) {
    try {
      const reg = (window.PGPharmacyService && typeof PGPharmacyService.getRegistered === 'function')
        ? await PGPharmacyService.getRegistered()
        : pharmaciesInRadius.filter(p => p.isRegistered);
      return (reg || []).filter(p => {
        if (!p || (!p.isOnDuty && p.isOpen === false)) return false;
        if (!pos) return true;
        return Geolocation.haversine(pos.lat, pos.lng, p.lat, p.lng) <= currentRadius;
      });
    } catch (e) {
      return pharmaciesInRadius.filter(p => p.isRegistered && (p.isOnDuty || p.isOpen !== false));
    }
  }

  async function proceedToPayment(forceIgnoreZero) {
    const connBox = $('#connected-warning-box');
    if (connBox) { connBox.classList.add('hidden'); connBox.innerHTML = ''; }

    const pos = Geolocation.getPosition();
    const connected = await getConnectedPharmaciesInRadius(pos);
    const hasSession = Payment.hasActiveSession();

    // v21.0 : vérifier qu'au moins 1 officine connectée est dans le rayon AVANT de demander 100 FCFA
    if (connected.length === 0 && !forceIgnoreZero) {
      const directoryCount = pharmaciesInRadius.length;
      if (connBox) {
        connBox.classList.remove('hidden');
        connBox.innerHTML = `
          <div style="background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.45); border-radius:12px; padding:12px 14px; text-align:left;">
            <div style="font-size:13px; font-weight:800; color:#fbbf24; margin-bottom:6px;">
              ⚠️ Aucune pharmacie connectée dans un rayon de ${escapeHtml(currentRadius)} km
            </div>
            <p style="font-size:12px; color:#cbd5e1; line-height:1.45; margin:0 0 10px;">
              ${directoryCount > 0
                ? `${directoryCount} pharmacie(s) d'annuaire sont affichées sur la carte (appel et itinéraire gratuits), mais elles ne reçoivent pas encore les requêtes en direct. Inutile de payer 100 FCFA pour attendre sans réponse.`
                : `Aucune officine connectée n'est actuellement ouverte dans ce rayon.`}
            </p>
            <div style="display:flex; flex-direction:column; gap:6px;">
              ${currentRadius < 20 ? '<button type="button" class="btn btn--primary btn--sm" data-conn-action="widen">🔭 Élargir le rayon à 20 km</button>' : ''}
              <button type="button" class="btn btn--secondary btn--sm" data-conn-action="directory">📞 Voir l'annuaire gratuit (appel / itinéraire)</button>
              <button type="button" class="btn btn--ghost btn--sm" data-conn-action="force" style="font-size:11.5px; color:#94a3b8;">Envoyer quand même</button>
            </div>
          </div>
        `;
      }
      return;
    }

    if (hasSession) {
      // Session active, skip payment completely!
      const sessionInfo = Payment.getSessionInfo();
      showToast(`✅ Pass 24h actif (${sessionInfo.formatted} restantes) ! Recherche lancée sans frais.`, 'success');

      const phoneInput = $('#phone-input');
      if (phoneInput && !phoneInput.value && sessionInfo.phone) {
        phoneInput.value = sessionInfo.phone;
      }

      handleSearchRequest();
      return;
    }

    // Attempt pending TX recovery or remote auto-restore before ever asking to pay 100 FCFA
    const phoneInput = $('#phone-input');
    const savedPhone = (phoneInput && phoneInput.value.trim())
      || (typeof Payment.getSavedClientPhone === 'function' ? Payment.getSavedClientPhone() : '')
      || localStorage.getItem('pharmagarde_client_phone')
      || '';

    const restored = await Payment.restoreSessionIfAvailable(savedPhone);
    if (restored) {
      updateSessionUI();
      const sessionInfo = Payment.getSessionInfo();
      showToast(`✅ Pass 24h restauré (${sessionInfo.formatted} restantes) ! Recherche lancée sans frais.`, 'success');
      if (phoneInput && !phoneInput.value && (sessionInfo.phone || savedPhone)) {
        phoneInput.value = sessionInfo.phone || savedPhone;
      }
      handleSearchRequest();
      return;
    }

    // Show payment step (100 FCFA)
    const cost = Payment.getSearchCost();
    const amountEl = $('#payment-amount-val');
    if (amountEl) amountEl.textContent = cost;
    const redirectBox = $('#payment-redirect-box');
    if (redirectBox) redirectBox.remove();
    const btn = $('#btn-confirm-payment');
    if (btn) {
      btn.disabled = false;
      btn.textContent = (typeof Payment.getPendingTx === 'function' && Payment.getPendingTx())
        ? '🔄 Vérifier mon paiement / Confirmer'
        : 'Confirmer le paiement';
    }
    showSearchStep(2);
  }

  // ── Payment ────────────────────────────────────────────
  async function handlePayment() {
    const phoneInput = $('#phone-input');
    const rawPhone = phoneInput ? phoneInput.value.trim() : '';
    const cleanedPhone = (typeof Payment.normalizePhone === 'function') ? Payment.normalizePhone(rawPhone) : rawPhone;

    if (!rawPhone) {
      showToast('⚠️ Entrez votre numéro de téléphone', 'error');
      return;
    }

    const btn = $('#btn-confirm-payment');
    if (btn) {
      btn.textContent = '⏳ Vérification / Traitement en cours...';
      btn.disabled = true;
    }

    let keepCustomBtnLabel = false;
    try {
      const result = await Payment.processPayment(rawPhone, selectedPaymentMethod, Payment.SEARCH_COST);

      if (result.success) {
        // Ne pas écraser l'horodatage d'origine si la session 24h existait déjà / a été restaurée
        if (!result.restored && !Payment.hasActiveSession()) {
          Payment.createSession(result.transactionId, cleanedPhone || rawPhone);
        }
        const redirectBox = $('#payment-redirect-box');
        if (redirectBox) redirectBox.remove();
        updateSessionUI();
        showToast(`🎉 ${result.message || 'Paiement confirmé ! Votre Pass 24h est activé.'}`, 'success');
        handleSearchRequest();
      } else if (result.redirect && result.authorization_url) {
        // Ne jamais détruire #btn-confirm-payment : afficher le lien sécurisé NotchPay + bouton de vérification directe
        keepCustomBtnLabel = true;
        const step2 = $('#search-step-2');
        let redirectBox = $('#payment-redirect-box');
        if (!redirectBox && step2 && btn) {
          redirectBox = document.createElement('div');
          redirectBox.id = 'payment-redirect-box';
          step2.insertBefore(redirectBox, btn);
        }
        if (redirectBox) {
          redirectBox.style.cssText = 'margin-top:14px;padding:12px;border-radius:12px;background:rgba(16,185,129,0.12);border:1px solid rgba(52,211,153,0.4);text-align:center;';
          redirectBox.innerHTML = `
            <div style="font-size:12.5px;color:#e2e8f0;margin-bottom:10px;">
              💳 Finalisez votre paiement sécurisé de <strong>100 FCFA</strong> sur NotchPay, puis revenez ici : votre <strong>Pass 24h</strong> s'activera automatiquement.
            </div>
            <a href="${escapeHtml(result.authorization_url)}" target="_blank" rel="noopener" class="btn btn--primary btn--block" style="margin-bottom:6px;text-decoration:none;">
              🔐 Payer 100 FCFA sur la page sécurisée NotchPay
            </a>
          `;
        }
        if (btn) {
          btn.textContent = '🔄 J\'ai payé — Vérifier & Activer mon Pass 24h';
          btn.disabled = false;
        }
        try { window.open(result.authorization_url, '_blank', 'noopener'); } catch (e) {}
      } else if (result.pending) {
        keepCustomBtnLabel = true;
        showToast(`⏳ ${result.error}`, 'info');
        if (btn) {
          btn.textContent = '🔄 J\'ai validé mon PIN — Vérifier mon Pass 24h';
          btn.disabled = false;
        }
      } else {
        showToast(`❌ ${result.error}`, 'error');
      }
    } catch (error) {
      showToast('❌ Erreur de paiement. Réessayez.', 'error');
    } finally {
      if (btn && !keepCustomBtnLabel) {
        btn.textContent = '✅ Confirmer le paiement';
        btn.style.fontSize = '';
        btn.disabled = false;
      }
    }
  }

  // ── Search Request (REAL — Supabase) ────────────────────
  let activeRequestIds = [];
  let responseChannels = [];
  let realtimeSubscribed = false;
  let realResponses = [];
  let reservedMedicines = {}; // { pharmacyId: { meds: [...], resp: respObj } }

  function showSendError(message, needsPayment) {
    const spinner = $('#ping-spinner');
    const pingStatus = $('#ping-status');
    const errBox = $('#ping-error-actions');
    if (spinner) spinner.style.display = 'none';
    if (pingStatus) {
      pingStatus.style.color = '#f87171';
      pingStatus.textContent = `⚠️ ${message || 'Erreur lors de l\'envoi de la demande.'}`;
    }
    if (errBox) {
      errBox.style.display = 'flex';
      errBox.innerHTML = `
        ${needsPayment ? '<button type="button" class="btn btn--primary btn--block" data-ping-action="pay">💳 Activer mon Pass 24h (100 FCFA)</button>' : ''}
        <button type="button" class="btn ${needsPayment ? 'btn--secondary' : 'btn--primary'} btn--block" data-ping-action="retry">🔄 Réessayer l\'envoi</button>
        <button type="button" class="btn btn--ghost btn--block" data-ping-action="edit">← Modifier ma demande</button>
      `;
    }
  }

  async function handleSearchRequest() {
    showSearchStep(3);
    realResponses = [];
    reservedMedicines = {};

    const spinner = $('#ping-spinner');
    const pingMedName = $('#ping-medicine-name');
    const pingCount = $('#ping-pharmacy-count');
    const pingStatus = $('#ping-status');
    const errBox = $('#ping-error-actions');

    if (spinner) spinner.style.display = '';
    if (errBox) { errBox.style.display = 'none'; errBox.innerHTML = ''; }
    if (pingMedName) pingMedName.textContent = selectedMedicines.join(', ');
    if (pingStatus) {
      pingStatus.style.color = 'var(--text-muted)';
      pingStatus.textContent = 'Envoi de la demande...';
    }

    // Réutilise le cache PGPharmacyService.getRegistered() : compte UNIQUEMENT les officines connectées
    const pos = Geolocation.getPosition();
    const connected = await getConnectedPharmaciesInRadius(pos);
    if (pingCount) pingCount.textContent = connected.length;

    try {
      const phoneInput = $('#phone-input');
      const sessionId = getPatientSessionId();

      // Robust normalized client phone & payment ref retrieval
      const sessionInfo = (typeof Payment !== 'undefined' && Payment.getSessionInfo) ? Payment.getSessionInfo() : {};
      const rawClientPhone = (phoneInput && phoneInput.value.trim()) || sessionInfo.phone || localStorage.getItem('pharmagarde_client_phone') || '';
      const clientPhone = (typeof Payment !== 'undefined' && Payment.normalizePhone)
        ? (Payment.normalizePhone(rawClientPhone) || null)
        : (rawClientPhone || null);
      const paymentRef = (sessionInfo.transactionId && !String(sessionInfo.transactionId).startsWith('SES_') && sessionInfo.transactionId !== 'SUPER_ADMIN_PASS')
        ? String(sessionInfo.transactionId)
        : null;

      let data = null;
      let error = null;
      if (typeof supabase.rpc === 'function') {
        const rpcRes = await supabase.rpc('patient_create_request', {
          p_session_id: sessionId,
          p_medicines: selectedMedicines,
          p_user_lat: pos ? pos.lat : null,
          p_user_lng: pos ? pos.lng : null,
          p_radius: currentRadius,
          p_user_phone: clientPhone,
          p_insurance_name: insuranceName,
          p_payment_ref: paymentRef
        });
        data = rpcRes.data;
        error = rpcRes.error;
      } else {
        error = { message: 'Service Supabase indisponible.' };
      }

      if (error || !data || !data.id) {
        const rawMsg = (error && error.message) ? String(error.message) : 'Impossible d\'envoyer la demande pour le moment.';
        console.error('Request insert error:', error);
        const needsPass = /pass 24h|100 fcfa/i.test(rawMsg);
        if (needsPass && typeof Payment !== 'undefined' && typeof Payment.clearSession === 'function') {
          Payment.clearSession();
          updateSessionUI();
        }
        showSendError(rawMsg, needsPass);
        return;
      }

      // Sauvegarde privée locale dans le Carnet d'ordonnances + Carnet Médical Numérique Souverain (DMP)
      if (window.PGPatientPro && typeof PGPatientPro.recordPrescriptionSearch === 'function') {
        PGPatientPro.recordPrescriptionSearch(selectedMedicines, insuranceName);
      }
      if (window.PGPatientDMP && PGPatientDMP.getCurrentPatient()) {
        const curPat = PGPatientDMP.getCurrentPatient();
        PGPatientDMP.pushMedicalRecord({ patient_code: curPat.patient_code }, {
          category: 'pharmacy_dispensation',
          title: `Recherche Médicaments en Pharmacie (${selectedMedicines.length})`,
          summary: selectedMedicines.join(', ') + (insuranceName ? ` · Assurance : ${insuranceName}` : ''),
          issuer_type: 'pharmacy',
          issuer_name: 'Réseau Officines Pharma-Garde',
          content_json: { medicines: selectedMedicines, insurance: insuranceName, radius: currentRadius }
        });
      }

      // Store in localStorage
      let storedIds = JSON.parse(localStorage.getItem('pharma_active_requests') || '[]');
      storedIds.push(data.id);
      localStorage.setItem('pharma_active_requests', JSON.stringify(storedIds));
      activeRequestIds = storedIds;

      // Close modal, show waiting in bottom sheet
      closeSearchModal();

      const mainActions = $('#main-actions');
      const banner = $('#responses-banner');
      if (mainActions) mainActions.style.display = 'none';
      if (banner) banner.style.display = 'flex';

      const listEl = $('#pharmacy-list');
      if (listEl) {
        listEl.innerHTML = `
          <div style="padding: 30px 20px; text-align: center; color: var(--dark-400);">
            <div class="loading-dots" style="justify-content: center; margin-bottom: 16px;">
              <span style="background: var(--green-500)"></span>
              <span style="background: var(--green-500)"></span>
              <span style="background: var(--green-500)"></span>
            </div>
            <div style="font-weight: 500;">Recherche en cours (${connected.length} pharmacie(s) connectée(s))...</div>
            <div style="font-size: 13px; margin-top: 8px;">Les réponses apparaîtront ici en direct. Durée max : 2h.</div>
          </div>`;
      }

      if (window.PGNotify && PGNotify.getPermission() === 'default') {
        PGNotify.requestPermission(true);
      }
      subscribeToResponses();

      // Update map to hide non-responding pharmacies immediately
      updatePharmacies();

    } catch (e) {
      console.error('Search request error:', e);
      showSendError((e && e.message) ? e.message : 'Erreur réseau lors de l\'envoi. Vérifiez votre connexion.', false);
    }
  }

  let responsePollTimer = null;

  async function fetchScopedPatientRequestsAndResponses(storedIds) {
    const sid = localStorage.getItem('pharma_session_id') || sessionStorage.getItem('pharma_session_id') || '';
    if (!window.supabase || !sid || sid.length < 20) return { requests: [], responses: [] };
    if (typeof supabase.rpc === 'function') {
      const { data, error } = await supabase.rpc('patient_get_requests_and_responses', {
        p_session_id: sid,
        p_request_ids: Array.isArray(storedIds) && storedIds.length ? storedIds : null
      });
      if (!error && data) {
        return {
          requests: Array.isArray(data.requests) ? data.requests : [],
          responses: Array.isArray(data.responses) ? data.responses : []
        };
      }
    }
    return { requests: [], responses: [] };
  }

  async function loadActiveRequests() {
    let storedIds = [];
    try {
      const parsed = JSON.parse(localStorage.getItem('pharma_active_requests') || '[]');
      storedIds = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      storedIds = [];
    }
    if (storedIds.length === 0) return;

    try {
      const scoped = await fetchScopedPatientRequestsAndResponses(storedIds);
      const data = scoped.requests;

      const validIds = [];
      const now = new Date();
      (data || []).forEach(req => {
        const created = new Date(req.created_at);
        const expiresAt = req.expires_at ? new Date(req.expires_at) : new Date(created.getTime() + 2 * 3600000);
        if (now < expiresAt) {
          validIds.push(req.id);
        }
      });

      if (validIds.length > 0) {
        activeRequestIds = validIds;
        localStorage.setItem('pharma_active_requests', JSON.stringify(validIds));

        realResponses = (scoped.responses || []).filter(r => validIds.includes(r.request_id));
        
        const mainActions = $('#main-actions');
        const banner = $('#responses-banner');
        if (mainActions) mainActions.style.display = 'none';
        if (banner) banner.style.display = 'flex';
        
        const listEl = $('#pharmacy-list');
        if (listEl && realResponses.length === 0) {
          listEl.innerHTML = `
            <div style="padding: 30px 20px; text-align: center; color: var(--dark-400);">
              <div class="loading-dots" style="justify-content: center; margin-bottom: 16px;">
                <span style="background: var(--green-500)"></span>
                <span style="background: var(--green-500)"></span>
                <span style="background: var(--green-500)"></span>
              </div>
              <div style="font-weight: 500;">Recherche de pharmacies en cours...</div>
              <div style="font-size: 13px; margin-top: 8px;">Vos demandes précédentes sont toujours actives.</div>
            </div>`;
        } else {
          renderPatientResponses();
        }
        
        updatePharmacies(); // Refresh map based on loaded active requests
        
        if (window.PGNotify && PGNotify.getPermission() === 'default') {
          PGNotify.requestPermission(true);
        }
        subscribeToResponses();
      } else {
        localStorage.removeItem('pharma_active_requests');
      }
    } catch (e) {
      console.error('Error loading active requests:', e);
    }
  }

  function responseFingerprint(r) {
    if (!r) return '';
    return JSON.stringify([
      r.id || '',
      r.request_id || '',
      r.pharmacy_id || '',
      r.updated_at || r.created_at || '',
      r.is_reserved ? 1 : 0,
      r.reservation_code || '',
      Number(r.estimated_price || 0),
      r.medicines_status || null,
      r.medicines_prices || null
    ]);
  }

  function mergeIncomingResponses(list) {
    if (!Array.isArray(list) || list.length === 0) return;
    let changed = false;
    let firstNew = null;

    for (let i = 0; i < list.length; i++) {
      const resp = list[i];
      if (!resp) continue;
      const key = resp.id || `${resp.request_id}:${resp.pharmacy_id}`;
      const idx = realResponses.findIndex(r => (r.id && resp.id && r.id === resp.id) || (`${r.request_id}:${r.pharmacy_id}` === key));
      if (idx === -1) {
        realResponses.push(resp);
        changed = true;
        if (!firstNew) firstNew = { resp, key };
      } else {
        const merged = Object.assign({}, realResponses[idx], resp);
        if (responseFingerprint(realResponses[idx]) !== responseFingerprint(merged)) {
          realResponses[idx] = merged;
          changed = true;
        }
      }
    }

    if (!changed) return; // Zéro re-rendu / zéro redessin de carte si rien n'a changé
    renderPatientResponses();
    updatePharmacies();
    if (firstNew) {
      showToast('🔔 Nouvelle réponse d\'une pharmacie !', 'success');
      if (window.PGNotify) {
        const fn = typeof PGNotify.alert === 'function' ? PGNotify.alert : PGNotify.notify;
        fn('💊 Une pharmacie vient de répondre !', {
          body: `${firstNew.resp.pharmacy_name || 'Une pharmacie'} a vérifié la disponibilité de votre ordonnance.`,
          tag: 'pg_resp_' + firstNew.key,
          url: '/index.html',
          sound: 'success'
        });
      }
    }
  }

  function scheduleResponsePoll() {
    if (responsePollTimer) { clearInterval(responsePollTimer); responsePollTimer = null; }
    if (!activeRequestIds.length) return;
    // Ralentir automatiquement le polling à 15s une fois le canal Realtime Broadcast confirmé
    const intervalMs = realtimeSubscribed ? 15000 : 5000;
    responsePollTimer = setInterval(async () => {
      if (document.visibilityState === 'hidden' || !activeRequestIds.length) return;
      try {
        const scoped = await fetchScopedPatientRequestsAndResponses(activeRequestIds);
        mergeIncomingResponses(scoped.responses || []);
      } catch (e) {}
    }, intervalMs);
  }

  function subscribeToResponses() {
    responseChannels.forEach(ch => { try { supabase.removeChannel(ch); } catch (e) {} });
    responseChannels = [];
    realtimeSubscribed = false;
    if (responsePollTimer) { clearInterval(responsePollTimer); responsePollTimer = null; }
    if (!window.supabase || !activeRequestIds.length) return;

    // 1. Diffusion temps réel instantanée via Broadcast scopé (RLS strict v19.0)
    let subscribedCount = 0;
    activeRequestIds.forEach(reqId => {
      const channel = supabase
        .channel(`pg_req_${reqId}`)
        .on('broadcast', { event: 'new_response' }, (evt) => {
          if (evt && evt.payload) mergeIncomingResponses([evt.payload]);
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            subscribedCount++;
            if (!realtimeSubscribed && subscribedCount > 0) {
              realtimeSubscribed = true;
              scheduleResponsePoll();
            }
          } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            subscribedCount = Math.max(0, subscribedCount - 1);
            if (subscribedCount === 0 && realtimeSubscribed) {
              realtimeSubscribed = false;
              scheduleResponsePoll();
            }
          }
        });
      responseChannels.push(channel);
    });

    // 2. Filet de sécurité RPC (5s pendant la connexion, puis 15s dès que Broadcast est actif)
    scheduleResponsePoll();
  }

  // ── Render Patient Responses (Multi-Pharmacy Per-Medicine Reserve — Zéro onclick inline, Zéro fuite session_id) ──
  function renderPatientResponses() {
    const listEl = $('#pharmacy-list');
    if (!listEl || realResponses.length === 0) return;
    bindPharmacyListDelegation();

    // Add confirm reservations button at top (distinct ID from fixed bottom bar to avoid DOM ID collision)
    let confirmBtnHtml = '<div id="confirm-reservations-inline" style="display:none; padding: 12px; background: rgba(16,185,129,0.15); border-radius: 12px; margin-bottom: 16px; text-align: center;">' +
      '<p style="font-size: 13px; color: var(--green-400); margin-bottom: 8px;">Médicaments sélectionnés pour réservation (valable 60 min)</p>' +
      '<button type="button" class="btn btn--primary btn--block" data-action="confirm-all-res">✅ Confirmer les réservations</button></div>';

    // Sort responses: newer requests first, then by creation date of the response
    const userPosNow = Geolocation.getPosition();
    const decoratedResponses = (window.PGPatientPro && typeof PGPatientPro.sortResponses === 'function')
      ? PGPatientPro.sortResponses(realResponses, userPosNow, findPharmacy, { hasInsurance: Boolean(insuranceName) })
      : [...realResponses].sort((a, b) => {
          const aReqIdx = activeRequestIds.indexOf(a.request_id);
          const bReqIdx = activeRequestIds.indexOf(b.request_id);
          if (aReqIdx !== bReqIdx) return bReqIdx - aReqIdx;
          return new Date(b.created_at) - new Date(a.created_at);
        }).map(r => ({ resp: r, meta: null }));

    const comparatorBar = (window.PGPatientPro && typeof PGPatientPro.renderComparatorBar === 'function' && realResponses.length > 0)
      ? PGPatientPro.renderComparatorBar(decoratedResponses.length, realResponses.length)
      : '';

    // Multi-request header bar if more than 1 search request active
    let multiReqBar = '';
    if (activeRequestIds.length > 1) {
      multiReqBar = `<div style="padding: 10px 14px; background: rgba(59,130,246,0.12); border: 1px solid rgba(59,130,246,0.25); border-radius: 10px; margin-bottom: 14px; font-size: 12px; color: #93c5fd; display: flex; justify-content: space-between; align-items: center;">
        <span>📋 <strong>${activeRequestIds.length}</strong> recherches actives</span>
        <button type="button" class="btn btn--sm btn--secondary" data-action="new-search" style="padding: 4px 8px; font-size: 11px;">+ Autre produit</button>
      </div>`;
    }

    listEl.innerHTML = multiReqBar + comparatorBar + confirmBtnHtml + decoratedResponses.map(({ resp, meta }) => {
      const pos = userPosNow;
      let distance = '—';
      const p = findPharmacy(resp.pharmacy_id);
      if (pos && p) {
        distance = parseFloat(Geolocation.haversine(pos.lat, pos.lng, p.lat, p.lng).toFixed(1)) + ' km';
      }
      const scoreBadgeHtml = (meta && window.PGPatientPro && PGPatientPro.renderScoreBadge) ? PGPatientPro.renderScoreBadge(meta) : '';
      const verBadgeHtml = (window.PGAdmin && PGAdmin.verifiedBadge) ? PGAdmin.verifiedBadge('pharmacy', resp.pharmacy_id) : '';

      let medsHtml = '';
      const catalogPrices = (resp.medicines_prices && typeof resp.medicines_prices === 'object') ? resp.medicines_prices : {};
      let computedCatalogTotal = 0;
      if (resp.medicines_status) {
        medsHtml = Object.entries(resp.medicines_status).map(([med, status]) => {
          const isInStock = typeof status === 'string' && status.startsWith('en_stock');
          let badge = '';
          if (status === 'en_stock_assure') badge = '<span style="color:var(--green-500)">✅ En stock assuré</span>';
          else if (status === 'en_stock_non_assure') badge = '<span style="color:var(--gold-500)">⚠️ En stock non assuré</span>';
          else if (status === 'en_stock') badge = '<span style="color:var(--green-500)">✅ En stock</span>';
          else badge = '<span style="color:var(--red-500)">❌ Rupture</span>';

          const unitPrice = isInStock ? Number(catalogPrices[med] || 0) : 0;
          if (unitPrice > 0) computedCatalogTotal += unitPrice;
          const priceTag = unitPrice > 0
            ? `<span style="padding:2px 7px; border-radius:999px; background:rgba(251,191,36,0.14); border:1px solid rgba(251,191,36,0.4); color:#fbbf24; font-size:11px; font-weight:800; white-space:nowrap;">${unitPrice.toLocaleString('fr-FR')} F</span>`
            : '';

          const isAlreadySelected = reservedMedicines[resp.pharmacy_id] && reservedMedicines[resp.pharmacy_id].meds.includes(med);
          const reserveBtn = isInStock
            ? `<button type="button" class="btn btn-sm reserve-med-btn ${isAlreadySelected ? 'reserved' : ''}" data-action="toggle-reserve" data-request-id="${escapeHtml(resp.request_id)}" data-pharmacy-id="${escapeHtml(resp.pharmacy_id)}" data-med="${escapeHtml(med)}" data-pharmacy-name="${escapeHtml(resp.pharmacy_name || '')}" data-pharmacy-phone="${escapeHtml(resp.pharmacy_phone || '')}" data-pharmacy-address="${escapeHtml(resp.pharmacy_address || '')}" ${isAlreadySelected ? 'style="background:var(--green-600);"' : ''}>${isAlreadySelected ? '✅ Réservé' : 'Réserver'}</button>`
            : '';

          return `<div style="display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; font-size: 13px; padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            <span style="font-weight: 500; flex: 1; min-width: 120px;">💊 ${escapeHtml(med)}</span>
            ${priceTag}
            ${badge}
            ${reserveBtn}
          </div>`;
        }).join('');
      }
      const catalogTotal = Number(resp.estimated_price || computedCatalogTotal || 0);
      if (catalogTotal > 0) {
        medsHtml += `<div style="display:flex; justify-content:space-between; align-items:center; padding-top:6px; font-size:12px;">
          <span style="color:#94a3b8;">🏷️ Tarif catalogue officine</span>
          <strong style="color:#fbbf24; font-size:13.5px;">${catalogTotal.toLocaleString('fr-FR')} FCFA</strong>
        </div>`;
      }

      // Confidentialité v21.0 : ne JAMAIS afficher `pharma_session_id` (secret d'accès DMP/consultations) !
      // Afficher uniquement une référence courte publique dérivée de l'UUID de la demande.
      const publicRef = resp.request_id ? ('#' + String(resp.request_id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase()) : '#PG';

      return `
        <div class="pharma-card" data-pharmacy-id="${escapeHtml(resp.pharmacy_id)}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; margin-bottom:12px; cursor:pointer;" role="button" tabindex="0" data-action="detail-pid" data-pid="${escapeHtml(resp.pharmacy_id)}">
            <div>
              <div style="font-weight:700; font-size:16px; color:#fff; margin-bottom:4px; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">${escapeHtml(resp.pharmacy_name || 'Pharmacie')} ${verBadgeHtml}</div>
              ${scoreBadgeHtml}
              <div style="font-size: 11px; color: #10b981; margin: 4px 0 4px; font-weight: 600;">Réf. demande : ${escapeHtml(publicRef)}</div>
              <div style="font-size:13px; color:#94a3b8; display:flex; align-items:center; gap:4px;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
                ${escapeHtml(resp.pharmacy_address || 'Adresse inconnue')}
              </div>
            </div>
            <div style="text-align:right;">
              <div style="font-weight:700; font-size:16px; color:#10b981;">${distance.replace(' km', '')}</div>
              <div style="font-size:12px; color:#64748b;">km</div>
            </div>
          </div>

          <div style="background: rgba(0,0,0,0.2); padding: 12px; border-radius: 8px; margin-bottom: 16px;">
            ${medsHtml}
          </div>

          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            ${resp.pharmacy_phone ? `
              <button type="button" class="pharma-btn btn-call" data-action="call" data-phone="${escapeHtml(resp.pharmacy_phone)}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#ec4899" stroke-width="2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg> Appeler
              </button>
              <button type="button" class="pharma-btn btn-whatsapp" data-action="whatsapp" data-phone="${escapeHtml(resp.pharmacy_phone)}">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="#10b981"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.888-.788-1.489-1.761-1.663-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.5.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.885-9.885 9.885m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg> WhatsApp
              </button>
            ` : ''}
            <button type="button" class="pharma-btn btn-route" data-action="route-pid" data-pid="${escapeHtml(resp.pharmacy_id)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#60a5fa" stroke-width="2"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg> Y aller
            </button>
            <button type="button" class="pharma-btn" data-action="identity" style="background:rgba(59,130,246,0.14); border:1px solid rgba(59,130,246,0.4); color:#93c5fd;" data-pid="${escapeHtml(resp.pharmacy_id || '')}" data-name="${escapeHtml(resp.pharmacy_name || 'Pharmacie')}" data-phone="${escapeHtml(resp.pharmacy_phone || '')}" data-address="${escapeHtml(resp.pharmacy_address || '')}">
              🪪 Identité &amp; GPS
            </button>
          </div>
        </div>
      `;
    }).join('');

    const totalReserved = Object.values(reservedMedicines).reduce((sum, x) => sum + (x.meds ? x.meds.length : 0), 0);
    const confirmInline = $('#confirm-reservations-inline');
    if (confirmInline) confirmInline.style.display = totalReserved > 0 ? 'block' : 'none';
  }

  // ── Persistance locale « Mes réservations » (60 min — survit au rechargement) ──
  function getSavedReservations() {
    try {
      const raw = JSON.parse(localStorage.getItem(SAVED_RESERVATIONS_KEY) || '[]');
      const now = Date.now();
      const active = (Array.isArray(raw) ? raw : []).filter(r => r && r.code && new Date(r.expiresAt).getTime() > now);
      if (active.length !== (Array.isArray(raw) ? raw.length : 0)) {
        localStorage.setItem(SAVED_RESERVATIONS_KEY, JSON.stringify(active));
      }
      return active;
    } catch (e) { return []; }
  }

  function saveConfirmedReservations(items) {
    const existing = getSavedReservations();
    const byKey = new Map(existing.map(r => [`${r.pharmacyId}:${r.code}`, r]));
    (items || []).forEach(it => {
      if (it && it.code) byKey.set(`${it.pharmacyId}:${it.code}`, it);
    });
    const next = Array.from(byKey.values());
    try { localStorage.setItem(SAVED_RESERVATIONS_KEY, JSON.stringify(next)); } catch (e) {}
    renderSavedReservationsBanner();
  }

  function renderSavedReservationsBanner() {
    const el = $('#my-reservations-banner');
    if (!el) return;
    const active = getSavedReservations();
    if (active.length === 0) {
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }
    const minRem = Math.max(1, Math.min(...active.map(r => Math.ceil((new Date(r.expiresAt).getTime() - Date.now()) / 60000))));
    el.style.display = 'block';
    el.innerHTML = `
      <button type="button" data-open-reservations="1" style="width:100%; display:flex; align-items:center; justify-content:space-between; gap:10px; background:linear-gradient(135deg, rgba(16,185,129,0.18), rgba(5,150,105,0.1)); border:1px solid rgba(52,211,153,0.45); border-radius:12px; padding:10px 14px; color:#fff; cursor:pointer; text-align:left;">
        <div>
          <div style="font-size:13px; font-weight:800; color:#34d399;">🎫 Mes réservations actives (${active.length})</div>
          <div style="font-size:11.5px; color:#cbd5e1;">Codes de retrait disponibles · expire dans ${minRem} min</div>
        </div>
        <span style="font-size:12px; font-weight:700; color:#6ee7b7; flex-shrink:0;">Voir →</span>
      </button>
    `;
  }

  function openSavedReservations() {
    const active = getSavedReservations();
    if (active.length === 0) {
      showToast('Aucune réservation active en cours.', 'info');
      renderSavedReservationsBanner();
      return;
    }
    showReservationConfirmation(active, true);
  }

  function openNewSearchWithoutCancel() {
    // Keep active requests and responses intact, open modal for additional search
    selectedMedicines = [];
    insuranceName = null;
    renderMedicineTags();
    showSearchStep(1);
    updateSessionUI();

    const btn = $('#proceed-search-btn');
    if (btn) btn.disabled = true;
    const input = $('#medicine-input');
    if (input) { input.value = ''; input.focus(); }

    const modal = document.getElementById('search-modal');
    if (modal) modal.classList.add('active');
    pushModalHistory('search');
  }

  function toggleReserveMedicine(btnEl) {
    var pharmacyId = btnEl.getAttribute('data-pharmacy-id');
    var reqId = btnEl.getAttribute('data-request-id');
    var med = btnEl.getAttribute('data-med');
    var pharmacyName = btnEl.getAttribute('data-pharmacy-name');
    var pharmacyPhone = btnEl.getAttribute('data-pharmacy-phone');
    var pharmacyAddress = btnEl.getAttribute('data-pharmacy-address');
    if (btnEl.classList.contains('reserved')) {
      btnEl.classList.remove('reserved');
      btnEl.textContent = 'Réserver';
      btnEl.style.background = '';
      if (reservedMedicines[pharmacyId]) {
        reservedMedicines[pharmacyId].meds = reservedMedicines[pharmacyId].meds.filter(function(m) { return m !== med; });
        if (reservedMedicines[pharmacyId].meds.length === 0) delete reservedMedicines[pharmacyId];
      }
    } else {
      btnEl.classList.add('reserved');
      btnEl.textContent = '✅ Réservé';
      btnEl.style.background = 'var(--green-600)';
      if (!reservedMedicines[pharmacyId]) {
        reservedMedicines[pharmacyId] = { meds: [], name: pharmacyName, phone: pharmacyPhone, address: pharmacyAddress, request_id: reqId };
      }
      if (!reservedMedicines[pharmacyId].meds.includes(med)) {
        reservedMedicines[pharmacyId].meds.push(med);
      }
    }
    var confirmInline = $('#confirm-reservations-inline');
    var confirmBarFixed = $('#confirm-reservations-bar');
    var totalReserved = Object.values(reservedMedicines).reduce(function(sum, p) { return sum + p.meds.length; }, 0);
    if (confirmInline) confirmInline.style.display = totalReserved > 0 ? 'block' : 'none';
    if (confirmBarFixed) confirmBarFixed.style.display = totalReserved > 0 ? 'block' : 'none';
  }

  async function confirmAllReservations() {
    if (Object.keys(reservedMedicines).length === 0) { showToast('⚠️ Sélectionnez au moins un médicament', 'error'); return; }
    var phoneInput = $('#phone-input');
    var sessionInfo = (typeof Payment !== 'undefined' && Payment.getSessionInfo) ? Payment.getSessionInfo() : {};
    var rawPatientPhone = (phoneInput && phoneInput.value) || sessionInfo.phone || localStorage.getItem('pharmagarde_client_phone') || '';
    var patientPhone = (typeof Payment !== 'undefined' && Payment.normalizePhone)
      ? (Payment.normalizePhone(rawPatientPhone) || null)
      : (rawPatientPhone || null);
    var sessionId = getPatientSessionId();
    var entries = Object.entries(reservedMedicines);

    // v21.0 : vérifier explicitement `{ data, error }` de chaque RPC — jamais de fausse confirmation en cas d'échec !
    var results = await Promise.all(entries.map(async function(entry) {
      var pid = entry[0];
      var info = entry[1];
      var medStatusMap = {};
      (info.meds || []).forEach(function(m) { medStatusMap[m] = 'reserved'; });
      try {
        if (typeof supabase.rpc !== 'function') {
          return { ok: false, pid: pid, info: info, error: 'Service Supabase indisponible.' };
        }
        var res = await supabase.rpc('patient_create_reservation', {
          p_session_id: sessionId,
          p_request_id: info.request_id,
          p_pharmacy_id: pid,
          p_patient_phone: patientPhone,
          p_medicines: info.meds,
          p_medicines_status: medStatusMap,
          p_reservation_code: null
        });
        if (res && res.error) {
          return { ok: false, pid: pid, info: info, error: res.error.message || 'Échec de réservation' };
        }
        if (!res || !res.data || !res.data.reservation_code) {
          return { ok: false, pid: pid, info: info, error: 'Code de retrait non renvoyé par le serveur.' };
        }
        return {
          ok: true,
          item: {
            pharmacyId: pid,
            name: info.name || 'Pharmacie',
            address: info.address || '',
            phone: info.phone || '',
            meds: info.meds || [],
            code: res.data.reservation_code,
            expiresAt: res.data.expires_at || new Date(Date.now() + 3600000).toISOString(),
            createdAt: res.data.created_at || new Date().toISOString()
          }
        };
      } catch (err) {
        return { ok: false, pid: pid, info: info, error: (err && err.message) || 'Erreur réseau' };
      }
    }));

    var succeeded = results.filter(function(r) { return r.ok; }).map(function(r) { return r.item; });
    var failed = results.filter(function(r) { return !r.ok; });

    if (succeeded.length === 0) {
      showToast('❌ Réservation impossible : ' + (failed[0] ? failed[0].error : 'erreur serveur.'), 'error');
      return;
    }

    if (failed.length > 0) {
      showToast('⚠️ ' + succeeded.length + ' réservation(s) confirmée(s), ' + failed.length + ' échec(s) : ' + failed[0].error, 'info');
    }

    saveConfirmedReservations(succeeded);
    showReservationConfirmation(succeeded, false);
  }

  function showReservationConfirmation(confirmedItems, fromSavedBanner) {
    var confirmInline = $('#confirm-reservations-inline');
    var confirmBarFixed = $('#confirm-reservations-bar');
    if (confirmInline) confirmInline.style.display = 'none';
    if (confirmBarFixed) confirmBarFixed.style.display = 'none';

    var items = Array.isArray(confirmedItems) ? confirmedItems : getSavedReservations();
    if (!items.length) return;

    // Zéro `onclick="..."` inline (corrige la faille XSS sur `data.phone` / `pid` !)
    var confirmHtml = items.map(function(data) {
      var pid = data.pharmacyId || '';
      var code = escapeHtml(data.code || 'PG-????');
      var expiresIso = escapeHtml(data.expiresAt || new Date(Date.now() + 3600000).toISOString());
      var remMin = Math.max(0, Math.ceil((new Date(data.expiresAt || Date.now() + 3600000).getTime() - Date.now()) / 60000));
      var medsHtml = (data.meds || []).map(function(m) { return '<div style="padding:4px 0;font-size:13px;">💊 ' + escapeHtml(m) + '</div>'; }).join('');
      var phoneBtn = data.phone ? '<button type="button" class="btn btn-call" data-action="call" data-phone="' + escapeHtml(data.phone) + '">📞 Appeler</button>' : '';
      var waBtn = data.phone ? '<button type="button" class="btn btn-whatsapp" data-action="whatsapp" data-phone="' + escapeHtml(data.phone) + '">💬 WhatsApp</button>' : '';
      return '<div style="background:var(--dark-800);border:1px solid var(--color-border);border-radius:12px;padding:16px;margin-bottom:12px;">' +
        '<div style="font-weight:700;font-size:16px;margin-bottom:8px;">✚ ' + escapeHtml(data.name || 'Pharmacie') + '</div>' +
        '<div style="font-size:13px;color:var(--dark-300);margin-bottom:8px;">📍 ' + escapeHtml(data.address || '') + '</div>' +
        '<div style="background:linear-gradient(135deg, rgba(5,150,105,0.15), rgba(16,185,129,0.1));border:2px dashed #10b981;border-radius:12px;padding:16px;margin-bottom:12px;text-align:center;">' +
          '<div style="font-size:11px;color:var(--dark-400);text-transform:uppercase;letter-spacing:1px;margin-bottom:4px;">Code de retrait officiel</div>' +
          '<div style="font-size:28px;font-weight:800;color:#10b981;letter-spacing:4px;font-family:monospace;">' + code + '</div>' +
          '<div style="font-size:12px;color:var(--dark-400);margin-top:6px;">Présentez ce code à la pharmacie</div>' +
        '</div>' +
        '<div style="background:rgba(0,0,0,0.2);padding:10px;border-radius:8px;margin-bottom:12px;">' + medsHtml + '</div>' +
        '<div class="reservation-confirm-timer" data-expires="' + expiresIso + '" style="color:var(--gold-500);font-size:13px;margin-bottom:12px;">⏱️ ' + (remMin > 0 ? ('Expire dans <strong>' + remMin + ' min</strong>') : '<strong style="color:var(--red-400)">Expirée</strong>') + '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;">' + (pid ? '<button type="button" class="btn" data-action="chat-res" data-pid="' + escapeHtml(pid) + '" data-pname="' + escapeHtml(data.name || 'Pharmacie') + '" data-code="' + code + '" style="background:rgba(16,185,129,0.18);color:#34d399;border:1px solid rgba(16,185,129,0.5);font-weight:800;">💬 Chat Pharmacie (Anonyme)</button>' : '') + phoneBtn + waBtn + '<button type="button" class="btn btn-route" data-action="route-pid" data-pid="' + escapeHtml(pid) + '">🗺️ Y aller</button></div></div>';
    }).join('');

    var listEl = $('#pharmacy-list');
    if (listEl) {
      bindPharmacyListDelegation();
      var footerBtn = fromSavedBanner
        ? '<button type="button" class="btn btn-outline btn-block" style="margin-top:16px;" data-action="close-saved-res">← Retour à la liste des pharmacies</button>'
        : '<button type="button" class="btn btn-outline btn-block" style="margin-top:16px;" data-action="reset-after-res">🔍 Nouvelle recherche</button>';
      listEl.innerHTML = '<div style="padding:16px;"><div style="text-align:center;margin-bottom:20px;"><span style="font-size:28px;">🎉</span><h3 style="margin:8px 0 4px;">Vos réservations</h3><p style="font-size:13px;color:var(--dark-400);">Codes conservés sur cet appareil pendant 60 min.</p></div>' + confirmHtml + footerBtn + '</div>';
    }
    if (!fromSavedBanner) showToast('✅ Réservations confirmées !', 'success');
    if (reservationInterval) clearInterval(reservationInterval);
    reservationInterval = setInterval(function() {
      document.querySelectorAll('.reservation-confirm-timer[data-expires]').forEach(function(el) {
        var rem = Math.max(0, Math.ceil((new Date(el.getAttribute('data-expires')) - new Date()) / 60000));
        el.innerHTML = rem > 0 ? '⏱️ Expire dans <strong>' + rem + ' min</strong>' : '⏱️ <strong style="color:var(--red-400)">Expirée</strong>';
      });
      renderSavedReservationsBanner();
    }, 30000);
  }

  function resetAfterReservation() {
    if (reservationInterval) clearInterval(reservationInterval);
    if (responsePollTimer) { clearInterval(responsePollTimer); responsePollTimer = null; }
    reservedMedicines = {};
    realResponses = [];
    activeRequestIds = [];
    realtimeSubscribed = false;
    try { localStorage.removeItem('pharma_active_requests'); } catch (e) {}
    responseChannels.forEach(ch => { try { supabase.removeChannel(ch); } catch (e) {} });
    responseChannels = [];
    var mainActions = $('#main-actions');
    var banner = $('#responses-banner');
    var confirmBarFixed = $('#confirm-reservations-bar');
    if (mainActions) mainActions.style.display = '';
    if (banner) banner.style.display = 'none';
    if (confirmBarFixed) confirmBarFixed.style.display = 'none';
    renderSavedReservationsBanner();
    updatePharmacies();
    resetSearch();
  }

  function resetSearch() {
    selectedMedicines = [];
    insuranceName = null;
    renderMedicineTags();
    showSearchStep(1);
    updateSessionUI();
    
    const btn = $('#proceed-search-btn');
    if (btn) btn.disabled = true;
    
    const info = $('#search-cost');
    if (info) info.classList.remove('visible');
    
    const input = $('#medicine-input');
    if (input) {
      input.value = '';
      input.focus();
    }
  }

  // ── OCR Modal ──────────────────────────────────────────
  function setupOCRModal() {
    const backdrop = $('#ocr-backdrop');
    const closeBtn = $('#close-ocr-modal');
    const btnCamera = $('#ocr-btn-camera');
    const btnGallery = $('#ocr-btn-gallery');
    const inputCamera = $('#ocr-input-camera');
    const inputGallery = $('#ocr-input-gallery');

    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeOCRModal();
      });
    }
    if (closeBtn) closeBtn.addEventListener('click', () => closeOCRModal());

    if (btnCamera && inputCamera) {
      btnCamera.addEventListener('click', () => inputCamera.click());
      inputCamera.addEventListener('change', handleOCRFile);
    }

    if (btnGallery && inputGallery) {
      btnGallery.addEventListener('click', () => inputGallery.click());
      inputGallery.addEventListener('change', handleOCRFile);
    }
  }

  function openOCRModal() {
    const modal = $('#ocr-modal');
    if (modal) {
      modal.classList.add('active');
      modal.style.display = 'flex';
      pushModalHistory('ocr');
    }
  }

  function closeOCRModal(fromPopState) {
    const modal = $('#ocr-modal');
    if (modal) {
      modal.classList.remove('active');
      modal.style.display = 'none';
    }
    if (!fromPopState) removeModalFromStack('ocr');
  }

  // Distance de Levenshtein bornée (tolérance fautes OCR <= 1 caractère sur mots >= 5 car.)
  function levenshtein(a, b) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 1) return 2;
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    const curr = new Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      curr[0] = i;
      let rowMin = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
        if (curr[j] < rowMin) rowMin = curr[j];
      }
      if (rowMin > 1) return 2;
      for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }
    return prev[b.length];
  }

  // Extraction OCR précise : mots entiers + alias DCI/marques + tolérance faute OCR (<= 1)
  function extractMedicinesFromOcrText(rawText) {
    const normalized = normalizeMedKey(rawText);
    if (!normalized) return [];
    const tokens = Array.from(new Set(
      normalized.split(/[^a-z0-9]+/).filter(t => t.length >= 4)
    ));
    const candidates = new Map(); // normKey -> displayName
    const addCandidate = (label) => {
      const k = normalizeMedKey(label);
      if (k && !candidates.has(k)) candidates.set(k, label);
    };

    const aliases = (typeof MEDICINE_ALIASES !== 'undefined' && MEDICINE_ALIASES) ? MEDICINE_ALIASES : {};
    const aliasKeys = Object.keys(aliases);
    const catalog = getMedicineCatalog();

    for (const token of tokens) {
      // 1. Alias commerciaux / DCI exacts ou tolérance 1 faute (mots >= 5 car.)
      for (const ak of aliasKeys) {
        if (token === ak || (token.length >= 5 && ak.length >= 5 && levenshtein(token, ak) <= 1)) {
          (aliases[ak] || []).forEach(addCandidate);
        }
      }
      // 2. Catalogue complet (mot principal >= 4 car. en correspondance mot entier ou Levenshtein <= 1)
      for (const med of catalog) {
        const medWords = normalizeMedKey(med).split(/[^a-z0-9]+/).filter(w => w.length >= 4);
        const primary = medWords[0];
        if (!primary) continue;
        if (token === primary || (token.length >= 5 && primary.length >= 5 && levenshtein(token, primary) <= 1)) {
          addCandidate(med);
        }
      }
    }

    return Array.from(candidates.values()).slice(0, 15);
  }

  // Chargement différé du moteur OCR (≈ 60 Ko + modèle) : uniquement lors du 1er scan
  let tesseractPromise = null;
  function loadTesseract() {
    if (typeof Tesseract !== 'undefined') return Promise.resolve();
    if (!tesseractPromise) {
      tesseractPromise = new Promise((resolve) => {
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
        s.integrity = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';
        s.crossOrigin = 'anonymous';
        s.onload = () => resolve();
        s.onerror = () => { tesseractPromise = null; resolve(); };
        document.head.appendChild(s);
      });
    }
    return tesseractPromise;
  }

  async function handleOCRFile(e) {
    const file = e.target.files[0];
    if (!file) return;
    try { e.target.value = ''; } catch (_e) {}

    closeOCRModal();
    showToast('📸 Chargement et analyse de l\'ordonnance...', 'info');

    try {
      await loadTesseract();
      if (typeof Tesseract !== 'undefined') {
        let lastBucket = -1;
        let lastToastAt = 0;
        const result = await Tesseract.recognize(file, 'fra', {
          logger: (m) => {
            if (m.status === 'recognizing text') {
              const bucket = Math.floor((Number(m.progress || 0) * 100) / 25) * 25;
              const now = Date.now();
              // Limiter les notifications aux paliers 25% (au plus toutes les 800ms)
              if (bucket > lastBucket && (now - lastToastAt > 800 || bucket === 100)) {
                lastBucket = bucket;
                lastToastAt = now;
                showToast(`📸 Analyse de l'ordonnance... ${bucket}%`, 'info');
              }
            }
          }
        });

        const text = (result && result.data && result.data.text) ? result.data.text : '';
        openSearchModal();

        const candidates = extractMedicinesFromOcrText(text);
        const reviewBox = $('#ocr-review-box');
        if (candidates.length > 0 && reviewBox) {
          reviewBox.classList.remove('hidden');
          reviewBox.innerHTML = `
            <div style="background:rgba(16,185,129,0.1); border:1px solid rgba(52,211,153,0.4); border-radius:12px; padding:12px; text-align:left;">
              <div style="font-size:13px; font-weight:800; color:#34d399; margin-bottom:6px;">
                📋 Médicaments détectés sur l'ordonnance (${candidates.length})
              </div>
              <p style="font-size:11.5px; color:#cbd5e1; margin:0 0 10px;">Cochez uniquement les produits exacts à rechercher :</p>
              <div style="display:flex; flex-direction:column; gap:6px; max-height:170px; overflow-y:auto; margin-bottom:10px;">
                ${candidates.map((med, i) => `
                  <label style="display:flex; align-items:center; gap:8px; font-size:13px; color:#f1f5f9; cursor:pointer; padding:4px 6px; border-radius:8px; background:rgba(255,255,255,0.04);">
                    <input type="checkbox" value="${escapeHtml(med)}" checked style="accent-color:#10b981; width:16px; height:16px;">
                    <span>💊 ${escapeHtml(med)}</span>
                  </label>
                `).join('')}
              </div>
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn btn--primary btn--sm" data-ocr-action="confirm" style="flex:1;">✅ Ajouter les médicaments cochés</button>
                <button type="button" class="btn btn--secondary btn--sm" data-ocr-action="dismiss">Ignorer</button>
              </div>
            </div>
          `;
          showToast(`📋 ${candidates.length} médicament(s) proposé(s) — vérifiez avant d'ajouter.`, 'success');
        } else {
          showToast('⚠️ Aucun médicament reconnu avec certitude. Saisissez-les manuellement.', 'info');
        }
      }
    } catch (error) {
      console.error('OCR error:', error);
      showToast('❌ Erreur lors de l\'analyse. Saisissez manuellement.', 'error');
      openSearchModal();
    }
  }

  // ── Legal / Privacy Policy Modal ───────────────────────
  function openLegalModal() {
    const modal = $('#legal-modal');
    if (modal) {
      modal.classList.add('active');
      pushModalHistory('legal');
    }
  }

  function closeLegalModal(fromPopState) {
    const modal = $('#legal-modal');
    if (modal) modal.classList.remove('active');
    if (!fromPopState) removeModalFromStack('legal');
  }

  // ── Detail Modal ───────────────────────────────────────
  function openDetail(pharmacy) {
    if (!pharmacy) return;

    const modal = $('#detail-modal');
    if (!modal) return;

    const nameEl = $('#detail-name');
    const addressEl = $('#detail-address');
    const distanceEl = $('#detail-distance');
    const ratingEl = $('#detail-rating');
    const statusEl = $('#detail-status-text');
    const hoursEl = $('#detail-hours');
    const badgeEl = $('#detail-badge');

    if (nameEl) nameEl.textContent = pharmacy.name;
    if (addressEl) addressEl.textContent = pharmacy.address;
    if (distanceEl) distanceEl.textContent = pharmacy.distance || '—';
    if (ratingEl) ratingEl.textContent = pharmacy.rating || '—';
    if (hoursEl) hoursEl.textContent = pharmacy.hours || 'Non renseignés';

    if (statusEl) {
      if (pharmacy.isOnDuty) {
        statusEl.textContent = 'Garde';
        statusEl.style.color = 'var(--gold-400)';
      } else if (pharmacy.isOpen === true) {
        statusEl.textContent = 'Ouvert';
        statusEl.style.color = 'var(--green-400)';
      } else if (pharmacy.isOpen === false) {
        statusEl.textContent = 'Fermé';
        statusEl.style.color = '#f87171';
      } else {
        statusEl.textContent = 'Non vérifié';
        statusEl.style.color = '#94a3b8';
      }
    }

    if (badgeEl) {
      if (pharmacy.isOnDuty) {
        badgeEl.innerHTML = '<span class="badge badge--amber">🌙 De garde</span>';
      } else if (pharmacy.isOpen === true) {
        badgeEl.innerHTML = '<span class="badge badge--emerald">Ouvert</span>';
      } else if (pharmacy.isOpen === false) {
        badgeEl.innerHTML = '<span class="badge badge--red">Fermé</span>';
      } else {
        badgeEl.innerHTML = '<span class="badge" style="background:rgba(148,163,184,0.18);color:#cbd5e1;">🕒 Horaires non vérifiés</span>';
      }
    }

    // Bind action buttons
    const callBtn = $('#detail-call');
    const whatsappBtn = $('#detail-whatsapp');
    const routeBtn = $('#detail-route');

    if (callBtn) {
      callBtn.onclick = () => callPharmacy(pharmacy.phone);
    }
    if (whatsappBtn) {
      whatsappBtn.onclick = () => openWhatsApp(pharmacy.whatsapp || pharmacy.phone);
    }
    if (routeBtn) {
      routeBtn.onclick = () => {
        closeDetail();
        getRoute(pharmacy.lat, pharmacy.lng, pharmacy.name);
      };
    }

    modal.classList.add('active');
    if (leafletMap && pharmacy.lat) {
      leafletMap.setView([pharmacy.lat, pharmacy.lng], 15);
    }
    pushModalHistory('detail');
  }

  function closeDetail(fromPopState) {
    const modal = $('#detail-modal');
    if (modal) modal.classList.remove('active');
    if (!fromPopState) removeModalFromStack('detail');
  }

  // ── Actions ────────────────────────────────────────────
  function callPharmacy(phone) {
    // Sécurité : seuls les chiffres et le « + » sont conservés (pas d'injection d'URI)
    const clean = String(phone || '').replace(/[^\d+]/g, '');
    if (clean) {
      window.open(`tel:${clean}`, '_self');
    } else {
      showToast('Numéro de téléphone non renseigné pour cette officine.', 'info');
    }
  }

  function openWhatsApp(number) {
    let digits = String(number || '').replace(/\D/g, '');
    if (digits.length === 9) digits = '237' + digits; // numéros camerounais saisis sans indicatif
    if (digits) {
      window.open(`https://wa.me/${digits}`, '_blank', 'noopener');
    } else {
      showToast('Numéro WhatsApp non renseigné pour cette officine.', 'info');
    }
  }

  async function getRoute(lat, lng, pharmName) {
    const pos = Geolocation.getPosition();
    if (!pos || !pos.lat || !pos.lng) {
      showToast('Veuillez d\'abord détecter votre position.', 'error');
      return;
    }

    const userLat = pos.lat;
    const userLng = pos.lng;

    if (!leafletMap) {
      const url = `https://www.google.com/maps/dir/?api=1&origin=${userLat},${userLng}&destination=${lat},${lng}&travelmode=driving`;
      window.open(url, '_blank');
      return;
    }

    // Identify pharmacy name if not provided
    if (!pharmName) {
      const found = (pharmaciesInRadius && pharmaciesInRadius.length > 0)
        ? pharmaciesInRadius.find(p => Math.abs(p.lat - lat) < 0.0001 && Math.abs(p.lng - lng) < 0.0001)
        : null;
      pharmName = found ? found.name : 'Pharmacie';
    }

    clearRoute();
    showToast('Calcul de l\'itinéraire...', 'info');

    // On mobile, collapse bottom sheet so map path is clearly visible
    const bottomSheet = document.getElementById('bottom-sheet');
    if (bottomSheet) {
      bottomSheet.classList.add('collapsed');
      bottomSheet.classList.remove('expanded');
    }

    let routeCoords = null;
    let distKm = null;
    let durationMin = null;

    try {
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${userLng},${userLat};${lng},${lat}?overview=full&geometries=geojson`;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const osrmTimer = ctrl ? setTimeout(() => ctrl.abort(), 7000) : null;
      const resp = await fetch(osrmUrl, ctrl ? { signal: ctrl.signal } : undefined);
      if (osrmTimer) clearTimeout(osrmTimer);
      const data = await resp.json();

      if (data && data.routes && data.routes.length > 0) {
        const route = data.routes[0];
        routeCoords = route.geometry.coordinates.map(c => [c[1], c[0]]);
        distKm = (route.distance / 1000).toFixed(1);
        durationMin = Math.round(route.duration / 60) || 1;
      }
    } catch (e) {
      console.warn('OSRM routing fetch failed, falling back to direct line', e);
    }

    // Fallback direct path if OSRM is offline or no route returned
    if (!routeCoords || routeCoords.length === 0) {
      routeCoords = [[userLat, userLng], [lat, lng]];
      distKm = Geolocation.haversine(userLat, userLng, lat, lng).toFixed(1);
      durationMin = Math.max(1, Math.round((parseFloat(distKm) / 30) * 60)); // ~30 km/h avg city speed
    }

    // 1. Outer glow for premium aesthetics (halo bleu nuit)
    const routeOutline = L.polyline(routeCoords, {
      color: '#1e3a8a',
      weight: 9,
      opacity: 0.55,
      lineCap: 'round',
      lineJoin: 'round'
    });

    // 2. Main vibrant road polyline (bleu lumineux)
    const routeLine = L.polyline(routeCoords, {
      color: '#3b82f6',
      weight: 5,
      opacity: 0.95,
      lineCap: 'round',
      lineJoin: 'round',
      dashArray: (routeCoords.length === 2) ? '8, 8' : undefined
    });

    // 3. Destination target marker (cible vert lumineux)
    const destIcon = L.divIcon({
      className: 'dest-marker-pulse',
      html: '<div style="width:32px;height:32px;background:#10b981;border:3px solid #ffffff;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;box-shadow:0 0 16px rgba(16,185,129,0.85);cursor:pointer;">🎯</div>',
      iconSize: [32, 32],
      iconAnchor: [16, 16]
    });
    const destMarker = L.marker([lat, lng], { icon: destIcon });

    routeLayer = L.featureGroup([routeOutline, routeLine, destMarker]).addTo(leafletMap);
    leafletMap.fitBounds(routeLayer.getBounds(), { padding: [60, 60], maxZoom: 16 });

    // Show floating route banner on top of the map
    showRouteBanner(pharmName, distKm, durationMin, lat, lng, userLat, userLng);
    showToast(`🗺️ Itinéraire tracé : ${distKm} km (~${durationMin} min)`, 'success');
  }

  function clearRoute() {
    if (routeLayer && leafletMap) {
      try { leafletMap.removeLayer(routeLayer); } catch (e) {}
      routeLayer = null;
    }
    const banner = document.getElementById('client-route-banner');
    if (banner) banner.remove();
  }

  function showRouteBanner(pharmName, distKm, durationMin, lat, lng, userLat, userLng) {
    let banner = document.getElementById('client-route-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'client-route-banner';
      banner.className = 'client-route-card';
      document.body.appendChild(banner);
    }

    const gmapsUrl = `https://www.google.com/maps/dir/?api=1&origin=${userLat},${userLng}&destination=${lat},${lng}&travelmode=driving`;

    banner.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px;">
        <div style="display: flex; align-items: center; gap: 8px; min-width: 0;">
          <span style="font-size: 22px; flex-shrink: 0;">🗺️</span>
          <div style="min-width: 0;">
            <div style="font-weight: 800; font-size: 14px; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(pharmName)}</div>
            <div style="font-size: 12px; color: var(--emerald-400); font-weight: 700;">
              <span>📍 ${escapeHtml(distKm)} km</span> • <span>⏱️ ~${escapeHtml(durationMin)} min</span>
            </div>
          </div>
        </div>
        <button type="button" class="btn btn--icon" data-route-close="1" title="Fermer l'itinéraire" aria-label="Fermer l'itinéraire" style="width: 28px; height: 28px; padding: 0; flex-shrink: 0; color: #94a3b8; font-size: 16px; background: rgba(255,255,255,0.08); border-radius: 50%;">✕</button>
      </div>
      <div style="display: flex; gap: 8px;">
        <a href="${escapeHtml(gmapsUrl)}" target="_blank" rel="noopener" class="btn btn--primary btn--sm" style="flex: 1; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; padding: 8px 12px; font-weight: 700; border-radius: 10px;">
          <span>🧭</span> <span>Guidage GPS (Google Maps)</span>
        </a>
        <button type="button" class="btn btn--secondary btn--sm" data-route-close="1" style="font-size: 12px; padding: 8px 12px; border-radius: 10px;">
          Effacer
        </button>
      </div>
    `;
    if (!banner._pgBound) {
      banner._pgBound = true;
      banner.addEventListener('click', (e) => {
        if (e.target.closest('[data-route-close]')) clearRoute();
      });
    }
    banner.style.display = 'block';
  }

  function findPharmacy(id) {
    const key = String(id);
    return pharmaciesInRadius.find(p => String(p.id) === key) || null;
  }

  // ── Navigation & Historique Modales (Bouton Retour Android / PWA) ──
  function pushModalHistory(modalName) {
    if (!modalName || modalStack[modalStack.length - 1] === modalName) return;
    modalStack.push(modalName);
    try {
      if (window.history && typeof window.history.pushState === 'function') {
        window.history.pushState({ pgModal: modalName }, '');
      }
    } catch (e) {}
  }

  function removeModalFromStack(modalName) {
    const idx = modalStack.lastIndexOf(modalName);
    if (idx !== -1) modalStack.splice(idx, 1);
  }

  function handlePopState() {
    if (handlingPopState || modalStack.length === 0) return;
    handlingPopState = true;
    const top = modalStack.pop();
    try {
      if (top === 'search') closeSearchModal(true);
      else if (top === 'detail') closeDetail(true);
      else if (top === 'ocr') closeOCRModal(true);
      else if (top === 'legal') closeLegalModal(true);
    } finally {
      handlingPopState = false;
    }
  }

  function goHome() {
    modalStack = [];
    closeSearchModal(true);
    closeDetail(true);
    closeOCRModal(true);
    closeLegalModal(true);

    // Revenir à l'onglet Pharmacies et réafficher tous les acteurs sur la carte
    if (window.PGPatientCare && typeof PGPatientCare.switchMode === 'function') {
      PGPatientCare.switchMode('pharmacies');
    }
    setMapActorFilter('all');
    recenterOnUser();
    clearRoute();

    const sheet = $('#bottom-sheet');
    if (sheet) sheet.classList.remove('collapsed');

    showToast('🏠 Carte recentrée', 'success');
  }

  // ── Bottom Sheet ───────────────────────────────────────
  function setupBottomSheet() {
    const sheet = document.getElementById('bottom-sheet');
    const handle = $('#sheet-handle');
    if (!sheet || !handle) return;

    let startY, startTranslate, isDragging = false;

    function onTouchStart(e) {
      isDragging = true;
      startY = e.touches ? e.touches[0].clientY : e.clientY;
      const transform = getComputedStyle(sheet).transform;
      startTranslate = transform !== 'none' ? parseInt(new DOMMatrix(transform).m42) : 0;
      sheet.style.transition = 'none';
    }

    function onTouchMove(e) {
      if (!isDragging) return;
      const currentY = e.touches ? e.touches[0].clientY : e.clientY;
      const delta = currentY - startY;
      if (delta > 0) { // Only allow dragging down
        sheet.style.transform = `translateY(${delta}px)`;
      }
    }

    function onTouchEnd(e) {
      if (!isDragging) return;
      isDragging = false;
      sheet.style.transition = '';
      
      const currentY = e.changedTouches ? e.changedTouches[0].clientY : e.clientY;
      const delta = currentY - startY;
      
      if (delta > 80) {
        sheet.classList.add('collapsed');
      } else {
        sheet.classList.remove('collapsed');
      }
      sheet.style.transform = '';
    }

    handle.addEventListener('touchstart', onTouchStart, { passive: true });
    handle.addEventListener('touchmove', onTouchMove, { passive: true });
    handle.addEventListener('touchend', onTouchEnd);

    // Mouse events for desktop
    handle.addEventListener('mousedown', onTouchStart);
    window.addEventListener('mousemove', onTouchMove);
    window.addEventListener('mouseup', onTouchEnd);

    // Click to toggle
    handle.addEventListener('click', () => {
      sheet.classList.toggle('expanded');
      const arrow = document.getElementById('sheet-arrow-icon');
      if (arrow) {
        if (sheet.classList.contains('expanded')) {
          arrow.innerHTML = '<polyline points="6 9 12 15 18 9"/>'; // Down
        } else {
          arrow.innerHTML = '<polyline points="18 15 12 9 6 15"/>'; // Up
        }
      }
    });
  }

  // ── Toast ──────────────────────────────────────────────
  function showToast(message, type) {
    type = type || 'success';
    const toast = document.getElementById('toast');
    const msgEl = document.getElementById('toast-message');
    if (!toast || !msgEl) return;
    
    // Remove old classes
    toast.className = 'toast toast--' + type;
    msgEl.textContent = (window.I18n && typeof I18n.translateText === 'function') ? I18n.translateText(String(message || '')) : message;
    toast.classList.add('show');
    
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('show'), 3500);
  
  }

  // ── Public API ─────────────────────────────────────────
  const publicApi = {
    openDetail,
    callPharmacy,
    openWhatsApp,
    getRoute,
    getRouteToPharmacy,
    clearRoute,
    findPharmacy,
    addMedicine,
    removeMedicine,
    showToast,
    toggleReserveMedicine,
    confirmAllReservations,
    resetAfterReservation,
    openNewSearchWithoutCancel,
    openSavedReservations,
    extractMedicinesFromOcrText,
    updateSessionUI,
    renderPatientResponses,
    getMap: () => leafletMap,
    getRadius: () => currentRadius,
    setMapActorFilter,
    focusActorOnMap,
    setRadiusManual,
    refreshFacilityMarkers: addFacilityMarkersOnMap,
    getLoadedHealthActors: () => ({
      pharmacies: pharmaciesInRadius.slice(),
      labs: labsInRadius.slice(),
      hospitals: hospitalsInRadius.slice(),
      allPharmacies: loadedAllPharmacies.slice(),
      allLabs: loadedAllLabs.slice(),
      allHospitals: loadedAllHospitals.slice(),
      radius: currentRadius,
      autoRadius: autoRadiusMode
    }),
  };

  // ── Start ──────────────────────────────────────────────
  document.addEventListener('DOMContentLoaded', () => { init(); });

  return publicApi;
})();

window.App = App;
