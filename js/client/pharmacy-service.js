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
    'https://overpass.kumi.systems/api/interpreter'
  ];

  let regCache = { ts: 0, data: null, pending: null };
  const osmMemo = new Map();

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
    return raw.map((p) => {
      const isOnDuty = !!p.isOnDuty;
      const ev = p.hours ? evaluateOpeningHours(p.hours) : { isOpen: null, hoursVerified: false };
      let isOpen = null;
      if (isOnDuty) isOpen = true;
      else if (p.isOpen === false) isOpen = false;
      else if (ev.hoursVerified) isOpen = ev.isOpen;
      return Object.assign({}, p, {
        isOpen,
        isOnDuty,
        hours: p.hours || '',
        hoursVerified: isOnDuty || ev.hoursVerified,
        isRegistered: false,
        source: 'local'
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
    if (r <= 15) return 17;
    return 23;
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

  async function getOSM(pos, radiusKm) {
    const bucketKm = radiusBucketKm(radiusKm);
    const key = Number(pos.lat).toFixed(2) + '_' + Number(pos.lng).toFixed(2) + '_r' + bucketKm;
    const now = Date.now();
    const m = osmMemo.get(key);
    if (m && now - m.ts < OSM_TTL) return refreshOsmStatuses(m.data);
    try {
      const raw = localStorage.getItem(OSM_CACHE_PREFIX + key);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && now - o.ts < OSM_TTL && Array.isArray(o.data)) {
          osmMemo.set(key, o);
          return refreshOsmStatuses(o.data);
        }
      }
    } catch (e) { /* ignore */ }

    const aroundM = Math.min(Math.max(bucketKm * 1000, 5000), 25000);
    const q = '[out:json][timeout:20];(node["amenity"="pharmacy"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + ');' +
      'way["amenity"="pharmacy"](around:' + aroundM + ',' + pos.lat + ',' + pos.lng + '););out center tags 400;';
    for (const base of OVERPASS_MIRRORS) {
      try {
        const d = await fetchJson(base + '?data=' + encodeURIComponent(q), 10000);
        const list = (d.elements || []).filter((el) => el.tags).map((el) => {
          const t = el.tags;
          const rawHours = String(t.opening_hours || '').trim();
          const ev = rawHours ? evaluateOpeningHours(rawHours) : { isOpen: null, hoursVerified: false };
          return {
            id: 'osm_' + el.id,
            name: t.name || t['name:fr'] || 'Pharmacie',
            address: osmAddress(t) || 'Adresse non renseignée',
            phone: t.phone || t['contact:phone'] || '',
            whatsapp: t.whatsapp || t['contact:whatsapp'] || '',
            lat: el.lat != null ? el.lat : (el.center && el.center.lat),
            lng: el.lon != null ? el.lon : (el.center && el.center.lon),
            isOpen: ev.hoursVerified ? ev.isOpen : null,
            isOnDuty: false,
            hours: rawHours,
            hoursVerified: ev.hoursVerified,
            isRegistered: false,
            source: 'osm'
          };
        }).filter((p) => p.lat && p.lng);
        const entry = { ts: now, data: list };
        osmMemo.set(key, entry);
        writeOsmCache(key, entry);
        return list;
      } catch (e) { /* miroir suivant */ }
    }
    return m ? refreshOsmStatuses(m.data) : [];
  }

  // ── Fusion + distances (déduplication fine ~220 m pour ne pas masquer deux vraies officines) ──
  const DEDUP_DEG = 0.002; // ≈ 220 m (au lieu de 0.01° ≈ 1.1 km)

  function merge(lists) {
    const out = [];
    const byName = new Map();
    for (const list of lists) {
      for (const p of list || []) {
        if (!p || !isFinite(p.lat) || !isFinite(p.lng)) continue;
        const k = norm(p.name);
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
   * (locales + caches), puis la promesse retourne la liste complète.
   */
  async function load(pos, onPartial, radiusKm) {
    const local = getLocal();
    const regCached = regCache.data || (() => { try { return JSON.parse(localStorage.getItem('pg_reg_pharmacies') || '[]'); } catch (e) { return []; } })();
    const bucketKm = radiusBucketKm(radiusKm);
    const osmKey = Number(pos.lat).toFixed(2) + '_' + Number(pos.lng).toFixed(2) + '_r' + bucketKm;
    const osmCached = refreshOsmStatuses((osmMemo.get(osmKey) || {}).data || []);
    if (onPartial) onPartial(withDistance(merge([regCached, local, osmCached]), pos));
    const [reg, osm] = await Promise.all([getRegistered(), getOSM(pos, radiusKm)]);
    // Les officines inscrites sont prioritaires (statut de garde réel)
    return withDistance(merge([reg, local, osm]), pos);
  }

  window.PGPharmacyService = {
    load,
    getRegistered,
    getOSM,
    merge,
    withDistance,
    invalidate,
    haversine,
    evaluateOpeningHours,
    pruneOsmCache
  };
})();
