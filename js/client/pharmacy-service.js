/**
 * Pharma-Garde — Service de données Pharmacies (Espace Client) v21.0
 * ─────────────────────────────────────────────────────────────────
 * Centralise la récupération, le statut d'ouverture réel (heure de Douala UTC+1)
 * et la fusion des pharmacies :
 *   1. Officines inscrites sur Supabase (colonnes utiles uniquement, cache 60 s)
 *   2. Pharmacies locales embarquées (statut calculé depuis les horaires réels)
 *   3. Pharmacies OpenStreetMap (rayon Overpass dynamique, cache LRU borné à 6 zones)
 * Déduplication précise (220 m), statut honnête (« Horaires non vérifiés » si inconnu).
 *
 * Expose : window.PGPharmacyService
 */
(function () {
  'use strict';

  const REG_TTL = 60 * 1000;
  const OSM_TTL = 24 * 3600 * 1000;
  const OSM_CACHE_PREFIX = 'pg_osm_';
  const OSM_CACHE_MAX_ENTRIES = 6;
  const REG_COLUMNS = 'id, name, address, phone, whatsapp, lat, lng, status, hours, is_open, is_on_duty, city, quarter, rating, verification_status';
  const OVERPASS_MIRRORS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
  ];

  let regCache = { ts: 0, data: null, pending: null };
  let facRegCache = { ts: 0, data: null, pending: null };
  const osmMemo = new Map();
  const osmFacMemo = new Map();
  const osmUnifiedPending = new Map();

  const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\bpharmacie\b|\bpharmacy\b|\bde la\b|\bdu\b|\bdes\b|\bde\b/g, '').replace(/[^a-z0-9]/g, '');

  function haversine(lat1, lon1, lat2, lon2) {
    if (window.Geolocation && typeof window.Geolocation.haversine === 'function') {
      return window.Geolocation.haversine(lat1, lon1, lat2, lon2);
    }
    const R = 6371, toR = Math.PI / 180;
    const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  // ── Calcul réel du statut d'ouverture à l'heure de Douala (UTC+1, sans DST) ──
  const DAY_MAP = {
    su: 0, sun: 0, dim: 0, dimanche: 0,
    mo: 1, mon: 1, lun: 1, lundi: 1,
    tu: 2, tue: 2, mar: 2, mardi: 2,
    we: 3, wed: 3, mer: 3, mercredi: 3,
    th: 4, thu: 4, jeu: 4, jeudi: 4,
    fr: 5, fri: 5, ven: 5, vendredi: 5,
    sa: 6, sat: 6, sam: 6, samedi: 6
  };

  function getDoualaTime(refDate) {
    const base = refDate instanceof Date ? refDate : new Date();
    // Cameroun = WAT (UTC+1) toute l'année (aucun changement d'heure)
    const wat = new Date(base.getTime() + 60 * 60 * 1000);
    return {
      day: wat.getUTCDay(), // 0 = Dim .. 6 = Sam
      minutes: wat.getUTCHours() * 60 + wat.getUTCMinutes()
    };
  }

  function matchDaySelector(selector, currentDay) {
    if (!selector) return true;
    const parts = selector.toLowerCase().split(',');
    for (const part of parts) {
      const p = part.trim();
      if (!p) continue;
      if (p.includes('-')) {
        const [startRaw, endRaw] = p.split('-').map((x) => x.trim());
        const s = DAY_MAP[startRaw], e = DAY_MAP[endRaw];
        if (s === undefined || e === undefined) continue;
        if (s <= e ? (currentDay >= s && currentDay <= e) : (currentDay >= s || currentDay <= e)) return true;
      } else {
        if (DAY_MAP[p] === currentDay) return true;
      }
    }
    return false;
  }

  /**
   * Évalue une chaîne d'horaires (OSM ou locale) à l'heure actuelle de Douala.
   * Retourne { isOpen: true | false | null, hoursVerified: boolean }
   */
  function evaluateOpeningHours(hoursStr, refDate) {
    const raw = String(hoursStr || '').trim();
    if (!raw) return { isOpen: null, hoursVerified: false };

    const lower = raw.toLowerCase();
    if (/24\s*\/\s*7|24h\s*\/\s*24|24\s*heures|ouvert\s*24h/.test(lower)) {
      return { isOpen: true, hoursVerified: true };
    }

    const { day, minutes } = getDoualaTime(refDate);
    const rules = raw.split(/[;\n]+/).map((r) => r.trim()).filter(Boolean);
    let parsedAnyRule = false;
    let openNow = false;

    for (const rule of rules) {
      // Extraire un préfixe jours éventuel : "Mo-Sa 08:00-20:00" ou "Lun-Ven 08h00 - 19h00"
      const dayPrefixMatch = rule.match(/^([A-Za-zéûôàç,\-\s]+?)\s+(?=\d{1,2}\s*[h:]|off|ferm)/i);
      const daySelector = dayPrefixMatch ? dayPrefixMatch[1].trim() : '';
      const timePart = dayPrefixMatch ? rule.slice(dayPrefixMatch[0].length).trim() : rule;

      const dayApplies = !daySelector || matchDaySelector(daySelector, day);
      if (/^(off|closed|ferm[ée])$/i.test(timePart)) {
        parsedAnyRule = true;
        if (dayApplies) openNow = false;
        continue;
      }

      const rangeRe = /(\d{1,2})\s*[h:]\s*(\d{2})?\s*[-–àa]\s*(\d{1,2})\s*[h:]\s*(\d{2})?/gi;
      let m;
      while ((m = rangeRe.exec(timePart)) !== null) {
        const sh = parseInt(m[1], 10);
        const sm = m[2] ? parseInt(m[2], 10) : 0;
        const eh = parseInt(m[3], 10);
        const em = m[4] ? parseInt(m[4], 10) : 0;
        if (sh > 24 || eh > 24 || sm > 59 || em > 59) continue;
        parsedAnyRule = true;
        if (!dayApplies) continue;

        const startMin = sh * 60 + sm;
        const endMin = eh * 60 + em;
        if (endMin > startMin) {
          if (minutes >= startMin && minutes < endMin) openNow = true;
        } else if (endMin < startMin) {
          // Plage nocturne traversant minuit (ex: 20h00 - 08h00)
          if (minutes >= startMin || minutes < endMin) openNow = true;
        } else {
          // Ex: 00:00-00:00 ou 08:00-08:00 -> 24h
          openNow = true;
        }
      }
    }

    if (!parsedAnyRule) return { isOpen: null, hoursVerified: false };
    return { isOpen: openNow, hoursVerified: true };
  }

  async function fetchJson(url, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 9000) : null;
    try {
      const r = await fetch(url, ctrl ? { signal: ctrl.signal } : undefined);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { if (t) clearTimeout(t); }
  }

  function getLocal() {
    const raw = (typeof LOCAL_PHARMACIES !== 'undefined' && Array.isArray(LOCAL_PHARMACIES)) ? LOCAL_PHARMACIES : [];
    const mapped = raw.map((p) => {
      const isOnDuty = !!p.isOnDuty;
      const ev = p.hours ? evaluateOpeningHours(p.hours) : { isOpen: null, hoursVerified: false };
      let isOpen = null;
      if (isOnDuty) isOpen = true;
      else if (p.isOpen === false) isOpen = false;
      else if (ev.hoursVerified) isOpen = ev.isOpen;
      return Object.assign({}, p, {
        actorType: 'pharmacy',
        isOpen,
        isOnDuty,
        hours: p.hours || '',
        hoursVerified: isOnDuty || ev.hoursVerified,
        isRegistered: false,
        source: 'local'
      });
    });
    return mapped;
  }

  function getDirectoryPharmacies() {
    const dir = window.PG_CM_HEALTH_DIRECTORY;
    if (!dir || typeof dir.getPharmacies !== 'function') return [];
    return dir.getPharmacies().map((p) => {
      const ev = p.hours ? evaluateOpeningHours(p.hours) : { isOpen: null, hoursVerified: false };
      return Object.assign({}, p, {
        actorType: 'pharmacy',
        isOpen: ev.hoursVerified ? ev.isOpen : null,
        isOnDuty: false,
        hoursVerified: ev.hoursVerified,
        isRegistered: false,
        source: 'directory'
      });
    });
  }

  function getLocalFacilities() {
    const dir = window.PG_CM_HEALTH_DIRECTORY;
    if (!dir || typeof dir.getFacilities !== 'function') return [];
    return dir.getFacilities().map((f) => {
      const ev = f.hours ? evaluateOpeningHours(f.hours) : { isOpen: null, hoursVerified: false };
      return Object.assign({}, f, {
        isOpen: ev.hoursVerified ? ev.isOpen : null,
        hoursVerified: ev.hoursVerified
      });
    });
  }

  // ── Officines inscrites (Supabase — colonnes utiles uniquement) ──
  function mapRegistered(p) {
    const isOnDuty = !!p.is_on_duty || p.status === 'guard';
    const rawHours = String(p.hours || p.opening_hours || '').trim();
    let isOpen;
    let hoursVerified = true;
    if (isOnDuty) {
      isOpen = true;
    } else if (p.is_open === false || p.status === 'closed') {
      isOpen = false;
    } else if (p.is_open === true) {
      isOpen = true;
    } else {
      const ev = evaluateOpeningHours(rawHours);
      isOpen = ev.isOpen;
      hoursVerified = ev.hoursVerified;
    }
    return {
      id: p.id,
      name: p.name,
      address: p.address || [p.quarter, p.city].filter(Boolean).join(', ') || '',
      city: p.city || '',
      quarter: p.quarter || '',
      phone: p.phone || '',
      whatsapp: p.whatsapp || '',
      lat: Number(p.lat),
      lng: Number(p.lng),
      rating: p.rating || null,
      verification_status: p.verification_status || '',
      isOpen,
      isOnDuty,
      hours: rawHours,
      hoursVerified,
      isRegistered: true,
      source: 'registered'
    };
  }

  async function getRegistered(force) {
    if (!window.supabase || !window.supabase.from) return [];
    if (!force && regCache.data && Date.now() - regCache.ts < REG_TTL) return regCache.data;
    if (regCache.pending) return regCache.pending;
    regCache.pending = (async () => {
      try {
        const { data, error } = await window.supabase
          .from('pharmacies')
          .select(REG_COLUMNS);
        if (error) throw error;
        const list = (data || []).filter((p) => p && p.name && isFinite(Number(p.lat)) && isFinite(Number(p.lng))).map(mapRegistered);
        regCache = { ts: Date.now(), data: list, pending: null };
        try { localStorage.setItem('pg_reg_pharmacies', JSON.stringify(list)); } catch (e) { /* quota */ }
        return list;
      } catch (err) {
        console.warn('[PGPharmacyService] Supabase indisponible, cache hors-ligne utilisé :', err && err.message);
        regCache.pending = null;
        try { return JSON.parse(localStorage.getItem('pg_reg_pharmacies') || '[]'); } catch (e) { return []; }
      }
    })();
    return regCache.pending;
  }

  /** Invalidation (ex. : changement de statut de garde reçu en temps réel). */
  function invalidate() { regCache.ts = 0; }

  // ── Cache LRU borné pour les zones OpenStreetMap (évite la saturation localStorage) ──
  function pruneOsmCache(maxKeep) {
    try {
      const now = Date.now();
      const entries = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k.indexOf(OSM_CACHE_PREFIX) !== 0) continue;
        let ts = 0;
        try {
          const parsed = JSON.parse(localStorage.getItem(k) || '{}');
          ts = Number(parsed.ts || 0);
        } catch (e) {
          ts = 0;
        }
        if (!ts || now - ts >= OSM_TTL) {
          localStorage.removeItem(k);
        } else {
          entries.push({ key: k, ts });
        }
      }
      if (entries.length > maxKeep) {
        entries.sort((a, b) => a.ts - b.ts);
        const toDrop = entries.length - maxKeep;
        for (let i = 0; i < toDrop; i++) {
          localStorage.removeItem(entries[i].key);
        }
      }
    } catch (e) { /* ignore storage errors */ }
  }

  function writeOsmCache(key, entry) {
    try {
      pruneOsmCache(OSM_CACHE_MAX_ENTRIES - 1);
      localStorage.setItem(OSM_CACHE_PREFIX + key, JSON.stringify(entry));
    } catch (e) {
      // En cas de quota serré, vider les anciennes zones OSM et retenter une fois
      try {
        pruneOsmCache(1);
        localStorage.setItem(OSM_CACHE_PREFIX + key, JSON.stringify(entry));
      } catch (_e2) { /* mémoire uniquement */ }
    }
  }

  function radiusBucketKm(radiusKm) {
    const r = Number(radiusKm) || 5;
    if (r <= 5) return 7;
    if (r <= 10) return 12;
    if (r <= 20) return 23;
    if (r <= 50) return 55;
    return 80;
  }

  // ── Pharmacies OpenStreetMap ────────────────────────────────
  function osmAddress(t) {
    const parts = [t['addr:street'] || t['addr:place'], t['addr:suburb'] || t['addr:neighbourhood'] || t['addr:quarter'], t['addr:city']]
      .filter(Boolean);
    return parts.length ? parts.join(', ') : (t.address || t.description || '');
  }

  function refreshOsmStatuses(list) {
    return (list || []).map((p) => {
      const ev = p.hours ? evaluateOpeningHours(p.hours) : { isOpen: null, hoursVerified: false };
      return Object.assign({}, p, {
        isOpen: ev.hoursVerified ? ev.isOpen : null,
        hoursVerified: ev.hoursVerified
      });
    });
  }

  function classifyFacilityType(tags, name) {
    const hc = String((tags && tags.healthcare) || '').toLowerCase();
    const am = String((tags && tags.amenity) || '').toLowerCase();
    const nm = String(name || '');
    if (hc.includes('laboratory') || hc === 'diagnostic' || hc === 'imaging' || hc === 'sample_collection' || am === 'laboratory' || (tags && tags.laboratory)) {
      return { facility_type: hc === 'imaging' ? 'imaging' : 'laboratory', actorType: 'lab' };
    }
    if (/(laboratoire|labo\b|analyses?\s+m[eé]dicales?|biologie\s+m[eé]dicale|biom[eé]dical|imagerie|radiologie|scanner|\birm\b|centre\s+pasteur|circb|lanavet)/i.test(nm)) {
      return { facility_type: /(imagerie|radiologie|scanner|\birm\b)/i.test(nm) ? 'imaging' : 'laboratory', actorType: 'lab' };
    }
    return {
      facility_type: (am === 'clinic' || hc === 'clinic' || hc === 'centre') ? 'clinic' : 'hospital',
      actorType: 'hospital'
    };
  }

  function parseUnifiedOsmElements(elements) {
    const pharmacies = [];
    const facilities = [];
    for (const el of elements || []) {
      const t = el && el.tags;
      if (!t) continue;
      const lat = el.lat != null ? Number(el.lat) : (el.center && Number(el.center.lat));
      const lng = el.lon != null ? Number(el.lon) : (el.center && Number(el.center.lon));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const am = String(t.amenity || '').toLowerCase();
      const hc = String(t.healthcare || '').toLowerCase();
      const rawName = String(t.name || t['name:fr'] || t['name:en'] || '').trim();
      const rawHours = String(t.opening_hours || '').trim();
      const ev = rawHours ? evaluateOpeningHours(rawHours) : { isOpen: null, hoursVerified: false };

      if (am === 'pharmacy' || hc === 'pharmacy') {
        pharmacies.push({
          id: 'osm_' + el.id,
          actorType: 'pharmacy',
          name: rawName || 'Pharmacie',
          address: osmAddress(t) || 'Adresse non renseignée',
          city: t['addr:city'] || '',
          quarter: t['addr:suburb'] || t['addr:neighbourhood'] || t['addr:quarter'] || '',
          phone: t.phone || t['contact:phone'] || '',
          whatsapp: t.whatsapp || t['contact:whatsapp'] || '',
          lat,
          lng,
          isOpen: ev.hoursVerified ? ev.isOpen : null,
          isOnDuty: false,
          hours: rawHours,
          hoursVerified: ev.hoursVerified,
          isRegistered: false,
          source: 'osm'
        });
        continue;
      }

      // Pour amenity=doctors, ne retenir que les vrais labos, centres d'imagerie, cliniques ou hôpitaux
      if ((am === 'doctors' || hc === 'doctor') && !/(labo|analyse|biolog|biom[eé]d|imagerie|radiolog|scanner|clinique|hopital|h[oô]pital|\bcma\b|\bcsi\b|centre\s+m[eé]dical|centre\s+de\s+sant[eé]|polyclinique|dispensaire)/i.test(rawName)) {
        continue;
      }

      if (!rawName && !hc && !am) continue;
      const cls = classifyFacilityType(t, rawName);
      const fallbackName = cls.actorType === 'lab'
        ? (cls.facility_type === 'imaging' ? 'Centre d\'Imagerie' : 'Laboratoire d\'Analyses')
        : (cls.facility_type === 'clinic' ? 'Clinique / Centre de Santé' : 'Hôpital');
      facilities.push({
        id: 'osm_fac_' + el.id,
        actorType: cls.actorType,
        facility_type: cls.facility_type,
        name: rawName || fallbackName,
        address: osmAddress(t) || t['addr:city'] || 'Cameroun',
        city: t['addr:city'] || '',
        quarter: t['addr:suburb'] || t['addr:neighbourhood'] || t['addr:quarter'] || '',
        phone: t.phone || t['contact:phone'] || '',
        whatsapp: t.whatsapp || t['contact:whatsapp'] || '',
        lat,
        lng,
        hours: rawHours,
        opening_hours: rawHours,
        isOpen: ev.hoursVerified ? ev.isOpen : null,
        hoursVerified: ev.hoursVerified,
        emergency_24_7: t.emergency === 'yes' || /24\/7|24h/i.test(rawHours),
        home_sampling: false,
        online_results: false,
        services: [],
        promotions: [],
        isRegistered: false,
        source: 'osm'
      });
    }
    return { pharmacies, facilities };
  }

  /**
   * Requête Overpass unifiée (v32.0) : récupère en UN SEUL appel les pharmacies,
   * laboratoires, centres d'imagerie, hôpitaux et cliniques de la zone (évite les 429
   * dus à deux requêtes simultanées depuis la même IP).
   */
  async function fetchOsmUnified(pos, radiusKm) {
    const bucketKm = radiusBucketKm(radiusKm);
    const phKey = Number(pos.lat).toFixed(2) + '_' + Number(pos.lng).toFixed(2) + '_r' + bucketKm;
    const facKey = 'fac_' + phKey;
    const now = Date.now();

    const mPh = osmMemo.get(phKey);
    const mFac = osmFacMemo.get(facKey);
    if (mPh && mFac && now - mPh.ts < OSM_TTL && now - mFac.ts < OSM_TTL) {
      return { pharmacies: refreshOsmStatuses(mPh.data), facilities: refreshOsmStatuses(mFac.data) };
    }

    try {
      const rawPh = localStorage.getItem(OSM_CACHE_PREFIX + phKey);
      const rawFac = localStorage.getItem(OSM_CACHE_PREFIX + facKey);
      if (rawPh && rawFac) {
        const oPh = JSON.parse(rawPh);
        const oFac = JSON.parse(rawFac);
        if (oPh && oFac && now - oPh.ts < OSM_TTL && now - oFac.ts < OSM_TTL && Array.isArray(oPh.data) && Array.isArray(oFac.data)) {
          osmMemo.set(phKey, oPh);
          osmFacMemo.set(facKey, oFac);
          return { pharmacies: refreshOsmStatuses(oPh.data), facilities: refreshOsmStatuses(oFac.data) };
        }
      }
    } catch (e) { /* ignore storage errors */ }

    if (osmUnifiedPending.has(phKey)) {
      return osmUnifiedPending.get(phKey);
    }

    const reqPromise = (async () => {
      const aroundM = Math.min(Math.max(bucketKm * 1000, 5000), 80000);
      const q = '[out:json][timeout:24];(' +
        'node["amenity"~"^(pharmacy|hospital|clinic|laboratory)$"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + ');' +
        'way["amenity"~"^(pharmacy|hospital|clinic|laboratory)$"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + ');' +
        'node["healthcare"~"^(pharmacy|hospital|clinic|centre|laboratory|diagnostic|imaging|sample_collection)$"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + ');' +
        'way["healthcare"~"^(pharmacy|hospital|clinic|centre|laboratory|diagnostic|imaging|sample_collection)$"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + ');' +
        'node["amenity"="doctors"](around:' + Math.min(aroundM, 25000) + ',' + pos.lat + ',' + pos.lng + ');' +
        ');out center tags 650;';

      for (const base of OVERPASS_MIRRORS) {
        try {
          const d = await fetchJson(base + '?data=' + encodeURIComponent(q), 13000);
          const parsed = parseUnifiedOsmElements(d.elements || []);
          const phEntry = { ts: now, data: parsed.pharmacies };
          const facEntry = { ts: now, data: parsed.facilities };
          osmMemo.set(phKey, phEntry);
          osmFacMemo.set(facKey, facEntry);
          writeOsmCache(phKey, phEntry);
          writeOsmCache(facKey, facEntry);
          return parsed;
        } catch (e) { /* miroir suivant */ }
      }
      return {
        pharmacies: mPh ? refreshOsmStatuses(mPh.data) : [],
        facilities: mFac ? refreshOsmStatuses(mFac.data) : []
      };
    })();

    osmUnifiedPending.set(phKey, reqPromise);
    try {
      return await reqPromise;
    } finally {
      osmUnifiedPending.delete(phKey);
    }
  }

  async function getOSM(pos, radiusKm) {
    const res = await fetchOsmUnified(pos, radiusKm);
    return res.pharmacies;
  }

  async function getRegisteredFacilities() {
    const now = Date.now();
    if (facRegCache.data && now - facRegCache.ts < REG_TTL * 3) return facRegCache.data;
    if (facRegCache.pending) return facRegCache.pending;
    if (!window.supabase || typeof window.supabase.rpc !== 'function') return facRegCache.data || [];

    facRegCache.pending = (async () => {
      try {
        const { data, error } = await window.supabase.rpc('get_public_facilities_directory');
        if (error || !Array.isArray(data)) throw error || new Error('empty');
        const list = data.map((f) => {
          const isLab = f.facility_type === 'laboratory' || f.facility_type === 'imaging';
          return {
            id: f.id,
            actorType: isLab ? 'lab' : 'hospital',
            facility_type: f.facility_type || 'hospital',
            name: f.name || (isLab ? 'Laboratoire d\'Analyses' : 'Hôpital'),
            address: f.address || [f.quarter, f.city].filter(Boolean).join(', ') || 'Cameroun',
            city: f.city || '',
            quarter: f.quarter || '',
            phone: f.phone || '',
            whatsapp: f.whatsapp || f.phone || '',
            lat: Number(f.lat),
            lng: Number(f.lng),
            hours: f.opening_hours || '',
            opening_hours: f.opening_hours || '',
            emergency_24_7: Boolean(f.emergency_24_7),
            home_sampling: Boolean(f.home_sampling),
            online_results: Boolean(f.online_results),
            services: Array.isArray(f.services) ? f.services : [],
            promotions: Array.isArray(f.promotions) ? f.promotions : [],
            license_number: f.license_number || '',
            verification_status: f.verification_status || 'verified',
            isRegistered: true,
            source: 'supabase'
          };
        }).filter((f) => Number.isFinite(f.lat) && Number.isFinite(f.lng) && (f.lat !== 0 || f.lng !== 0));
        facRegCache = { ts: now, data: list, pending: null };
        try { localStorage.setItem('pg_reg_facilities', JSON.stringify(list)); } catch (e) {}
        return list;
      } catch (e) {
        facRegCache.pending = null;
        if (facRegCache.data) return facRegCache.data;
        try { return JSON.parse(localStorage.getItem('pg_reg_facilities') || '[]'); } catch (_e2) { return []; }
      }
    })();
    return facRegCache.pending;
  }

  async function getOsmHealthFacilities(pos, radiusKm) {
    const res = await fetchOsmUnified(pos, radiusKm);
    return res.facilities;
  }

  async function loadFacilities(pos, onPartial, radiusKm) {
    const localFac = getLocalFacilities();
    const regCached = facRegCache.data || (() => { try { return JSON.parse(localStorage.getItem('pg_reg_facilities') || '[]'); } catch (e) { return []; } })();
    const bucketKm = radiusBucketKm(radiusKm);
    const osmKey = 'fac_' + Number(pos.lat).toFixed(2) + '_' + Number(pos.lng).toFixed(2) + '_r' + bucketKm;
    const osmCached = refreshOsmStatuses((osmFacMemo.get(osmKey) || {}).data || []);
    if (onPartial) {
      const partialAll = withDistance(merge([regCached, osmCached, localFac]), pos);
      onPartial({
        labs: partialAll.filter((f) => f.actorType === 'lab'),
        hospitals: partialAll.filter((f) => f.actorType === 'hospital'),
        all: partialAll
      });
    }
    const [reg, osm] = await Promise.all([getRegisteredFacilities(), getOsmHealthFacilities(pos, radiusKm)]);
    const all = withDistance(merge([reg, osm, localFac]), pos);
    return {
      labs: all.filter((f) => f.actorType === 'lab'),
      hospitals: all.filter((f) => f.actorType === 'hospital'),
      all
    };
  }

  async function loadAllHealthActors(pos, onPartial, radiusKm) {
    const [pharmacies, facs] = await Promise.all([
      load(pos, null, radiusKm),
      loadFacilities(pos, null, radiusKm)
    ]);
    const phTyped = pharmacies.map((p) => Object.assign({}, p, { actorType: 'pharmacy' }));
    const res = {
      pharmacies: phTyped,
      labs: facs.labs,
      hospitals: facs.hospitals,
      all: phTyped.concat(facs.all)
    };
    if (onPartial) onPartial(res);
    return res;
  }

  // ── Fusion + distances (déduplication fine ~220 m par type d'acteur pour ne pas masquer deux structures distinctes) ──
  const DEDUP_DEG = 0.002; // ≈ 220 m (au lieu de 0.01° ≈ 1.1 km)

  function merge(lists) {
    const out = [];
    const byName = new Map();
    for (const list of lists) {
      for (const p of list || []) {
        if (!p || !isFinite(p.lat) || !isFinite(p.lng)) continue;
        const baseNorm = norm(p.name);
        const k = baseNorm ? ((p.actorType || 'any') + ':' + baseNorm) : '';
        const prev = k ? byName.get(k) : null;
        if (prev && prev.some((q) => Math.abs(q.lat - p.lat) < DEDUP_DEG && Math.abs(q.lng - p.lng) < DEDUP_DEG)) continue;
        out.push(p);
        if (k) { if (prev) prev.push(p); else byName.set(k, [p]); }
      }
    }
    return out;
  }

  function withDistance(list, pos) {
    return list.map((p) => Object.assign({}, p, { distance: parseFloat(haversine(pos.lat, pos.lng, p.lat, p.lng).toFixed(1)) }));
  }

  /**
   * Rendu progressif : `onPartial` reçoit immédiatement les données disponibles
   * (locales + annuaire national Cameroun + caches), puis la promesse retourne la liste complète.
   */
  async function load(pos, onPartial, radiusKm) {
    const local = getLocal();
    const directory = getDirectoryPharmacies();
    const regCached = regCache.data || (() => { try { return JSON.parse(localStorage.getItem('pg_reg_pharmacies') || '[]'); } catch (e) { return []; } })();
    const bucketKm = radiusBucketKm(radiusKm);
    const osmKey = Number(pos.lat).toFixed(2) + '_' + Number(pos.lng).toFixed(2) + '_r' + bucketKm;
    const osmCached = refreshOsmStatuses((osmMemo.get(osmKey) || {}).data || []);
    if (onPartial) onPartial(withDistance(merge([regCached, local, osmCached, directory]), pos));
    const [reg, osm] = await Promise.all([getRegistered(), getOSM(pos, radiusKm)]);
    // Priorité : Officines inscrites > Curated local > Overpass temps réel > Référentiel national Cameroun
    return withDistance(merge([reg, local, osm, directory]), pos);
  }

  window.PGPharmacyService = {
    load,
    loadFacilities,
    loadAllHealthActors,
    getRegistered,
    getRegisteredFacilities,
    getLocalFacilities,
    fetchOsmUnified,
    getOSM,
    getOsmHealthFacilities,
    merge,
    withDistance,
    invalidate: () => { regCache = { ts: 0, data: null, pending: null }; facRegCache = { ts: 0, data: null, pending: null }; },
    haversine,
    evaluateOpeningHours,
    pruneOsmCache
  };
})();
