/**
 * Pharma-Garde — Intelligence de localisation (Espace Client) v22.0
 * ─────────────────────────────────────────────────────────────────
 * • Géocodage inverse respectueux de la vie privée : coordonnées arrondies à
 *   3 décimales (~110 m) avant l'appel Nominatim, espacement >= 1,1 s (politique
 *   d'usage Nominatim), cache négatif 5 min sur échec et clé sensible à la langue.
 * • Couche cartographique « Quartiers & Zones » : grille grossière 0,02° (~2,2 km),
 *   cache 3 jours, miroirs Overpass de secours, anti-chevauchement & plafond 60.
 * • Gestionnaire de cache localStorage LRU strictement borné (max 15 entrées
 *   `pg_loc_*`) afin de ne JAMAIS saturer le quota ni bloquer l'écriture de
 *   `pharma_session_id` ou du Pass 24h.
 *
 * Expose : window.PGLocation
 */
(function () {
  'use strict';

  const REV_TTL = 7 * 24 * 3600 * 1000;
  const AREA_TTL = 3 * 24 * 3600 * 1000;
  const NEG_TTL = 5 * 60 * 1000; // 5 min de cache négatif sur échec API publique
  const NOMINATIM_MIN_GAP_MS = 1100; // Respect strict de la limite Nominatim (1 req/s)
  const LOC_CACHE_PREFIX = 'pg_loc_';
  const LOC_CACHE_MAX_ENTRIES = 15;
  const OVERPASS_MIRRORS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter'
  ];

  const memo = new Map();
  const negCache = new Map(); // key -> expiresAtMs
  let lastNominatimAt = 0;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function getLang() {
    return (window.I18n && typeof I18n.getLang === 'function' && I18n.getLang() === 'en') ? 'en' : 'fr';
  }

  function pruneLocCache(maxKeep) {
    try {
      const now = Date.now();
      const entries = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(LOC_CACHE_PREFIX) !== 0) continue;
        let ts = 0;
        let ttl = REV_TTL;
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || '{}');
          ts = Number(parsed.ts || 0);
          ttl = Number(parsed.ttl || REV_TTL);
        } catch (e) {
          ts = 0;
        }
        if (!ts || now - ts > ttl) {
          localStorage.removeItem(k);
        } else {
          entries.push({ key: k, ts });
        }
      }
      if (entries.length > maxKeep) {
        entries.sort((a, b) => a.ts - b.ts);
        const drop = entries.length - maxKeep;
        for (let i = 0; i < drop; i++) {
          localStorage.removeItem(entries[i].key);
        }
      }
    } catch (e) { /* ignore storage errors */ }
  }

  function cacheGet(key, ttl) {
    if (memo.has(key)) return memo.get(key);
    try {
      const raw = localStorage.getItem(LOC_CACHE_PREFIX + key);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || Date.now() - o.ts > ttl) {
        localStorage.removeItem(LOC_CACHE_PREFIX + key);
        return null;
      }
      memo.set(key, o.data);
      return o.data;
    } catch (e) { return null; }
  }

  function cacheSet(key, data, ttl) {
    memo.set(key, data);
    const payload = JSON.stringify({ ts: Date.now(), ttl: ttl || REV_TTL, data });
    try {
      pruneLocCache(LOC_CACHE_MAX_ENTRIES - 1);
      localStorage.setItem(LOC_CACHE_PREFIX + key, payload);
    } catch (e) {
      // Quota serré : libérer les anciens caches pg_loc_* (jamais les clés critiques) et retenter
      try {
        pruneLocCache(2);
        localStorage.setItem(LOC_CACHE_PREFIX + key, payload);
      } catch (_e2) { /* mémoire uniquement */ }
    }
  }

  function isNegCached(key) {
    const exp = negCache.get(key);
    if (!exp) return false;
    if (Date.now() < exp) return true;
    negCache.delete(key);
    return false;
  }

  async function fetchJson(url, opts, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 6000) : null;
    try {
      const r = await fetch(url, Object.assign({}, opts || {}, ctrl ? { signal: ctrl.signal } : {}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { if (t) clearTimeout(t); }
  }

  // ── 1. Géocodage inverse exact du quartier (~110 m, zoom=18 + repli nœud Overpass + 58 départements) ──
  const EMPTY_INFO = { quarter: '', zone: '', district: '', city: '', region: '', road: '', display: '', short: '', full: '', quarterLabel: '' };
  const GENERIC_DISTRICT_RE = /^(arrondissement|commune|d[eé]partement|douala|yaound[eé]|bafoussam|garoua|maroua|bamenda|limbe|limb[eé]|kribi|ed[eé]a|[eé]d[eé]a|nkongsamba|ngaound[eé]r[eé]|bertoua|ebolowa|kumba|bu[eé]a)\s+([ivx]+|\d+|[0-9]+[eè]me?)$/i;

  function isGenericArrondissement(name) {
    const s = String(name || '').trim();
    if (!s) return true;
    return GENERIC_DISTRICT_RE.test(s) || /^arrondissement\b/i.test(s);
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371, toR = Math.PI / 180;
    const dLat = (lat2 - lat1) * toR, dLng = (lng2 - lng1) * toR;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  function findNearestQuarterNode(lat, lng, list, maxKm) {
    const cap = Number(maxKm) || 3.5;
    let best = null;
    const QUARTER_PLACES = { neighbourhood: 1, quarter: 1, suburb: 2, hamlet: 2, village: 2, locality: 3 };
    for (const p of list || []) {
      if (!p || !p.name || !QUARTER_PLACES[p.place] || isGenericArrondissement(p.name)) continue;
      const d = haversineKm(lat, lng, p.lat, p.lng);
      if (d <= cap && (!best || d < best.dist)) {
        best = { name: p.name, place: p.place, dist: d };
      }
    }
    return best;
  }

  function findOfflineCameroonLocality(lat, lng) {
    let bestQuarter = '';
    let bestCity = '';
    let bestRegion = '';
    let bestDist = Infinity;

    if (typeof window !== 'undefined' && window.CITIES_AND_QUARTERS) {
      Object.entries(window.CITIES_AND_QUARTERS).forEach(([cityName, c]) => {
        if (!c) return;
        const cLat = Number(c.center ? c.center.lat : c.lat);
        const cLng = Number(c.center ? c.center.lng : c.lng);
        if (Number.isFinite(cLat) && Number.isFinite(cLng)) {
          const d = haversineKm(lat, lng, cLat, cLng);
          if (d < bestDist) { bestDist = d; bestCity = cityName; }
        }
        if (Array.isArray(c.quarters)) {
          c.quarters.forEach((q) => {
            if (q && typeof q === 'object' && Number.isFinite(Number(q.lat)) && Number.isFinite(Number(q.lng))) {
              const dq = haversineKm(lat, lng, Number(q.lat), Number(q.lng));
              if (dq < 4 && dq <= bestDist) {
                bestDist = dq;
                bestQuarter = q.name || '';
                bestCity = cityName;
              }
            }
          });
        }
      });
    }

    if (typeof window !== 'undefined' && window.PGProGeo && typeof window.PGProGeo.findNearestCameroonHub === 'function') {
      const hub = window.PGProGeo.findNearestCameroonHub(lat, lng);
      if (hub && hub.distanceKm < bestDist) {
        bestDist = hub.distanceKm;
        bestCity = hub.name;
        bestRegion = hub.region || '';
      }
    }

    return { quarter: bestQuarter, city: bestCity, region: bestRegion, dist: bestDist };
  }

  function finalizeLocationInfo(info, lat, lng) {
    const q = (info.quarter && !isGenericArrondissement(info.quarter)) ? info.quarter : '';
    const city = info.city || '';
    const dist = info.district || '';
    let label = q || city || dist || '';
    if (!label) {
      const fb = findOfflineCameroonLocality(lat, lng);
      if (fb.quarter) info.quarter = fb.quarter;
      if (fb.city && !info.city) info.city = fb.city;
      if (fb.region && !info.region) info.region = fb.region;
      label = info.quarter || info.city || '';
    } else if (q) {
      info.quarter = q;
    }
    info.quarterLabel = info.quarter || info.city || info.district || '';
    info.short = info.quarter
      ? (info.city && info.city !== info.quarter ? info.quarter + ' · ' + info.city : info.quarter)
      : (info.city || info.district || '');
    info.full = [info.quarter, info.zone && info.zone !== info.quarter ? info.zone : '', info.district, info.city, info.region]
      .filter((v, i, arr) => v && arr.indexOf(v) === i).join(', ');
    return info;
  }

  async function reverse(lat, lng) {
    const lang = getLang();
    // Arrondi à 3 décimales (~110 m) : protège la coordonnée exacte et réutilise le cache en déplacement
    const latR = Number(lat).toFixed(3);
    const lngR = Number(lng).toFixed(3);
    const key = 'rev2_' + lang + '_' + latR + '_' + lngR;
    const hit = cacheGet(key, REV_TTL);
    if (hit) return hit;

    const info = Object.assign({}, EMPTY_INFO);

    if (!isNegCached(key)) {
      // Respect strict de la limite Nominatim (1 req/s)
      const elapsed = Date.now() - lastNominatimAt;
      if (elapsed < NOMINATIM_MIN_GAP_MS) {
        await new Promise((r) => setTimeout(r, NOMINATIM_MIN_GAP_MS - elapsed));
      }
      lastNominatimAt = Date.now();

      try {
        const d = await fetchJson(
          'https://nominatim.openstreetmap.org/reverse?format=jsonv2&addressdetails=1&zoom=18&accept-language=' + lang + '&lat=' + latR + '&lon=' + lngR,
          null,
          6000
        );
        const a = d.address || {};
        const rawCandidates = [
          a.neighbourhood,
          a.quarter,
          a.suburb,
          a.hamlet,
          a.residential,
          a.village,
          a.locality,
          a.isolated_dwelling
        ].filter(Boolean);
        const preciseQuarter = rawCandidates.find((c) => !isGenericArrondissement(c)) || '';

        info.quarter = preciseQuarter;
        info.zone = (a.suburb && a.suburb !== preciseQuarter && !isGenericArrondissement(a.suburb)) ? a.suburb : (a.city_district || '');
        info.district = a.city_district || a.municipality || a.county || '';
        info.city = a.city || a.town || a.village || a.municipality || a.county || a.state_district || '';
        info.region = a.state || a.region || '';
        info.road = a.road || a.pedestrian || '';
        info.display = d.display_name || '';
      } catch (e) {
        negCache.set(key, Date.now() + NEG_TTL);
      }
    }

    // Spécificité OSM Cameroun : beaucoup de quartiers sont des nœuds ponctuels `place=neighbourhood|quarter|suburb|village`
    // sans polygone. Si Nominatim n'a pas renvoyé de quartier exact, résoudre le nœud Overpass le plus proche (<= 3,5 km).
    if (!info.quarter) {
      try {
        const nearbyAreas = areaData.length ? areaData : await fetchAreas(Number(lat), Number(lng), 5);
        const nearestNode = findNearestQuarterNode(Number(lat), Number(lng), nearbyAreas, 3.5);
        if (nearestNode && nearestNode.name) {
          info.quarter = nearestNode.name;
        }
      } catch (e) {}
    }

    finalizeLocationInfo(info, Number(lat), Number(lng));
    if (info.quarterLabel) {
      cacheSet(key, info, REV_TTL);
    }
    return info;
  }

  // ── 2. Couche « Quartiers & Zones » (grille 0,02° ≈ 2,2 km + priorité villes/quartiers) ──
  let areaLayer = null;
  let areaMap = null;
  let areaData = [];
  let areaReq = 0;

  const PLACE_RANK = { city: 0, town: 1, suburb: 2, quarter: 3, village: 3, neighbourhood: 4, hamlet: 5, locality: 5 };

  async function fetchAreas(lat, lng, radiusKm) {
    const lang = getLang();
    const r = Math.min(Math.max(radiusKm || 5, 2), 60);
    // Grille 0,02° (~2,2 km) pour éviter d'interroger Overpass tous les kilomètres
    const gridLat = (Math.round(Number(lat) * 50) / 50).toFixed(2);
    const gridLng = (Math.round(Number(lng) * 50) / 50).toFixed(2);
    const bucketR = Math.ceil(r / 5) * 5;
    const key = 'areas_' + lang + '_' + gridLat + '_' + gridLng + '_' + bucketR;
    const hit = cacheGet(key, AREA_TTL);
    if (hit) return hit;
    if (isNegCached(key)) return [];

    const aroundM = Math.round(bucketR * 1000 + 1500);
    // Requête en deux ensembles : villes/arrondissements/quartiers prioritaires d'abord
    const q = '[out:json][timeout:15];(' +
      'node["place"~"^(city|town|suburb|quarter|village)$"]["name"](around:' + aroundM + ',' + gridLat + ',' + gridLng + ');' +
      'node["place"~"^(neighbourhood|hamlet|locality)$"]["name"](around:' + aroundM + ',' + gridLat + ',' + gridLng + ');' +
      ');out body 250;';
    let lastErr = null;
    for (const base of OVERPASS_MIRRORS) {
      try {
        const d = await fetchJson(base + '?data=' + encodeURIComponent(q), null, 9000);
        const list = (d.elements || []).filter((e) => e.tags && e.tags.name).map((e) => ({
          name: (lang === 'en' ? (e.tags['name:en'] || e.tags.name) : (e.tags['name:fr'] || e.tags.name)),
          place: e.tags.place,
          lat: e.lat,
          lng: e.lon
        })).sort((a, b) => (PLACE_RANK[a.place] || 9) - (PLACE_RANK[b.place] || 9));
        cacheSet(key, list, AREA_TTL);
        return list;
      } catch (e) { lastErr = e; }
    }
    negCache.set(key, Date.now() + NEG_TTL);
    console.warn('[PGLocation] Quartiers indisponibles :', lastErr && lastErr.message);
    return [];
  }

  function minZoomFor(place) {
    if (place === 'city' || place === 'town') return 9;
    if (place === 'suburb' || place === 'village') return 12;
    if (place === 'quarter') return 13;
    return 14; // neighbourhood, hamlet, locality
  }

  function renderAreas() {
    if (!areaMap || !areaLayer) return;
    areaLayer.clearLayers();
    const z = areaMap.getZoom();
    const bounds = areaMap.getBounds().pad(0.1);
    const placed = [];
    const sorted = areaData.slice().sort((a, b) => (PLACE_RANK[a.place] || 9) - (PLACE_RANK[b.place] || 9));
    for (const p of sorted) {
      if (z < minZoomFor(p.place) || !bounds.contains([p.lat, p.lng])) continue;
      // Anti-chevauchement : distance écran minimale entre deux étiquettes
      const pt = areaMap.latLngToContainerPoint([p.lat, p.lng]);
      if (placed.some((q) => Math.abs(q.x - pt.x) < 90 && Math.abs(q.y - pt.y) < 22)) continue;
      placed.push(pt);
      const cls = (p.place === 'city' || p.place === 'town') ? 'pg-area-label--city'
        : (p.place === 'suburb' || p.place === 'quarter' || p.place === 'village') ? 'pg-area-label--zone' : 'pg-area-label--quarter';
      L.marker([p.lat, p.lng], {
        interactive: false,
        keyboard: false,
        zIndexOffset: -500,
        icon: L.divIcon({ className: 'pg-area-label ' + cls, html: '<span>' + esc(p.name) + '</span>', iconSize: null })
      }).addTo(areaLayer);
      if (placed.length > 60) break;
    }
  }

  async function showAreaLabels(map, center, radiusKm) {
    if (!map || typeof L === 'undefined' || !center) return;
    if (areaMap !== map) {
      areaMap = map;
      areaLayer = L.layerGroup().addTo(map);
      let raf = null;
      map.on('zoomend moveend', () => { if (raf) cancelAnimationFrame(raf); raf = requestAnimationFrame(renderAreas); });
    }
    const id = ++areaReq;
    const list = await fetchAreas(center.lat, center.lng, radiusKm);
    if (id !== areaReq) return; // une requête plus récente a pris le relais
    areaData = list;
    renderAreas();
  }

  // ── 3. Étiquette « Vous êtes ici » (Nom exact du quartier en priorité) ──
  function labelUserMarker(marker, info, accuracy) {
    if (!marker || !marker.bindTooltip) return;
    const name = (info && (info.quarter || info.quarterLabel || info.city || info.zone || info.district)) || '';
    const subParts = info ? [
      info.city && info.city !== name ? info.city : '',
      !info.city && info.district && info.district !== name ? info.district : ''
    ].filter(Boolean) : [];
    const sub = subParts.join(', ');
    const acc = accuracy ? ' <em>±' + Math.round(accuracy) + ' m</em>' : '';
    const html = '<div class="pg-here"><strong>📍 ' + (name ? esc(name) : 'Vous êtes ici') + '</strong>' +
      (sub ? '<small>' + esc(sub) + acc + '</small>' : (acc ? '<small>' + acc + '</small>' : '')) + '</div>';
    marker.unbindTooltip();
    marker.bindTooltip(html, { permanent: true, direction: 'top', offset: [0, -14], className: 'pg-here-tip', opacity: 1 });
  }

  window.PGLocation = { reverse, showAreaLabels, labelUserMarker, fetchAreas, isGenericArrondissement, findNearestQuarterNode, findOfflineCameroonLocality, pruneLocCache };
})();
