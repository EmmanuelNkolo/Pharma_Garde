/**
 * Pharma-Garde v26.0 — Module Partagé : Identité Professionnelle & Géolocalisation
 * • Référentiel des 58 chefs-lieux de départements du Cameroun (10 Régions)
 * • Calcul Haversine & modale d'identité / position GPS d'un acteur réel
 * • Anonymat strict des patients (zéro donnée personnelle ou GPS patient)
 * • Zéro pharmacie / délégué / grossiste fictif généré, zéro onclick inline
 * Expose : window.PGProGeo
 */
(function (window) {
  'use strict';

  const CAMEROON_DEPARTMENT_HUBS = {
    // 1. Adamaoua (5 départements)
    'Ngaoundéré': { lat: 7.3277, lng: 13.5847, dept: 'Vina', region: 'Adamaoua', label: 'Ngaoundéré (Vina)' },
    'Banyo': { lat: 6.7510, lng: 11.8037, dept: 'Mayo-Banyo', region: 'Adamaoua', label: 'Banyo (Mayo-Banyo)' },
    'Meiganga': { lat: 6.5167, lng: 14.3000, dept: 'Mbéré', region: 'Adamaoua', label: 'Meiganga (Mbéré)' },
    'Tibati': { lat: 6.4650, lng: 12.6284, dept: 'Djérem', region: 'Adamaoua', label: 'Tibati (Djérem)' },
    'Tignère': { lat: 7.3667, lng: 12.6500, dept: 'Faro-et-Déo', region: 'Adamaoua', label: 'Tignère (Faro-et-Déo)' },

    // 2. Centre (10 départements)
    'Yaoundé': { lat: 3.8480, lng: 11.5021, dept: 'Mfoundi', region: 'Centre', label: 'Yaoundé (Mfoundi)' },
    'Akonolinga': { lat: 3.7667, lng: 12.2500, dept: 'Nyong-et-Mfoumou', region: 'Centre', label: 'Akonolinga (Nyong-et-Mfoumou)' },
    'Bafia': { lat: 4.7500, lng: 11.2333, dept: 'Mbam-et-Inoubou', region: 'Centre', label: 'Bafia (Mbam-et-Inoubou)' },
    'Éséka': { lat: 3.6500, lng: 10.7667, dept: 'Nyong-et-Kéllé', region: 'Centre', label: 'Éséka (Nyong-et-Kéllé)' },
    'Mbalmayo': { lat: 3.5167, lng: 11.5000, dept: 'Nyong-et-So\'o', region: 'Centre', label: 'Mbalmayo (Nyong-et-So\'o)' },
    'Mfou': { lat: 3.7167, lng: 11.6333, dept: 'Méfou-et-Afamba', region: 'Centre', label: 'Mfou (Méfou-et-Afamba)' },
    'Monatélé': { lat: 4.2500, lng: 11.2000, dept: 'Lékié', region: 'Centre', label: 'Monatélé (Lékié)' },
    'Nanga-Eboko': { lat: 4.6833, lng: 12.3667, dept: 'Haute-Sanaga', region: 'Centre', label: 'Nanga-Eboko (Haute-Sanaga)' },
    'Ngoumou': { lat: 3.6333, lng: 11.3167, dept: 'Méfou-et-Akono', region: 'Centre', label: 'Ngoumou (Méfou-et-Akono)' },
    'Ntui': { lat: 4.4500, lng: 11.6333, dept: 'Mbam-et-Kim', region: 'Centre', label: 'Ntui (Mbam-et-Kim)' },

    // 3. Est (4 départements)
    'Bertoua': { lat: 4.5773, lng: 13.6846, dept: 'Lom-et-Djérem', region: 'Est', label: 'Bertoua (Lom-et-Djérem)' },
    'Abong-Mbang': { lat: 3.9833, lng: 13.1833, dept: 'Haut-Nyong', region: 'Est', label: 'Abong-Mbang (Haut-Nyong)' },
    'Batouri': { lat: 4.4333, lng: 14.3667, dept: 'Kadey', region: 'Est', label: 'Batouri (Kadey)' },
    'Yokadouma': { lat: 3.5167, lng: 15.0500, dept: 'Boumba-et-Ngoko', region: 'Est', label: 'Yokadouma (Boumba-et-Ngoko)' },

    // 4. Extrême-Nord (6 départements)
    'Maroua': { lat: 10.5956, lng: 14.3157, dept: 'Diamaré', region: 'Extrême-Nord', label: 'Maroua (Diamaré)' },
    'Kaélé': { lat: 10.1092, lng: 14.4508, dept: 'Mayo-Kani', region: 'Extrême-Nord', label: 'Kaélé (Mayo-Kani)' },
    'Kousséri': { lat: 12.0769, lng: 15.0306, dept: 'Logone-et-Chari', region: 'Extrême-Nord', label: 'Kousséri (Logone-et-Chari)' },
    'Mokolo': { lat: 10.7425, lng: 13.8022, dept: 'Mayo-Tsanaga', region: 'Extrême-Nord', label: 'Mokolo (Mayo-Tsanaga)' },
    'Mora': { lat: 11.0461, lng: 14.1401, dept: 'Mayo-Sava', region: 'Extrême-Nord', label: 'Mora (Mayo-Sava)' },
    'Yagoua': { lat: 10.3411, lng: 15.2329, dept: 'Mayo-Danay', region: 'Extrême-Nord', label: 'Yagoua (Mayo-Danay)' },

    // 5. Littoral (4 départements)
    'Douala': { lat: 4.0511, lng: 9.7085, dept: 'Wouri', region: 'Littoral', label: 'Douala (Wouri)' },
    'Édéa': { lat: 3.8000, lng: 10.1333, dept: 'Sanaga-Maritime', region: 'Littoral', label: 'Édéa (Sanaga-Maritime)' },
    'Nkongsamba': { lat: 4.9547, lng: 9.9404, dept: 'Moungo', region: 'Littoral', label: 'Nkongsamba (Moungo)' },
    'Yabassi': { lat: 4.4570, lng: 9.9682, dept: 'Nkam', region: 'Littoral', label: 'Yabassi (Nkam)' },

    // 6. Nord (4 départements)
    'Garoua': { lat: 9.3014, lng: 13.3977, dept: 'Bénoué', region: 'Nord', label: 'Garoua (Bénoué)' },
    'Guider': { lat: 9.9333, lng: 13.9467, dept: 'Mayo-Louti', region: 'Nord', label: 'Guider (Mayo-Louti)' },
    'Poli': { lat: 8.4833, lng: 13.2500, dept: 'Faro', region: 'Nord', label: 'Poli (Faro)' },
    'Tcholliré': { lat: 8.4000, lng: 14.1667, dept: 'Mayo-Rey', region: 'Nord', label: 'Tcholliré (Mayo-Rey)' },

    // 7. Nord-Ouest (7 départements)
    'Bamenda': { lat: 5.9597, lng: 10.1460, dept: 'Mezam', region: 'Nord-Ouest', label: 'Bamenda (Mezam)' },
    'Fundong': { lat: 6.2500, lng: 10.2667, dept: 'Boyo', region: 'Nord-Ouest', label: 'Fundong (Boyo)' },
    'Kumbo': { lat: 6.2000, lng: 10.6667, dept: 'Bui', region: 'Nord-Ouest', label: 'Kumbo (Bui)' },
    'Mbengwi': { lat: 6.0167, lng: 10.0000, dept: 'Momo', region: 'Nord-Ouest', label: 'Mbengwi (Momo)' },
    'Ndop': { lat: 6.0000, lng: 10.4167, dept: 'Ngoketunjia', region: 'Nord-Ouest', label: 'Ndop (Ngoketunjia)' },
    'Nkambé': { lat: 6.5833, lng: 10.6667, dept: 'Donga-Mantung', region: 'Nord-Ouest', label: 'Nkambé (Donga-Mantung)' },
    'Wum': { lat: 6.3833, lng: 10.0667, dept: 'Menchum', region: 'Nord-Ouest', label: 'Wum (Menchum)' },

    // 8. Ouest (8 départements)
    'Bafoussam': { lat: 5.4778, lng: 10.4176, dept: 'Mifi', region: 'Ouest', label: 'Bafoussam (Mifi)' },
    'Bafang': { lat: 5.1571, lng: 10.1771, dept: 'Haut-Nkam', region: 'Ouest', label: 'Bafang (Haut-Nkam)' },
    'Baham': { lat: 5.3308, lng: 10.3808, dept: 'Hauts-Plateaux', region: 'Ouest', label: 'Baham (Hauts-Plateaux)' },
    'Bandjoun': { lat: 5.3756, lng: 10.4126, dept: 'Koung-Khi', region: 'Ouest', label: 'Bandjoun (Koung-Khi)' },
    'Bangangté': { lat: 5.1408, lng: 10.5253, dept: 'Ndé', region: 'Ouest', label: 'Bangangté (Ndé)' },
    'Dschang': { lat: 5.4439, lng: 10.0533, dept: 'Menoua', region: 'Ouest', label: 'Dschang (Menoua)' },
    'Foumban': { lat: 5.7266, lng: 10.9016, dept: 'Noun', region: 'Ouest', label: 'Foumban (Noun)' },
    'Mbouda': { lat: 5.6261, lng: 10.2542, dept: 'Bamboutos', region: 'Ouest', label: 'Mbouda (Bamboutos)' },

    // 9. Sud (4 départements)
    'Ebolowa': { lat: 2.9000, lng: 11.1500, dept: 'Mvila', region: 'Sud', label: 'Ebolowa (Mvila)' },
    'Ambam': { lat: 2.3833, lng: 11.2833, dept: 'Vallée-du-Ntem', region: 'Sud', label: 'Ambam (Vallée-du-Ntem)' },
    'Kribi': { lat: 2.9405, lng: 9.9076, dept: 'Océan', region: 'Sud', label: 'Kribi (Océan)' },
    'Sangmélima': { lat: 2.9333, lng: 11.9833, dept: 'Dja-et-Lobo', region: 'Sud', label: 'Sangmélima (Dja-et-Lobo)' },

    // 10. Sud-Ouest (6 départements + Chef-lieu de Région)
    'Limbé': { lat: 4.0247, lng: 9.2032, dept: 'Fako', region: 'Sud-Ouest', label: 'Limbé (Fako)' },
    'Buéa': { lat: 4.1560, lng: 9.2632, dept: 'Fako (Chef-lieu Région)', region: 'Sud-Ouest', label: 'Buéa (Fako)' },
    'Bangem': { lat: 5.0167, lng: 9.8000, dept: 'Koupé-Manengouba', region: 'Sud-Ouest', label: 'Bangem (Koupé-Manengouba)' },
    'Kumba': { lat: 4.6363, lng: 9.4469, dept: 'Meme', region: 'Sud-Ouest', label: 'Kumba (Meme)' },
    'Mamfé': { lat: 5.7513, lng: 9.3137, dept: 'Manyu', region: 'Sud-Ouest', label: 'Mamfé (Manyu)' },
    'Menji': { lat: 5.6167, lng: 9.9333, dept: 'Lebialem', region: 'Sud-Ouest', label: 'Menji (Lebialem)' },
    'Mundemba': { lat: 4.9500, lng: 8.8667, dept: 'Ndian', region: 'Sud-Ouest', label: 'Mundemba (Ndian)' }
  };

  window.CAMEROON_DEPARTMENT_HUBS = CAMEROON_DEPARTMENT_HUBS;
  const CITY_COORDS = CAMEROON_DEPARTMENT_HUBS;

  let modalMapInstance = null;

  function esc(val) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') {
      return window.PGNetwork.escapeHtml(val);
    }
    if (val === null || val === undefined) return '';
    return String(val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function cleanDigits(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d.slice(0, 9);
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const a1 = Number(lat1), o1 = Number(lng1), a2 = Number(lat2), o2 = Number(lng2);
    if (!Number.isFinite(a1) || !Number.isFinite(o1) || !Number.isFinite(a2) || !Number.isFinite(o2)) return null;
    const R = 6371;
    const dLat = (a2 - a1) * Math.PI / 180;
    const dLng = (o2 - o1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(a1 * Math.PI / 180) * Math.cos(a2 * Math.PI / 180) *
              Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function getAllPharmacies() {
    if (window.DelegateApp && typeof window.DelegateApp.getLoadedPharmacies === 'function') {
      return window.DelegateApp.getLoadedPharmacies();
    }
    return [];
  }

  function normPlaceKey(s) {
    return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  const NORMALIZED_HUBS = Object.create(null);
  const CAMEROON_HUBS_LIST = Object.keys(CAMEROON_DEPARTMENT_HUBS).map((k) => {
    const h = CAMEROON_DEPARTMENT_HUBS[k];
    const entry = Object.assign({ name: k, city: k, department: h.dept }, h);
    NORMALIZED_HUBS[normPlaceKey(k)] = entry;
    return entry;
  });

  function lookupCityHub(name) {
    if (!name) return null;
    if (CITY_COORDS[name]) {
      const h = CITY_COORDS[name];
      return Object.assign({ name, city: name, department: h.dept }, h);
    }
    const nk = normPlaceKey(name);
    return NORMALIZED_HUBS[nk] || null;
  }

  function findNearestCameroonHub(lat, lng) {
    const a = Number(lat), o = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(o)) return null;
    let best = null;
    CAMEROON_HUBS_LIST.forEach((hub) => {
      const d = haversineKm(a, o, hub.lat, hub.lng);
      if (d !== null && (!best || d < best.distanceKm)) {
        best = Object.assign({ distanceKm: parseFloat(d.toFixed(1)) }, hub);
      }
    });
    return best;
  }

  function getViewerPosition() {
    try {
      const ws = sessionStorage.getItem('pharmagarde_wholesaler_session');
      if (ws) {
        const p = JSON.parse(ws);
        if (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))) {
          return { lat: Number(p.lat), lng: Number(p.lng), label: p.company_name || 'Mon Dépôt Grossiste' };
        }
      }
      const ph = sessionStorage.getItem('pharmagarde_pharmacy_session');
      if (ph) {
        const p = JSON.parse(ph);
        if (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))) {
          return { lat: Number(p.lat), lng: Number(p.lng), label: p.name || 'Mon Officine' };
        }
      }
      if (window.DelegateApp && typeof window.DelegateApp.getCurrentCoords === 'function') {
        const c = window.DelegateApp.getCurrentCoords();
        if (c && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng))) {
          return { lat: Number(c.lat), lng: Number(c.lng), label: 'Ma Position Délégué' };
        }
      }
      if (window.Geolocation && typeof window.Geolocation.getPosition === 'function') {
        const gp = window.Geolocation.getPosition();
        if (gp && Number.isFinite(Number(gp.lat)) && Number.isFinite(Number(gp.lng))) {
          return { lat: Number(gp.lat), lng: Number(gp.lng), label: 'Ma Position' };
        }
      }
      const lastFix = sessionStorage.getItem('pg_last_fix');
      if (lastFix) {
        const lf = JSON.parse(lastFix);
        if (lf && Number.isFinite(Number(lf.lat)) && Number.isFinite(Number(lf.lng))) {
          return { lat: Number(lf.lat), lng: Number(lf.lng), label: 'Ma Position' };
        }
      }
    } catch (e) {}
    return { lat: 4.0511, lng: 9.7085, label: 'Douala' };
  }

  function resolveActor(role, hints) {
    const h = hints || {};
    const r = String(role || h.role || 'pharmacy').toLowerCase();

    if (r === 'client' || r === 'patient') {
      return {
        role: 'client',
        name: h.name || 'Patient Anonyme',
        code: h.code || 'PG-XXXX',
        distanceKm: h.distanceKm || null
      };
    }

    const city = h.city || 'Douala';
    const cityHub = lookupCityHub(city) || CITY_COORDS['Douala'];
    const hasCoords = Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lng)) && (Number(h.lat) !== 0 || Number(h.lng) !== 0);
    const lat = hasCoords ? Number(h.lat) : cityHub.lat;
    const lng = hasCoords ? Number(h.lng) : cityHub.lng;
    const verified = Boolean(h.is_verified === true || h.verification_status === 'verified');

    if (r === 'wholesaler' || r === 'grossiste') {
      return {
        role: 'wholesaler',
        roleBadge: '🏭 Grossiste-Répartiteur B2B',
        verified,
        hasCoords,
        id: h.id || '',
        name: h.name || h.company_name || 'Grossiste-Répartiteur',
        manager_name: h.manager_name || 'Non renseigné',
        license_number: h.license_number || h.wholesaler_code || 'En cours de vérification',
        code: h.wholesaler_code || '',
        city,
        quarter: h.quarter || '',
        address: h.address || [h.quarter, city].filter(Boolean).join(', '),
        phone: cleanDigits(h.phone),
        whatsapp: cleanDigits(h.whatsapp || h.phone),
        hours: h.opening_hours || h.hours || 'Non précisés',
        lat,
        lng
      };
    }

    if (r === 'delegate' || r === 'delegue') {
      const labsText = Array.isArray(h.labs) && h.labs.length > 0 ? h.labs.join(', ') : (h.lab_name || 'Non renseigné');
      return {
        role: 'delegate',
        roleBadge: '💼 Délégué Médical',
        verified,
        hasCoords,
        id: h.id || '',
        name: h.name || 'Délégué Médical',
        manager_name: h.manager_name || `Laboratoire(s) : ${labsText}`,
        license_number: h.license_number || h.pro_card_number || h.code || 'Non renseigné',
        code: h.code || h.delegate_code || '',
        city,
        quarter: h.quarter || '',
        address: h.address || `Secteur ${city}`,
        phone: cleanDigits(h.phone),
        whatsapp: cleanDigits(h.whatsapp || h.phone),
        hours: 'Sur rendez-vous officine',
        lat,
        lng
      };
    }

    return {
      role: 'pharmacy',
      roleBadge: '🏥 Pharmacie d\'Officine',
      verified,
      hasCoords,
      id: h.id || '',
      name: h.name || 'Pharmacie d\'Officine',
      manager_name: h.manager_name || h.owner || 'Titulaire officine',
      license_number: h.license_number || h.license || 'Inscrite sur Pharma-Garde',
      code: h.code || '',
      city,
      quarter: h.quarter || '',
      address: h.address || [h.quarter, city].filter(Boolean).join(', '),
      phone: cleanDigits(h.phone),
      whatsapp: cleanDigits(h.whatsapp || h.phone),
      hours: h.hours || 'Non précisés',
      status: h.status || '',
      lat,
      lng
    };
  }

  function closeModal() {
    if (modalMapInstance) {
      try { modalMapInstance.remove(); } catch (e) {}
      modalMapInstance = null;
    }
    const existing = document.getElementById('pg-pro-geo-modal');
    if (existing) existing.remove();
  }

  function openActorModal(roleOrActor, maybeHints) {
    const actor = typeof roleOrActor === 'string'
      ? resolveActor(roleOrActor, maybeHints)
      : resolveActor(roleOrActor && roleOrActor.role, roleOrActor);

    closeModal();

    const modal = document.createElement('div');
    modal.id = 'pg-pro-geo-modal';
    modal.className = 'modal-overlay active';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.style.zIndex = '9600';

    if (actor.role === 'client' || actor.role === 'patient') {
      modal.innerHTML = `
        <div class="modal-content" style="max-width:440px;padding:26px;text-align:center;border:1px solid rgba(16,185,129,0.4);">
          <div style="font-size:44px;margin-bottom:10px;">🔒</div>
          <h3 style="font-size:17px;font-weight:900;color:#34d399;margin-bottom:8px;">
            Confidentialité &amp; Anonymat Patient Garantis
          </h3>
          <p style="font-size:13px;color:#cbd5e1;line-height:1.55;margin-bottom:16px;">
            Conformément à la charte de confidentialité médicale <strong>Pharma-Garde</strong>, l'identité personnelle et la position GPS exacte des patients ne sont jamais divulguées.
          </p>
          <div style="background:rgba(15,23,42,0.85);border:1px solid rgba(255,255,255,0.1);border-radius:10px;padding:12px;margin-bottom:16px;font-size:12.5px;color:#fbbf24;font-weight:700;">
            🪪 Code de retrait sécurisé : ${esc(actor.code || 'PG-XXXX')}
            ${actor.distanceKm ? `<div style="color:#94a3b8;margin-top:4px;font-weight:600;">📏 Distance approximative : ~${Number(actor.distanceKm).toFixed(1)} km</div>` : ''}
          </div>
          <button type="button" class="btn btn--primary btn--block" data-pg-geo-close="1">Compris</button>
        </div>
      `;
    } else {
      const viewer = getViewerPosition();
      const distKm = actor.hasCoords ? haversineKm(viewer.lat, viewer.lng, actor.lat, actor.lng) : null;
      const estMinutes = distKm !== null ? Math.max(2, Math.round((distKm / 30) * 60)) : null;
      const gmapsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(actor.lat + ',' + actor.lng)}`;
      const badgeLabel = actor.verified ? '✔️ COMPTE VÉRIFIÉ' : '📍 FICHE PROFESSIONNELLE';

      modal.innerHTML = `
        <div class="modal-content" style="max-width:640px;padding:0;border:1px solid rgba(16,185,129,0.45);box-shadow:0 24px 60px rgba(0,0,0,0.75);">
          <div class="modal-header" style="background:linear-gradient(135deg,#0f172a,#064e3b);padding:16px 20px;border-bottom:1px solid rgba(16,185,129,0.3);display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
            <div>
              <div style="display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:rgba(16,185,129,0.2);border:1px solid rgba(16,185,129,0.45);color:#34d399;font-size:11px;font-weight:800;margin-bottom:6px;">
                <span>${badgeLabel}</span>
                <span>•</span>
                <span>${esc(actor.roleBadge)}</span>
              </div>
              <h3 style="font-size:17px;font-weight:900;color:#ffffff;margin:0;">${esc(actor.name)}</h3>
              <div style="font-size:12.5px;color:#fbbf24;font-weight:700;margin-top:3px;">
                👤 ${esc(actor.manager_name)}
              </div>
            </div>
            <button type="button" class="btn btn--icon" data-pg-geo-close="1" aria-label="Fermer" style="color:#fff;">✕</button>
          </div>

          <div class="modal-body" style="padding:18px 20px 26px;">
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-bottom:14px;">
              <div style="background:rgba(15,23,42,0.8);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10.5px;color:#cbd5e1;text-transform:uppercase;font-weight:700;">Référence / Agrément</div>
                <div style="font-size:13.5px;font-weight:900;color:#34d399;margin-top:2px;">🪪 ${esc(actor.license_number)}</div>
              </div>
              <div style="background:rgba(15,23,42,0.8);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10.5px;color:#cbd5e1;text-transform:uppercase;font-weight:700;">Distance &amp; Trajet</div>
                <div style="font-size:13.5px;font-weight:900;color:#fbbf24;margin-top:2px;">
                  📍 ${distKm !== null ? `${distKm.toFixed(2)} km (~${estMinutes} min)` : esc(actor.city)}
                </div>
              </div>
              <div style="background:rgba(15,23,42,0.8);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10.5px;color:#cbd5e1;text-transform:uppercase;font-weight:700;">Adresse &amp; Localisation</div>
                <div style="font-size:12.5px;font-weight:700;color:#f8fafc;margin-top:2px;">${esc(actor.address)} (${esc(actor.city)})</div>
              </div>
              <div style="background:rgba(15,23,42,0.8);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 12px;">
                <div style="font-size:10.5px;color:#cbd5e1;text-transform:uppercase;font-weight:700;">Coordonnées GPS</div>
                <div style="font-size:12.5px;font-weight:800;color:#60a5fa;margin-top:2px;font-family:monospace;">
                  ${actor.hasCoords ? `${actor.lat.toFixed(6)}, ${actor.lng.toFixed(6)}` : `Centre ${esc(actor.city)}`}
                </div>
              </div>
            </div>

            <div style="border-radius:12px;overflow:hidden;border:1px solid rgba(16,185,129,0.35);height:240px;background:#090d16;position:relative;margin-bottom:14px;" id="pg-pro-geo-map-box"></div>

            <div style="display:flex;gap:10px;flex-wrap:wrap;">
              <a href="${gmapsUrl}" target="_blank" rel="noopener noreferrer" class="btn btn--primary" style="flex:1;min-width:170px;background:linear-gradient(135deg,#10b981,#059669);font-weight:800;text-decoration:none;text-align:center;">
                🧭 Itinéraire (Maps)
              </a>
              ${actor.whatsapp ? `
                <a href="https://wa.me/237${esc(actor.whatsapp)}" target="_blank" rel="noopener noreferrer" class="btn btn--secondary" style="flex:1;min-width:140px;border-color:rgba(16,185,129,0.45);color:#34d399;font-weight:800;text-decoration:none;text-align:center;">
                  💬 WhatsApp (+237 ${esc(actor.whatsapp)})
                </a>
              ` : ''}
              ${actor.phone ? `
                <a href="tel:+237${esc(actor.phone)}" class="btn btn--secondary" style="border-color:rgba(251,191,36,0.45);color:#fbbf24;font-weight:800;text-decoration:none;">
                  📞 Appeler
                </a>
              ` : ''}
            </div>
          </div>
        </div>
      `;
    }

    modal.addEventListener('click', (e) => {
      if (e.target === modal || (e.target.closest && e.target.closest('[data-pg-geo-close]'))) {
        closeModal();
      }
    });
    const onEsc = (e) => {
      if (e.key === 'Escape') {
        document.removeEventListener('keydown', onEsc);
        closeModal();
      }
    };
    document.addEventListener('keydown', onEsc);
    document.body.appendChild(modal);

    if (actor.role !== 'client' && actor.role !== 'patient') {
      const viewer = getViewerPosition();
      const distKm = actor.hasCoords ? haversineKm(viewer.lat, viewer.lng, actor.lat, actor.lng) : null;
      setTimeout(() => {
        const box = document.getElementById('pg-pro-geo-map-box');
        if (!box) return;
        if (typeof window.L !== 'undefined') {
          try {
            modalMapInstance = window.L.map('pg-pro-geo-map-box').setView([actor.lat, actor.lng], 14);
            window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
              attribution: '© OpenStreetMap · Pharma-Garde'
            }).addTo(modalMapInstance);

            const targetMarker = window.L.circleMarker([actor.lat, actor.lng], {
              radius: 11, fillColor: '#10b981', color: '#ffffff', weight: 3, fillOpacity: 0.95
            }).addTo(modalMapInstance);
            targetMarker.bindPopup(`<strong>${esc(actor.name)}</strong><br>${esc(actor.address)}`).openPopup();

            if (viewer && viewer.lat && viewer.lng && distKm !== null && distKm < 100) {
              window.L.circleMarker([viewer.lat, viewer.lng], {
                radius: 8, fillColor: '#fbbf24', color: '#0f172a', weight: 2, fillOpacity: 0.9
              }).addTo(modalMapInstance).bindPopup(`<strong>📍 ${esc(viewer.label)}</strong>`);
              window.L.polyline([[viewer.lat, viewer.lng], [actor.lat, actor.lng]], {
                color: '#fbbf24', weight: 2.5, dashArray: '6, 6'
              }).addTo(modalMapInstance);
              modalMapInstance.fitBounds([[viewer.lat, viewer.lng], [actor.lat, actor.lng]], { padding: [36, 36], maxZoom: 15 });
            }
          } catch (err) {}
        } else {
          const d = 0.005;
          const bbox = [actor.lng - d, actor.lat - d, actor.lng + d, actor.lat + d].join('%2C');
          box.innerHTML = `<iframe title="Position GPS" style="width:100%;height:100%;border:0;" src="https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${actor.lat}%2C${actor.lng}"></iframe>`;
        }
      }, 60);
    }
  }

  window.PGProGeo = {
    CITY_COORDS,
    CAMEROON_DEPARTMENT_HUBS: CAMEROON_HUBS_LIST,
    haversineKm,
    lookupCityHub,
    findNearestCameroonHub,
    getAllPharmacies,
    getViewerPosition,
    resolveActor,
    openActorModal,
    closeModal
  };
})(window);
