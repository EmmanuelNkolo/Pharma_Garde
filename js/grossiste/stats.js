/**
 * Pharma-Garde v26.0 — Espace Grossiste : Statistiques Réelles, Radar Réseau & Exports
 * • Zéro chiffre fictif (zéro [420, 580...], zéro 96%, zéro || 1 / || 4)
 * • Zéro pharmacie ou délégué fictif : charge les vraies officines Supabase & RPC
 *   `get_verified_delegates_directory`
 * • Lazy-loading Leaflet, Chart.js, html2pdf & PGReports
 * • 100 % délégation `data-gstat-action` (zéro onclick + zéro encodeURIComponent(JSON.stringify))
 * Expose : window.GrossisteStats
 */
(function (window) {
  'use strict';

  let networkMap = null;
  let networkMarkersLayer = null;
  let radiusCircleLayer = null;
  let currentRadiusKm = 15;
  let currentHubCity = 'auto';
  let currentStatusFilter = 'all';
  let currentSearchQuery = '';
  let customGpsCenter = null;
  let lastWholesalerRef = null;
  let loadedPharmacies = [];
  let loadedDelegates = [];
  let networkLoadedOnce = false;
  let delegatedBound = false;

  const CITY_HUBS = window.CAMEROON_DEPARTMENT_HUBS || {
    'Douala': { lat: 4.0511, lng: 9.7085, dept: 'Wouri', region: 'Littoral', label: 'Douala (Wouri)' },
    'Yaoundé': { lat: 3.8480, lng: 11.5021, dept: 'Mfoundi', region: 'Centre', label: 'Yaoundé (Mfoundi)' },
    'Bafoussam': { lat: 5.4778, lng: 10.4176, dept: 'Mifi', region: 'Ouest', label: 'Bafoussam (Mifi)' }
  };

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

  function haversineKm(lat1, lon1, lat2, lon2) {
    if (window.PGProGeo && typeof window.PGProGeo.haversineKm === 'function') {
      return window.PGProGeo.haversineKm(lat1, lon1, lat2, lon2);
    }
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
  }

  function lookupHub(cityName) {
    if (!cityName) return null;
    if (window.PGProGeo && typeof window.PGProGeo.lookupCityHub === 'function') {
      const h = window.PGProGeo.lookupCityHub(cityName);
      if (h) return { lat: h.lat, lng: h.lng, label: `${h.city} (${h.department})` };
    }
    if (CITY_HUBS[cityName]) return CITY_HUBS[cityName];
    return null;
  }

  function getHubCenter(currentWholesaler) {
    if (customGpsCenter && Number.isFinite(customGpsCenter.lat) && Number.isFinite(customGpsCenter.lng)) {
      return customGpsCenter;
    }
    if (currentHubCity !== 'auto') {
      const found = lookupHub(currentHubCity);
      if (found) return found;
    }
    const ws = currentWholesaler || lastWholesalerRef || (window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler && window.GrossisteApp.getCurrentWholesaler());
    if (ws && Number.isFinite(Number(ws.lat)) && Number.isFinite(Number(ws.lng))) {
      return { lat: Number(ws.lat), lng: Number(ws.lng), label: ws.company_name || ws.city || 'Siège Grossiste' };
    }
    if (ws && ws.city) {
      const foundWs = lookupHub(ws.city);
      if (foundWs) return foundWs;
    }
    return { lat: 4.0511, lng: 9.7085, label: 'Douala (Wouri)' };
  }

  function resetState() {
    if (window.PGCharts && typeof window.PGCharts.destroyChart === 'function') {
      window.PGCharts.destroyChart('grossiste-chart-revenue');
      window.PGCharts.destroyChart('grossiste-chart-status');
      window.PGCharts.destroyChart('grossiste-chart-top-products');
    }
    if (networkMap) {
      try { networkMap.remove(); } catch (e) {}
      networkMap = null;
      networkMarkersLayer = null;
      radiusCircleLayer = null;
    }
    loadedPharmacies = [];
    loadedDelegates = [];
    networkLoadedOnce = false;
    lastWholesalerRef = null;
    customGpsCenter = null;

    const clearHtml = (id) => { const el = document.getElementById(id); if (el) el.innerHTML = ''; };
    clearHtml('grossiste-partner-pharmacies-list');
    clearHtml('grossiste-partner-delegates-list');
  }

  function setChartEmptyState(canvasId, message) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !canvas.parentElement) return;
    const parent = canvas.parentElement;
    let msgEl = parent.querySelector('.chart-empty-msg');
    if (message) {
      if (window.PGCharts && typeof window.PGCharts.destroyChart === 'function') {
        window.PGCharts.destroyChart(canvasId);
      }
      canvas.style.display = 'none';
      if (!msgEl) {
        msgEl = document.createElement('div');
        msgEl.className = 'chart-empty-msg';
        msgEl.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:16px;color:#cbd5e1;font-size:12.5px;line-height:1.5;';
        parent.appendChild(msgEl);
      }
      msgEl.textContent = message;
      msgEl.style.display = 'flex';
    } else {
      canvas.style.display = 'block';
      if (msgEl) msgEl.style.display = 'none';
    }
  }

  async function renderAnalytics() {
    const orders = window.GrossisteOrders ? window.GrossisteOrders.getOrders() : [];
    const catalog = window.GrossisteCatalog ? window.GrossisteCatalog.getCatalog() : [];

    const validOrders = orders.filter((o) => o.status !== 'cancelled' && o.status !== 'rejected');
    const totalRevenue = validOrders.reduce((sum, o) => sum + (Number(o.total_amount) || 0), 0);
    const fulfilledCount = orders.filter((o) => o.status === 'delivered' || o.status === 'shipped' || o.status === 'confirmed').length;
    const serviceRateText = orders.length > 0 ? `${Math.round((fulfilledCount / orders.length) * 100)}%` : '—';
    const inStockRefs = catalog.filter((c) => Number(c.stock_quantity) > 0).length;

    const setEl = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
    setEl('gkpi-revenue', `${totalRevenue.toLocaleString('fr-FR')} F`);
    setEl('gkpi-orders', String(orders.length));
    setEl('gkpi-service-rate', serviceRateText);
    setEl('gkpi-active-refs', `${inStockRefs} / ${catalog.length}`);

    // Fenêtre glissante réelle 7 jours
    const dayKeys = [];
    const dayLabels = [];
    const dayNames = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
    const now = new Date();
    for (let offset = 6; offset >= 0; offset--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      dayKeys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
      dayLabels.push(`${dayNames[d.getDay()]} ${String(d.getDate()).padStart(2, '0')}`);
    }

    const revByDayK = new Array(7).fill(0);
    const ordByDay = new Array(7).fill(0);
    orders.forEach((o) => {
      const d = new Date(o.created_at);
      if (isNaN(d.getTime())) return;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const idx = dayKeys.indexOf(key);
      if (idx >= 0) {
        ordByDay[idx]++;
        if (o.status !== 'cancelled' && o.status !== 'rejected') {
          revByDayK[idx] += Math.round((Number(o.total_amount) || 0) / 1000);
        }
      }
    });

    const stCounts = {
      pending: orders.filter((o) => o.status === 'pending').length,
      confirmed: orders.filter((o) => o.status === 'confirmed' || o.status === 'preparing').length,
      shipped: orders.filter((o) => o.status === 'shipped').length,
      delivered: orders.filter((o) => o.status === 'delivered').length
    };
    const stTotal = stCounts.pending + stCounts.confirmed + stCounts.shipped + stCounts.delivered;

    const prodAgg = {};
    orders.forEach((o) => {
      (o.items || []).forEach((it) => {
        const k = it.product_name || 'Produit';
        prodAgg[k] = (prodAgg[k] || 0) + (Number(it.qty) || 1);
      });
    });
    const topEntries = Object.entries(prodAgg).sort((a, b) => b[1] - a[1]).slice(0, 6);

    const hasTrend = ordByDay.some((v) => v > 0);
    if (!hasTrend && stTotal === 0 && topEntries.length === 0) {
      setChartEmptyState('grossiste-chart-revenue', 'Aucune commande enregistrée sur les 7 derniers jours.');
      setChartEmptyState('grossiste-chart-status', 'Aucune commande B2B à répartir pour le moment.');
      setChartEmptyState('grossiste-chart-top-products', 'Les références les plus commandées apparaîtront ici dès la première commande.');
      return;
    }

    if (window.PGLoadChartJs) {
      try { await window.PGLoadChartJs(); } catch (e) { return; }
    }
    if (!window.PGCharts) return;

    if (hasTrend) {
      setChartEmptyState('grossiste-chart-revenue', null);
      window.PGCharts.renderTrendChart('grossiste-chart-revenue', {
        type: 'bar',
        labels: dayLabels,
        datasets: [
          {
            label: 'Chiffre d\'Affaires B2B (k FCFA)',
            data: revByDayK,
            color: '#10b981',
            bgColor: 'rgba(16, 185, 129, 0.55)'
          },
          {
            label: 'Commandes Officines',
            data: ordByDay,
            color: '#fbbf24',
            bgColor: 'rgba(251, 191, 36, 0.45)'
          }
        ]
      });
    } else {
      setChartEmptyState('grossiste-chart-revenue', 'Aucune commande enregistrée sur les 7 derniers jours.');
    }

    if (stTotal > 0) {
      setChartEmptyState('grossiste-chart-status', null);
      window.PGCharts.renderDistributionChart('grossiste-chart-status', {
        labels: ['En attente', 'Confirmées / Prépa', 'En livraison', 'Livrées'],
        data: [stCounts.pending, stCounts.confirmed, stCounts.shipped, stCounts.delivered],
        colors: ['#fbbf24', '#3b82f6', '#06b6d4', '#10b981']
      });
    } else {
      setChartEmptyState('grossiste-chart-status', 'Aucune commande active à répartir.');
    }

    if (topEntries.length > 0) {
      setChartEmptyState('grossiste-chart-top-products', null);
      window.PGCharts.renderHorizontalBarChart('grossiste-chart-top-products', {
        label: 'Boîtes commandées',
        labels: topEntries.map((e) => e[0]),
        data: topEntries.map((e) => e[1])
      });
    } else {
      setChartEmptyState('grossiste-chart-top-products', 'Aucune référence commandée pour le moment.');
    }
  }

  let manualRadiusSelected = false;

  function setRadiusKm(km) {
    manualRadiusSelected = true;
    currentRadiusKm = Number(km) || 0;
    document.querySelectorAll('#grossiste-radius-pills .time-pill-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-radius')) === currentRadiusKm);
    });
    renderNetworkAndMap(lastWholesalerRef);
  }

  function setHubCity(city) {
    manualRadiusSelected = false;
    currentHubCity = city || 'auto';
    if (currentHubCity !== 'auto') customGpsCenter = null;
    renderNetworkAndMap(lastWholesalerRef);
  }

  function setStatusFilter(status) {
    currentStatusFilter = status || 'all';
    renderNetworkAndMap(lastWholesalerRef);
  }

  function setSearchQuery(q) {
    currentSearchQuery = (q || '').trim().toLowerCase();
    renderNetworkAndMap(lastWholesalerRef);
  }

  async function centerOnMyGPS() {
    if (!navigator.geolocation) {
      if (window.GrossisteApp) window.GrossisteApp.toast('⚠️ Géolocalisation navigateur non disponible.', 'error');
      return;
    }
    if (window.GrossisteApp) window.GrossisteApp.toast('📡 Acquisition de votre position GPS...', 'info');
    try {
      let pos = null;
      if (window.PG && typeof window.PG.locate === 'function') {
        pos = await window.PG.locate({ desired: 30, coarseWait: 4500, maxWait: 18000 });
      } else {
        pos = await new Promise((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(
            (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
            reject,
            { enableHighAccuracy: true, timeout: 10000 }
          );
        });
      }
      let placeLabel = 'Ma Position GPS';
      try {
        let info = null;
        if (window.PGLocation && typeof window.PGLocation.reverse === 'function') {
          info = await window.PGLocation.reverse(pos.lat, pos.lng);
        } else if (window.PG && typeof window.PG.reverse === 'function') {
          info = await window.PG.reverse(pos.lat, pos.lng);
        }
        if (info) placeLabel = info.quarter || info.short || info.city || placeLabel;
      } catch (e) {}

      manualRadiusSelected = false;
      customGpsCenter = { lat: pos.lat, lng: pos.lng, label: placeLabel };
      const hubSel = document.getElementById('grossiste-net-city-hub');
      if (hubSel) hubSel.value = 'auto';
      renderNetworkAndMap(lastWholesalerRef);
      if (window.GrossisteApp) {
        window.GrossisteApp.toast(`✅ Radar centré sur ${placeLabel}${pos.accuracy ? ' (±' + Math.round(pos.accuracy) + ' m)' : ''}`, 'success');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('ℹ️ Position GPS refusée — Utilisation du siège logistique.', 'error');
    }
  }

  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-gstat-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-gstat-action');
      const id = btn.getAttribute('data-id') || '';
      if (act === 'reset-radius') {
        setRadiusKm(0);
      } else if (act === 'open-pharmacy') {
        const p = loadedPharmacies.find((item) => String(item.id) === String(id));
        if (p && window.PGProGeo) {
          window.PGProGeo.openActorModal('pharmacy', {
            id: p.id,
            name: p.name,
            city: p.city || 'Douala',
            quarter: p.quarter || '',
            address: p.address || [p.quarter, p.city].filter(Boolean).join(', '),
            phone: p.phone || '',
            whatsapp: p.whatsapp || p.phone || '',
            hours: p.hours || '',
            status: (p.is_on_duty || p.status === 'guard') ? 'guard' : ((p.is_open || p.status === 'open') ? 'open' : 'closed'),
            lat: Number(p.lat),
            lng: Number(p.lng)
          });
        }
      } else if (act === 'open-delegate') {
        const d = loadedDelegates.find((item) => String(item.id) === String(id));
        if (d && window.PGProGeo) {
          const fullName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Délégué Médical';
          window.PGProGeo.openActorModal('delegate', {
            id: d.id,
            name: fullName,
            code: d.delegate_code || '',
            labs: Array.isArray(d.labs) ? d.labs : [],
            city: d.city || 'Douala',
            is_verified: Boolean(d.is_verified || d.verification_status === 'verified'),
            verification_status: d.verification_status || ''
          });
        }
      }
    });
  }

  async function fetchRealNetworkData() {
    if (!window.supabase) return;
    try {
      const [phRes, delRes] = await Promise.all([
        window.supabase
          .from('pharmacies')
          .select('id, name, address, city, quarter, phone, whatsapp, lat, lng, status, hours, is_open, is_on_duty')
          .limit(300),
        window.supabase.rpc('get_verified_delegates_directory')
      ]);
      loadedPharmacies = (!phRes.error && Array.isArray(phRes.data))
        ? phRes.data.filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
        : [];
      loadedDelegates = (!delRes.error && Array.isArray(delRes.data)) ? delRes.data : [];
      networkLoadedOnce = true;
    } catch (e) {
      console.error('[GrossisteStats] network fetch error:', e);
    }
  }

  async function renderNetworkAndMap(currentWholesaler) {
    bindDelegated();
    if (currentWholesaler) lastWholesalerRef = currentWholesaler;
    const ws = currentWholesaler || lastWholesalerRef || (window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler && window.GrossisteApp.getCurrentWholesaler());

    if (!networkLoadedOnce) {
      await fetchRealNetworkData();
    }
    if (window.PGLoadLeaflet) {
      try { await window.PGLoadLeaflet(); } catch (e) {}
    }

    const phListEl = document.getElementById('grossiste-partner-pharmacies-list');
    const delListEl = document.getElementById('grossiste-partner-delegates-list');
    const summaryBadge = document.getElementById('grossiste-radius-summary-badge');
    const mapCounter = document.getElementById('grossiste-map-counter');
    const center = getHubCenter(ws);

    const enrichedPharmacies = loadedPharmacies.map((p) => {
      const lat = Number(p.lat);
      const lng = Number(p.lng);
      const isGuard = Boolean(p.is_on_duty || p.status === 'guard');
      const isOpen = Boolean(isGuard || p.is_open || p.status === 'open');
      return Object.assign({}, p, {
        lat,
        lng,
        _isGuard: isGuard,
        _isOpen: isOpen,
        distanceKm: haversineKm(center.lat, center.lng, lat, lng)
      });
    }).sort((a, b) => a.distanceKm - b.distanceKm);

    const applyFiltersAt = (rad) => enrichedPharmacies.filter((p) => {
      if (rad > 0 && p.distanceKm > rad) return false;
      if (currentStatusFilter === 'open' && !p._isOpen) return false;
      if (currentStatusFilter === 'guard' && !p._isGuard) return false;
      if (currentSearchQuery) {
        const hay = `${p.name || ''} ${p.city || ''} ${p.quarter || ''} ${p.address || ''}`.toLowerCase();
        if (!hay.includes(currentSearchQuery)) return false;
      }
      return true;
    });

    let filteredPharmacies = applyFiltersAt(currentRadiusKm);
    // Adaptation dynamique du rayon si 0 officine trouvée autour du hub courant
    if (!manualRadiusSelected && currentRadiusKm > 0 && filteredPharmacies.length === 0 && enrichedPharmacies.length > 0 && !currentSearchQuery && currentStatusFilter === 'all') {
      const steps = [25, 50, 100, 0];
      for (const step of steps) {
        if (step !== 0 && step <= currentRadiusKm) continue;
        const found = applyFiltersAt(step);
        if (found.length > 0 || step === 0) {
          currentRadiusKm = step;
          filteredPharmacies = found;
          document.querySelectorAll('#grossiste-radius-pills .time-pill-btn').forEach((btn) => {
            btn.classList.toggle('active', Number(btn.getAttribute('data-radius')) === currentRadiusKm);
          });
          break;
        }
      }
    }

    if (summaryBadge) {
      summaryBadge.textContent = currentRadiusKm > 0
        ? `🎯 Rayon ${currentRadiusKm} km : ${filteredPharmacies.length} officine(s)`
        : `🌍 National : ${filteredPharmacies.length} officine(s)`;
    }
    if (mapCounter) {
      mapCounter.textContent = `${filteredPharmacies.length} / ${enrichedPharmacies.length} officine(s) inscrite(s) autour de ${center.label || 'votre hub'}`;
    }

    if (phListEl) {
      if (filteredPharmacies.length === 0) {
        phListEl.innerHTML = `
          <div style="text-align:center;padding:22px 12px;color:#cbd5e1;font-size:12.5px;">
            Aucune officine inscrite trouvée dans un rayon de <strong>${currentRadiusKm} km</strong>.<br>
            ${currentRadiusKm > 0 ? '<button type="button" class="btn btn--secondary btn--sm" style="margin-top:8px;" data-gstat-action="reset-radius">🌍 Élargir à tout le Cameroun</button>' : ''}
          </div>
        `;
      } else {
        phListEl.innerHTML = filteredPharmacies.slice(0, 50).map((p) => {
          const cleanPh = sanitizePhoneDigits(p.whatsapp || p.phone);
          const distStr = p.distanceKm < 1 ? `${Math.round(p.distanceKm * 1000)} m` : `${p.distanceKm.toFixed(1)} km`;
          const gmapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.lat + ',' + p.lng)}`;
          const safeId = esc(p.id);
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,0.06);gap:8px;flex-wrap:wrap;">
              <div style="min-width:170px;flex:1;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span style="font-size:13.5px;font-weight:800;color:#fff;">${p._isGuard ? '🌙' : '✚'} ${esc(p.name)}</span>
                  <span style="background:rgba(16,185,129,0.16);color:#34d399;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:800;">📏 ${esc(distStr)}</span>
                </div>
                <div style="font-size:11.5px;color:#cbd5e1;margin-top:2px;">
                  📍 ${esc(p.quarter ? p.quarter + ', ' : '')}${esc(p.city || 'Cameroun')} · ${p._isGuard ? '<span style="color:#fbbf24;font-weight:700;">🌙 De Garde</span>' : (p._isOpen ? '<span style="color:#34d399;">🟢 Ouverte</span>' : '<span style="color:#94a3b8;">Fermée</span>')}
                </div>
              </div>
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button type="button" class="btn btn--secondary btn--sm" style="font-size:11px;color:#93c5fd;border-color:rgba(96,165,250,0.35);" data-gstat-action="open-pharmacy" data-id="${safeId}">
                  🪪 Identité &amp; GPS
                </button>
                <a href="${gmapsUrl}" target="_blank" rel="noopener noreferrer" class="btn btn--secondary btn--sm" style="font-size:11px;color:#fbbf24;text-decoration:none;" title="Itinéraire Google Maps" aria-label="Itinéraire vers ${esc(p.name)}">🧭</a>
                ${cleanPh ? `<a href="https://wa.me/237${cleanPh}" target="_blank" rel="noopener noreferrer" class="btn btn--secondary btn--sm" style="font-size:11px;color:#34d399;text-decoration:none;" title="WhatsApp Officine" aria-label="Contacter ${esc(p.name)} sur WhatsApp">💬</a>` : ''}
              </div>
            </div>
          `;
        }).join('');
      }
    }

    if (delListEl) {
      if (loadedDelegates.length === 0) {
        delListEl.innerHTML = '<div style="text-align:center;padding:20px 12px;color:#cbd5e1;font-size:12.5px;">Aucun délégué médical vérifié enregistré pour le moment.</div>';
      } else {
        delListEl.innerHTML = loadedDelegates.map((d) => {
          const fullName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Délégué Médical';
          const labs = Array.isArray(d.labs) && d.labs.length > 0 ? d.labs.join(', ') : 'Laboratoire partenaire';
          const safeId = esc(d.id);
          return `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,0.06);gap:8px;flex-wrap:wrap;">
              <div>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span style="font-size:13.5px;font-weight:800;color:#fbbf24;">💼 ${esc(fullName)}</span>
                  ${d.delegate_code ? `<span style="font-size:11px;color:#93c5fd;font-weight:700;">(${esc(d.delegate_code)})</span>` : ''}
                </div>
                <div style="font-size:11.5px;color:#cbd5e1;margin-top:2px;">🔬 Labos : ${esc(labs)}${d.city ? ` · 📍 ${esc(d.city)}` : ''}</div>
              </div>
              <button type="button" class="btn btn--secondary btn--sm" style="font-size:11px;color:#93c5fd;border-color:rgba(96,165,250,0.35);" data-gstat-action="open-delegate" data-id="${safeId}">
                🪪 Fiche
              </button>
            </div>
          `;
        }).join('');
      }
    }

    const mapContainer = document.getElementById('grossiste-network-map');
    if (mapContainer && typeof L !== 'undefined') {
      if (!networkMap) {
        networkMap = L.map('grossiste-network-map').setView([center.lat, center.lng], 12);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '© OpenStreetMap · Pharma-Garde B2B'
        }).addTo(networkMap);
        if (window.PG && typeof PG.registerMap === 'function') PG.registerMap(networkMap);
        networkMarkersLayer = L.layerGroup().addTo(networkMap);
      }

      networkMarkersLayer.clearLayers();
      if (radiusCircleLayer) {
        networkMap.removeLayer(radiusCircleLayer);
        radiusCircleLayer = null;
      }

      if (currentRadiusKm > 0) {
        radiusCircleLayer = L.circle([center.lat, center.lng], {
          radius: currentRadiusKm * 1000,
          color: '#3b82f6',
          weight: 2,
          dashArray: '6, 6',
          fillColor: '#3b82f6',
          fillOpacity: 0.08
        }).addTo(networkMap);
      }
      if (window.PGLocation) PGLocation.showAreaLabels(networkMap, center, currentRadiusKm || 10);

      L.circleMarker([center.lat, center.lng], {
        radius: 11, fillColor: '#fbbf24', color: '#ffffff', weight: 3, fillOpacity: 0.98
      }).addTo(networkMarkersLayer).bindPopup(
        `<strong>🏭 ${esc((ws && ws.company_name) || center.label || 'Siège Grossiste')}</strong><br>Hub Logistique B2B`
      );

      filteredPharmacies.forEach((p) => {
        const distStr = p.distanceKm < 1 ? `${Math.round(p.distanceKm * 1000)} m` : `${p.distanceKm.toFixed(1)} km`;
        L.circleMarker([p.lat, p.lng], {
          radius: 8,
          fillColor: p._isGuard ? '#f59e0b' : (p._isOpen ? '#10b981' : '#64748b'),
          color: '#0f172a',
          weight: 2,
          fillOpacity: 0.92
        }).addTo(networkMarkersLayer).bindPopup(
          `<strong>${p._isGuard ? '🌙' : '✚'} ${esc(p.name)}</strong><br>` +
          `📍 ${esc(p.city || 'Cameroun')} · <strong>📏 ${esc(distStr)}</strong><br>` +
          `<a href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.lat + ',' + p.lng)}" target="_blank" rel="noopener noreferrer">🧭 Itinéraire Google Maps</a>`
        );
      });

      if (radiusCircleLayer) {
        try { networkMap.fitBounds(radiusCircleLayer.getBounds(), { padding: [20, 20], maxZoom: 14 }); }
        catch (e) { networkMap.setView([center.lat, center.lng], 12); }
      } else {
        networkMap.setView([center.lat, center.lng], 6);
      }
      setTimeout(() => { if (networkMap) networkMap.invalidateSize(); }, 150);
    }
  }

  async function exportFullReportPDF(wholesaler) {
    try {
      if (window.PGLoadHtml2Pdf) await window.PGLoadHtml2Pdf();
      if (window.PGLoadReports) await window.PGLoadReports();
    } catch (e) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Module PDF indisponible.', 'error');
      return;
    }
    if (!window.PGReports) return;
    const orders = window.GrossisteOrders ? window.GrossisteOrders.getOrders() : [];
    const catalog = window.GrossisteCatalog ? window.GrossisteCatalog.getCatalog() : [];
    const totalRevenue = orders
      .filter((o) => o.status !== 'cancelled' && o.status !== 'rejected')
      .reduce((s, o) => s + (Number(o.total_amount) || 0), 0);

    window.PGReports.exportPDF({
      filename: `Rapport_Activite_B2B_${(wholesaler && wholesaler.wholesaler_code) || 'Grossiste'}.pdf`,
      title: 'RAPPORT D\'ACTIVITÉ & DISTRIBUTION B2B',
      subtitle: 'Synthèse des Commandes Officines, Chiffre d\'Affaires et État des Stocks',
      entityName: (wholesaler && wholesaler.company_name) || 'Grossiste-Répartiteur Pharma-Garde',
      entityCode: (wholesaler && wholesaler.wholesaler_code) || 'GR-PRO',
      periodLabel: `Cumul au ${new Date().toLocaleDateString('fr-FR')}`,
      kpis: [
        { label: 'Chiffre d\'Affaires B2B', value: `${totalRevenue.toLocaleString('fr-FR')} FCFA` },
        { label: 'Commandes Officines', value: String(orders.length) },
        { label: 'Références Catalogue', value: String(catalog.length) },
        { label: 'Ruptures Actuelles', value: String(catalog.filter((c) => Number(c.stock_quantity) <= 0).length) }
      ],
      tables: [
        {
          title: '1. Historique des Commandes Officines (B2B)',
          headers: ['N° Commande', 'Date', 'Pharmacie Cliente', 'Ville', 'Urgence', 'Statut', 'Montant HT (FCFA)'],
          rows: orders.map((o) => [
            o.order_code || '',
            new Date(o.created_at).toLocaleDateString('fr-FR'),
            o.pharmacy_name || '',
            o.pharmacy_city || '',
            (o.urgency || 'normal').toUpperCase(),
            (o.status || 'pending').toUpperCase(),
            Number(o.total_amount || 0).toLocaleString('fr-FR')
          ])
        },
        {
          title: '2. État des Stocks & Références Principales',
          headers: ['Code CIP', 'Produit', 'Laboratoire', 'Prix Cession HT', 'Stock Disponible', 'Offre Promo'],
          rows: catalog.slice(0, 20).map((c) => [
            c.product_code || '',
            c.product_name || '',
            c.lab_name || '',
            `${Number(c.wholesale_price || 0).toLocaleString('fr-FR')} F`,
            Number(c.stock_quantity) > 0 ? `${c.stock_quantity} btes` : 'RUPTURE',
            c.promo_offer || '—'
          ])
        }
      ]
    });
  }

  async function exportOrdersCSV(wholesaler) {
    if (window.PGLoadReports) {
      try { await window.PGLoadReports(); } catch (e) {}
    }
    if (!window.PGReports) return;
    const orders = window.GrossisteOrders ? window.GrossisteOrders.getOrders() : [];
    window.PGReports.exportCSV({
      filename: `Commandes_B2B_${(wholesaler && wholesaler.wholesaler_code) || 'Grossiste'}_${new Date().toISOString().slice(0, 10)}.csv`,
      headers: ['Code Commande', 'Date', 'Pharmacie', 'Ville', 'Telephone', 'Urgence', 'Statut', 'Nb Produits', 'Montant HT (FCFA)'],
      rows: orders.map((o) => [
        o.order_code || '',
        new Date(o.created_at).toISOString().slice(0, 16).replace('T', ' '),
        o.pharmacy_name || '',
        o.pharmacy_city || '',
        o.pharmacy_phone || '',
        o.urgency || 'normal',
        o.status || 'pending',
        String((o.items || []).length),
        String(Number(o.total_amount) || 0)
      ])
    });
  }

  window.GrossisteStats = {
    renderAnalytics,
    renderNetworkAndMap,
    resetState,
    setRadiusKm,
    setHubCity,
    setStatusFilter,
    setSearchQuery,
    centerOnMyGPS,
    exportFullReportPDF,
    exportOrdersCSV
  };
})(window);
