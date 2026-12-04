/**
 * Pharma-Garde v12.0 — Moteur Partagé Laboratoires d'Analyses, Hôpitaux & Cliniques
 * ─────────────────────────────────────────────────────────────────────────────────
 * Utilisé par :
 *   • etablissement.html (Portail Gestion Laboratoires, Hôpitaux, Cliniques & Imagerie)
 *   • index.html         (Carte Patient : géolocalisation par rayon, services, promos & RDV)
 *
 * Expose : window.FacilityStore
 */
(function (window) {
  'use strict';

  const SESSION_KEY = 'pharmagarde_facility_session_v12';
  const DIR_KEY = 'pharmagarde_facilities_directory_v12';
  const BOOKINGS_KEY = 'pharmagarde_facility_bookings_v12';

  const DEFAULT_FACILITIES = [
    {
      id: 'fac_cpc_dla',
      facility_type: 'laboratory',
      name: 'Laboratoire d\'Analyses Médicales Pasteur Santé (Akwa)',
      director_name: 'Dr Biologiste Paul Essomba',
      license_number: 'MINSANTE-LAB-2019-014',
      city: 'Douala',
      quarter: 'Akwa',
      address: 'Boulevard de la Liberté, Akwa, Douala',
      lat: 4.0531,
      lng: 9.7012,
      phone: '699220140',
      whatsapp: '699220140',
      email: 'contact@labo-pasteur-dla.cm',
      opening_hours: '06:30 - 19:00 (Sam 07h-14h)',
      emergency_24_7: false,
      home_sampling: true,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 's1', name: 'NFS (Numération Formule Sanguine)', category: 'Hématologie', price: 4500, delay: '2h' },
        { id: 's2', name: 'Goutte Épaisse + TDR Paludisme', category: 'Parasitologie', price: 2500, delay: '45 min' },
        { id: 's3', name: 'Bilan Glycémie + HbA1c (Diabète)', category: 'Biochimie', price: 12000, delay: '3h' },
        { id: 's4', name: 'Bilan Hépatique & Rénal Complet', category: 'Biochimie', price: 18500, delay: '4h' },
        { id: 's5', name: 'Prélèvement à Domicile (Douala)', category: 'Service Mobile', price: 5000, delay: 'Sous 2h' }
      ],
      promotions: [
        { id: 'p1', title: 'Bilan Santé Complet Adulte -20%', desc: 'NFS + Glycémie + Cholestérol + Créatinine + Transaminases avec résultats WhatsApp/PDF.', price: 24000, badge: '-20%' }
      ]
    },
    {
      id: 'fac_lab_yassa',
      facility_type: 'laboratory',
      name: 'Laboratoire BioMed Express Yassa',
      director_name: 'Dr Sylvie Mballa',
      license_number: 'MINSANTE-LAB-2021-088',
      city: 'Douala',
      quarter: 'Yassa',
      address: 'Carrefour Yassa, Douala III',
      lat: 4.0065,
      lng: 9.8112,
      phone: '677910230',
      whatsapp: '677910230',
      email: 'labo.yassa@biomed-cm.com',
      opening_hours: '07:00 - 19:30',
      emergency_24_7: false,
      home_sampling: true,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 's10', name: 'Test Paludisme & Typhoïde (Widal)', category: 'Microbiologie', price: 4000, delay: '1h' },
        { id: 's11', name: 'Bilan Prénatal Complet', category: 'Maternité', price: 22000, delay: '4h' },
        { id: 's12', name: 'ECBU + Antibiogramme', category: 'Bactériologie', price: 9500, delay: '24h' }
      ],
      promotions: [
        { id: 'p10', title: 'Dépistage Diabète & Tension Gratuit', desc: 'Pour tout bilan sanguin complet effectué avant 11h.', price: 15000, badge: 'OFFRE' }
      ]
    },
    {
      id: 'fac_hosp_laquintinie',
      facility_type: 'hospital',
      name: 'Hôpital Général & Urgences de Douala',
      director_name: 'Direction Médicale',
      license_number: 'MINSANTE-HOP-001',
      city: 'Douala',
      quarter: 'Beedi / Makèpè',
      address: 'Avenue de l\'Hôpital Général, Douala',
      lat: 4.0842,
      lng: 9.7615,
      phone: '233370144',
      whatsapp: '699100200',
      email: 'urgences@hopital-dla.cm',
      opening_hours: '24h/24 · 7j/7',
      emergency_24_7: true,
      home_sampling: false,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 'h1', name: 'Urgences Médico-Chirurgicales 24h/24', category: 'Urgences', price: 5000, delay: 'Immédiat' },
        { id: 'h2', name: 'Scanner / IRM / Radiographie Numérique', category: 'Imagerie', price: 45000, delay: '2h' },
        { id: 'h3', name: 'Maternité & Néonatologie', category: 'Maternité', price: 15000, delay: '24h/24' },
        { id: 'h4', name: 'Pédiatrie & Cardiologie Spécialisée', category: 'Spécialités', price: 10000, delay: 'Sur RDV' }
      ],
      promotions: [
        { id: 'hp1', title: 'Campagne Prévention Cardiovasculaire', desc: 'ECG + Consultation Cardiologue + Bilan Lipidique.', price: 25000, badge: 'PRÉVENTION' }
      ]
    },
    {
      id: 'fac_clinic_bonapriso',
      facility_type: 'clinic',
      name: 'Polyclinique Bien-Être & Maternité Bonapriso',
      director_name: 'Dr Emmanuel Tchoua',
      license_number: 'MINSANTE-CLN-2018-042',
      city: 'Douala',
      quarter: 'Bonapriso',
      address: 'Rue Koloko, Bonapriso, Douala',
      lat: 4.0294,
      lng: 9.6961,
      phone: '696504030',
      whatsapp: '696504030',
      email: 'accueil@polyclinique-bienetre.cm',
      opening_hours: '24h/24 · 7j/7',
      emergency_24_7: true,
      home_sampling: true,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 'c1', name: 'Consultation Générale & Spécialisée', category: 'Consultations', price: 10000, delay: 'Immédiat' },
        { id: 'c2', name: 'Échographie 3D/4D & Obstétricale', category: 'Imagerie', price: 18000, delay: '30 min' },
        { id: 'c3', name: 'Hospitalisation VIP & Chirurgie', category: 'Chirurgie', price: 35000, delay: '24h/24' }
      ],
      promotions: [
        { id: 'cp1', title: 'Forfait Suivi Grossesse Sérénité', desc: '4 consultations prénatales + 2 échographies + bilans.', price: 65000, badge: 'PACK' }
      ]
    },
    {
      id: 'fac_lab_yaounde',
      facility_type: 'laboratory',
      name: 'Centre Biologique & Diagnostics Bastos (Yaoundé)',
      director_name: 'Dr Jean-Claude Atangana',
      license_number: 'MINSANTE-LAB-2017-009',
      city: 'Yaoundé',
      quarter: 'Bastos',
      address: 'Route Bastos, Yaoundé',
      lat: 3.8911,
      lng: 11.5156,
      phone: '694778899',
      whatsapp: '694778899',
      email: 'labo@biobastos-yde.cm',
      opening_hours: '06:30 - 19:00',
      emergency_24_7: false,
      home_sampling: true,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 'y1', name: 'Bilan Sanguin Complet & Sérologies', category: 'Biologie', price: 16000, delay: '3h' },
        { id: 'y2', name: 'Dosages Hormonaux (Thyroïde, Fertilité)', category: 'Hormonologie', price: 25000, delay: '6h' }
      ],
      promotions: [
        { id: 'yp1', title: 'Check-up Annuel Cadres -15%', desc: 'Bilan complet + prélèvement à domicile offert sur Yaoundé.', price: 32000, badge: '-15%' }
      ]
    },
    {
      id: 'fac_hosp_yde',
      facility_type: 'hospital',
      name: 'Centre Hospitalier & Clinique Centrale Yaoundé',
      director_name: 'Direction Médicale Yaoundé',
      license_number: 'MINSANTE-HOP-002',
      city: 'Yaoundé',
      quarter: 'Centre Ville',
      address: 'Avenue Henri Dunant, Yaoundé',
      lat: 3.8698,
      lng: 11.5122,
      phone: '222234020',
      whatsapp: '677112200',
      email: 'accueil@chc-yaounde.cm',
      opening_hours: '24h/24 · 7j/7',
      emergency_24_7: true,
      home_sampling: false,
      online_results: true,
      verification_status: 'verified',
      services: [
        { id: 'yh1', name: 'Urgences & Réanimation 24h/24', category: 'Urgences', price: 5000, delay: 'Immédiat' },
        { id: 'yh2', name: 'Imagerie Médicale & Scanner', category: 'Imagerie', price: 40000, delay: '2h' }
      ],
      promotions: []
    }
  ];

  function readLS(k, fb) { try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; } catch (e) { return fb; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }

  const DEFAULT_FACILITY_IDS = new Set(DEFAULT_FACILITIES.map((f) => f.id));

  function isDemoFacility(fac) {
    if (!fac) return true;
    if (fac.is_demo === true) return true;
    return DEFAULT_FACILITY_IDS.has(fac.id);
  }

  function stripFacilityPII(f) {
    if (!f) return f;
    const copy = Object.assign({}, f);
    delete copy.email;
    delete copy.user_id;
    delete copy.director_name;
    delete copy.subscription_plan;
    delete copy.subscription_expires_at;
    delete copy._local_pwd_hash;
    return copy;
  }

  function tagFacility(f) {
    return Object.assign({}, f, { is_demo: f.is_demo === true || DEFAULT_FACILITY_IDS.has(f.id) });
  }

  function getFacilities() {
    const saved = readLS(DIR_KEY, null);
    if (Array.isArray(saved) && saved.length > 0) return saved.map(tagFacility);
    const tagged = DEFAULT_FACILITIES.map(tagFacility);
    writeLS(DIR_KEY, tagged);
    return tagged.slice();
  }

  async function syncFacilities() {
    const local = getFacilities();
    if (!window.supabase) return local;
    try {
      // C3 : Annuaire public via RPC sécurisée (`verified` uniquement, zéro PII)
      const { data, error } = (typeof window.supabase.rpc === 'function')
        ? await window.supabase.rpc('get_public_facilities_directory')
        : { data: null, error: null };
      if (!error && Array.isArray(data) && data.length > 0) {
        const clean = data.slice(0, 200).map((f) => Object.assign({}, stripFacilityPII(f), { is_demo: false }));
        writeLS(DIR_KEY, clean);
        return clean;
      }
    } catch (e) {}
    return local;
  }

  function saveFacilityInDir(fac) {
    if (!fac || isDemoFacility(fac) || fac.verification_status !== 'verified') return getFacilities();
    const pub = stripFacilityPII(tagFacility(fac));
    const list = getFacilities().filter((x) => !isDemoFacility(x));
    const idx = list.findIndex((x) => x.id === pub.id);
    if (idx >= 0) list[idx] = Object.assign({}, list[idx], pub);
    else list.unshift(pub);
    writeLS(DIR_KEY, list.slice(0, 200));
    return list;
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (isDemoFacility(parsed)) return null;
      return parsed;
    } catch (e) { return null; }
  }

  function saveSession(fac, opts) {
    const clean = Object.assign({}, fac);
    delete clean._local_pwd_hash;
    const sessionOnly = !!(opts && opts.sessionOnly);
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(clean));
      if (sessionOnly) localStorage.removeItem(SESSION_KEY);
      else localStorage.setItem(SESSION_KEY, JSON.stringify(clean));
    } catch (e) {}
    saveFacilityInDir(clean);
  }

  function clearSession() {
    try {
      if (window.supabase && window.supabase.auth && typeof window.supabase.auth.signOut === 'function') {
        window.supabase.auth.signOut().catch(() => {});
      }
    } catch (e) {}
    try {
      sessionStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(BOOKINGS_KEY);
      localStorage.removeItem('pharmagarde_lab_orders_v13');
      localStorage.removeItem('pharmagarde_sil_sih_connector_v13');
    } catch (e) {}
  }

  async function verifyAuthSession() {
    if (!window.supabase || !window.supabase.auth) return null;
    try {
      const { data, error } = await window.supabase.auth.getSession();
      const user = data && data.session && data.session.user;
      if (error || !user) {
        clearSession();
        return null;
      }
      let row = null;
      const q1 = await window.supabase.from('health_facilities').select('*').eq('user_id', user.id).maybeSingle();
      if (!q1.error && q1.data) row = q1.data;
      if (!row) {
        const q2 = await window.supabase.from('health_facilities').select('*').eq('id', user.id).maybeSingle();
        if (!q2.error && q2.data) row = q2.data;
      }
      if (!row) {
        clearSession();
        return null;
      }
      saveSession(row);
      return row;
    } catch (e) {
      return null;
    }
  }

  async function registerFacility(p) {
    if (!p.name || !p.license_number || !p.email || !p.phone || !p.password) {
      throw new Error('Veuillez remplir tous les champs obligatoires (*).');
    }
    if (String(p.password).length < 8) {
      throw new Error('Le mot de passe doit contenir au moins 8 caractères.');
    }
    if (p.cgu_accepted !== true) {
      throw new Error('Vous devez accepter les CGU Établissement & la Charte de Confidentialité MINSANTE.');
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Connexion au serveur Supabase requise pour inscrire votre établissement.');
    }
    const cleanEmail = p.email.trim().toLowerCase();
    const { data: sData, error: signUpErr } = await window.supabase.auth.signUp({ email: cleanEmail, password: p.password });
    if (signUpErr || !sData || !sData.user || !sData.user.id) {
      throw new Error((signUpErr && signUpErr.message) || 'Impossible de créer le compte d\'authentification établissement.');
    }
    const uid = sData.user.id;
    const hub = (window.CAMEROON_DEPARTMENT_HUBS && window.CAMEROON_DEPARTMENT_HUBS[p.city]) || { lat: 4.0511, lng: 9.7085 };
    const cleanPhone = String(p.phone).replace(/\D/g, '').replace(/^(00)?237/, '');
    const fac = {
      id: uid,
      user_id: uid,
      facility_type: p.facility_type || 'laboratory',
      name: p.name.trim(),
      director_name: (p.director_name || '').trim(),
      license_number: p.license_number.trim().toUpperCase(),
      city: p.city || 'Douala',
      quarter: (p.quarter || '').trim(),
      address: `${(p.quarter || '').trim() ? p.quarter.trim() + ', ' : ''}${p.city || 'Douala'}`,
      lat: Number(p.lat) || hub.lat,
      lng: Number(p.lng) || hub.lng,
      phone: cleanPhone,
      whatsapp: String(p.whatsapp || cleanPhone).replace(/\D/g, '').replace(/^(00)?237/, ''),
      email: cleanEmail,
      opening_hours: p.opening_hours || '07:00 - 19:00',
      emergency_24_7: !!p.emergency_24_7,
      home_sampling: !!p.home_sampling,
      online_results: true,
      services: [],
      promotions: [],
      verification_status: 'pending',
      subscription_status: 'trial',
      cgu_accepted_at: new Date().toISOString(),
      created_at: new Date().toISOString()
    };
    const { error: dbErr } = await window.supabase.from('health_facilities').upsert([fac], { onConflict: 'id' });
    if (dbErr) {
      throw new Error(dbErr.message || 'Échec de l\'enregistrement de l\'établissement en base.');
    }
    saveSession(fac);
    return fac;
  }

  async function loginFacility(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) throw new Error('Email et mot de passe requis.');
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'authentification Supabase indisponible.');
    }
    const { data: authData, error: authErr } = await window.supabase.auth.signInWithPassword({ email: cleanEmail, password });
    if (authErr || !authData || !authData.user) {
      throw new Error('Identifiants invalides ou compte non confirmé.');
    }
    let row = null;
    const q1 = await window.supabase.from('health_facilities').select('*').eq('user_id', authData.user.id).maybeSingle();
    if (!q1.error && q1.data) row = q1.data;
    if (!row) {
      const q2 = await window.supabase.from('health_facilities').select('*').eq('id', authData.user.id).maybeSingle();
      if (!q2.error && q2.data) row = q2.data;
    }
    if (!row) {
      await window.supabase.auth.signOut().catch(() => {});
      throw new Error('Aucun établissement associé à ce compte. Veuillez inscrire votre établissement.');
    }
    saveSession(row);
    return row;
  }

  async function updateFacilityProfile(fac, updates) {
    if (!fac || !fac.id) throw new Error('Établissement non connecté.');
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Connexion au serveur Supabase requise pour enregistrer vos modifications.');
    }
    const { data, error } = await window.supabase
      .from('health_facilities')
      .update(updates)
      .eq('id', fac.id)
      .select('*')
      .single();
    if (error) {
      throw new Error(error.message || 'Échec de la mise à jour de l\'établissement sur le serveur.');
    }
    const updated = data || Object.assign({}, fac, updates);
    saveSession(updated);
    return updated;
  }

  function getBookings() { return readLS(BOOKINGS_KEY, []); }
  function saveBookings(list) { writeLS(BOOKINGS_KEY, list.slice(0, 100)); }

  async function syncBookings(facilityId) {
    if (!window.supabase || !facilityId) return getBookings();
    try {
      const { data, error } = await window.supabase
        .from('facility_bookings')
        .select('*')
        .eq('facility_id', facilityId)
        .order('created_at', { ascending: false })
        .limit(80);
      if (!error && Array.isArray(data)) {
        saveBookings(data);
        return data;
      }
    } catch (e) {}
    return getBookings();
  }

  async function syncPatientBookings() {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') return getBookings();
    try {
      const sid = (window.MedecinStore && typeof MedecinStore.getPatientSessionId === 'function')
        ? MedecinStore.getPatientSessionId()
        : (localStorage.getItem('pg_patient_uid_v12') || '');
      const { data, error } = await window.supabase.rpc('patient_get_facility_bookings', {
        p_session_id: sid
      });
      if (!error && Array.isArray(data)) {
        saveBookings(data);
        return data;
      }
    } catch (e) {}
    return getBookings();
  }

  async function bookFacilityService(payload) {
    if (!payload.facility_id || !payload.patient_name || !payload.service_name) {
      throw new Error('Établissement, nom du patient et service requis.');
    }
    if (DEFAULT_FACILITY_IDS.has(payload.facility_id)) {
      throw new Error('Cet établissement est un profil de démonstration non réservable.');
    }
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      throw new Error('Connexion au serveur Supabase requise pour enregistrer la réservation.');
    }
    const sid = (window.MedecinStore && typeof MedecinStore.getPatientSessionId === 'function')
      ? MedecinStore.getPatientSessionId()
      : (localStorage.getItem('pg_patient_uid_v12') || '');
    const reqPayload = {
      facility_id: payload.facility_id,
      patient_session_id: sid,
      patient_name: payload.patient_name.trim(),
      patient_phone: String(payload.patient_phone || '').replace(/\D/g, '').replace(/^(00)?237/, ''),
      service_name: payload.service_name,
      service_price: Number(payload.service_price) || 0,
      preferred_date: payload.preferred_date || new Date(Date.now() + 86400000).toISOString(),
      home_sampling: !!payload.home_sampling,
      notes: String(payload.notes || '').slice(0, 500)
    };
    const { data, error } = await window.supabase.rpc('patient_book_facility_service', { p_payload: reqPayload });
    if (error || !data) {
      throw new Error((error && error.message) || 'Impossible d\'enregistrer la réservation auprès de l\'établissement.');
    }
    const list = getBookings().slice();
    list.unshift(data);
    saveBookings(list);
    return data;
  }

  async function updateBookingStatus(id, status) {
    if (!id) throw new Error('Identifiant de réservation manquant.');
    if (!window.supabase) throw new Error('Connexion au serveur Supabase requise.');
    const { data, error } = await window.supabase
      .from('facility_bookings')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('*')
      .single();
    if (error) {
      throw new Error(error.message || 'Impossible de mettre à jour le statut de la réservation.');
    }
    const list = getBookings().slice();
    const idx = list.findIndex((b) => b.id === id);
    if (idx >= 0) list[idx] = data || Object.assign({}, list[idx], { status });
    saveBookings(list);
    return data || list[idx];
  }

  window.FacilityStore = {
    getFacilities,
    syncFacilities,
    isDemoFacility,
    saveFacilityInDir,
    loadSession,
    verifyAuthSession,
    saveSession,
    clearSession,
    registerFacility,
    loginFacility,
    updateFacilityProfile,
    getBookings,
    saveBookings,
    syncBookings,
    syncPatientBookings,
    bookFacilityService,
    updateBookingStatus
  };
})(window);

