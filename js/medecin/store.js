/**
 * Pharma-Garde v14.0 — Moteur Partagé Médecins Multi-Spécialités,
 *                      Disponibilités Temporisées Automatisées & Couverture 10 Régions Cameroun
 * ──────────────────────────────────────────────────────────────────────────────────────────────
 * • Multi-spécialités par médecin (`specialties: string[]` + `specialty` principale)
 * • Gestion fine des disponibilités & indisponibilités temporisées (durée précise + auto-bascule
 *   automatique vers le planning hebdomadaire à expiration, zéro action manuelle)
 * • Mode Aléatoire Rapide (« Consulter le premier médecin disponible ») + Filtre Spécialité +
 *   Couverture nationale 10 Régions (accent sur les Grands Spécialistes des Chefs-lieux de Régions)
 * • Cache mémoire O(1) pour réponses et filtrages instantanés (< 1 ms)
 * • Modèle financier : 2 600 FCFA (100 F NotchPay avant recherche + 2 500 F direct OM/MoMo médecin),
 *   session ouverte 48h, abonnement médecin 5 000 F/mois · 50 000 F/an (14j gratuits).
 *
 * Expose : window.MedecinStore
 */
(function (window) {
  'use strict';

  const DOC_SESSION_KEY = 'pharmagarde_doctor_session_v12';
  const DOC_DIR_KEY = 'pharmagarde_doctors_directory_v14';
  const LEGACY_DOC_DIR_KEY = 'pharmagarde_doctors_directory_v12';
  const CONSULT_KEY = 'pharmagarde_consultations_v12';
  const MSGS_KEY = 'pharmagarde_consult_msgs_v12';
  const RX_KEY = 'pharmagarde_signed_prescriptions_v12';
  const APPT_KEY = 'pharmagarde_doctor_appointments_v12';

  const CONSULT_TOTAL_FCFA = 2600;
  const PLATFORM_FEE_FCFA = 100;
  const DOCTOR_PAYOUT_FCFA = 2500;
  const SESSION_48H_MS = 48 * 60 * 60 * 1000;

  // Cache mémoire instantané (évite tout JSON.parse répétitif)
  const memCache = Object.create(null);

  const SPECIALTIES = [
    'Médecine Générale',
    'Pédiatrie',
    'Néonatologie',
    'Gynécologie-Obstétrique',
    'Cardiologie',
    'Médecine Interne',
    'Dermatologie & Vénéréologie',
    'Ophtalmologie',
    'ORL & Chirurgie Cervico-Faciale',
    'Neurologie',
    'Pneumologie',
    'Gastro-entérologie & Hépatologie',
    'Endocrinologie & Diabétologie',
    'Néphrologie',
    'Rhumatologie',
    'Urologie',
    'Chirurgie Générale',
    'Orthopédie & Traumatologie',
    'Psychiatrie & Bien-être Mental',
    'Oncologie Médicale',
    'Infectiologie & Médecine Tropicale',
    'Anesthésie-Réanimation & Urgences'
  ];

  // Les 10 Régions du Cameroun & leurs Chefs-Lieux (Pôles des Grands Spécialistes)
  const CAMEROON_REGIONS = [
    { region: 'Littoral', capital: 'Douala', lat: 4.0511, lng: 9.7085, hubs: ['Douala', 'Edéa', 'Nkongsamba', 'Yabassi'] },
    { region: 'Centre', capital: 'Yaoundé', lat: 3.8667, lng: 11.5167, hubs: ['Yaoundé', 'Mbalmayo', 'Bafia', 'Obala', 'Eséka', 'Mfou'] },
    { region: 'Ouest', capital: 'Bafoussam', lat: 5.4778, lng: 10.4176, hubs: ['Bafoussam', 'Dschang', 'Mbouda', 'Bangangté', 'Foumban', 'Bafang'] },
    { region: 'Nord-Ouest', capital: 'Bamenda', lat: 5.9631, lng: 10.1591, hubs: ['Bamenda', 'Kumbo', 'Wum', 'Ndop', 'Mbengwi'] },
    { region: 'Sud-Ouest', capital: 'Buéa', lat: 4.1560, lng: 9.2320, hubs: ['Buéa', 'Limbé', 'Kumba', 'Mamfé', 'Tiko'] },
    { region: 'Nord', capital: 'Garoua', lat: 9.3014, lng: 13.3977, hubs: ['Garoua', 'Guider', 'Poli', 'Tcholliré'] },
    { region: 'Extrême-Nord', capital: 'Maroua', lat: 10.5956, lng: 14.3247, hubs: ['Maroua', 'Kousséri', 'Mokolo', 'Mora', 'Yagoua', 'Kaélé'] },
    { region: 'Adamaoua', capital: 'Ngaoundéré', lat: 7.3167, lng: 13.5833, hubs: ['Ngaoundéré', 'Meiganga', 'Tibati', 'Banyo', 'Tignère'] },
    { region: 'Est', capital: 'Bertoua', lat: 4.5773, lng: 13.6846, hubs: ['Bertoua', 'Batouri', 'Abong-Mbang', 'Yokadouma'] },
    { region: 'Sud', capital: 'Ebolowa', lat: 2.9000, lng: 11.1500, hubs: ['Ebolowa', 'Kribi', 'Sangmélima', 'Ambam'] }
  ];

  const REGIONAL_CAPITALS = new Set(CAMEROON_REGIONS.map((r) => r.capital.toLowerCase()));

  const AVAILABILITY_DURATIONS = [
    { minutes: 0, label: '🤖 Automatique (selon mon planning hebdo)' },
    { minutes: 30, label: '⏱️ Pendant 30 minutes' },
    { minutes: 60, label: '⏱️ Pendant 1 heure' },
    { minutes: 120, label: '⏱️ Pendant 2 heures' },
    { minutes: 240, label: '⏱️ Pendant 4 heures' },
    { minutes: 480, label: '⏱️ Pendant 8 heures' },
    { minutes: 720, label: '⏱️ Pendant 12 heures' },
    { minutes: 1440, label: '📅 Pendant 24 heures (1 jour)' },
    { minutes: 2880, label: '📅 Pendant 48 heures (2 jours)' },
    { minutes: 10080, label: '📅 Pendant 7 jours (congé / mission)' }
  ];

  const DEMO_SIG_SVG = 'data:image/svg+xml;utf8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="72" viewBox="0 0 240 72"><path d="M18 52 C32 14, 54 14, 48 48 C44 62, 68 22, 86 38 C98 48, 114 26, 132 42 C148 54, 174 22, 218 36" fill="none" stroke="#0f172a" stroke-width="2.6" stroke-linecap="round"/><path d="M24 60 L214 54" stroke="#0d9488" stroke-width="1.2" opacity="0.6"/></svg>'
  );

  const DEFAULT_SCHEDULE = {
    lun: { active: true, start: '07:30', end: '21:00' },
    mar: { active: true, start: '07:30', end: '21:00' },
    mer: { active: true, start: '07:30', end: '21:00' },
    jeu: { active: true, start: '07:30', end: '21:00' },
    ven: { active: true, start: '07:30', end: '21:00' },
    sam: { active: true, start: '08:30', end: '19:00' },
    dim: { active: true, start: '09:00', end: '16:00' }
  };

  // Annuaire National Initial : Grands Spécialistes multi-spécialités dans les 10 Chefs-lieux de Régions du Cameroun
  const DEFAULT_DOCTORS = [
    {
      id: 'doc_kamga_dla',
      title: 'Dr',
      full_name: 'Hervé Kamga Fotso',
      specialty: 'Médecine Générale',
      specialties: ['Médecine Générale', 'Infectiologie & Médecine Tropicale'],
      onmc_number: 'ONMC-2017-4821',
      cni_number: '114288901',
      diploma_title: 'Doctorat d\'État en Médecine (FMSB Yaoundé I)',
      university: 'Université de Yaoundé I',
      graduation_year: 2016,
      clinic_name: 'Cabinet Médical Bonapriso Santé',
      region: 'Littoral',
      city: 'Douala',
      quarter: 'Bonapriso',
      is_regional_capital: true,
      address: 'Rue Tokoto, Bonapriso, Douala',
      lat: 4.0278, lng: 9.6982,
      phone: '699412580', whatsapp: '699412580', payout_phone: '699412580', payout_operator: 'om',
      email: 'dr.kamga@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 6 * 3600000).toISOString(),
      availability_note: 'Téléconsultation rapide & suivi paludisme/infections',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'annual'
    },
    {
      id: 'doc_nguefack_dla',
      title: 'Pr',
      full_name: 'Alain Nguefack Tchoumi',
      specialty: 'Cardiologie',
      specialties: ['Cardiologie', 'Médecine Interne'],
      onmc_number: 'ONMC-2012-2194',
      cni_number: '108451209',
      diploma_title: 'Agrégation Cardiologie & Médecine Vasculaire',
      university: 'Université de Douala (FMSP)',
      graduation_year: 2011,
      clinic_name: 'Institut Cardiovasculaire Akwa (CHU Douala)',
      region: 'Littoral',
      city: 'Douala',
      quarter: 'Akwa',
      is_regional_capital: true,
      address: 'Boulevard de la Liberté, Akwa, Douala',
      lat: 4.0518, lng: 9.7048,
      phone: '694552100', whatsapp: '694552100', payout_phone: '694552100', payout_operator: 'om',
      email: 'pr.nguefack@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 4 * 3600000).toISOString(),
      availability_note: 'HTA, palpitations, ECG & suivi cardiaque',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'annual'
    },
    {
      id: 'doc_mbarga_yde',
      title: 'Dr',
      full_name: 'Clarisse Mbarga Owona',
      specialty: 'Pédiatrie',
      specialties: ['Pédiatrie', 'Néonatologie'],
      onmc_number: 'ONMC-2019-5310',
      cni_number: '118903421',
      diploma_title: 'DES Pédiatrie & Néonatologie (FMSB)',
      university: 'Université de Yaoundé I',
      graduation_year: 2018,
      clinic_name: 'Pôle Pédiatrique Bastos (Hôpital Gynéco-Obstétrique)',
      region: 'Centre',
      city: 'Yaoundé',
      quarter: 'Bastos',
      is_regional_capital: true,
      address: 'Avenue Rosa Parks, Bastos, Yaoundé',
      lat: 3.8924, lng: 11.5142,
      phone: '677823190', whatsapp: '677823190', payout_phone: '677823190', payout_operator: 'momo',
      email: 'dr.mbarga@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 5 * 3600000).toISOString(),
      availability_note: 'Nourrissons, fièvres infantiles & calendrier vaccinal',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_ebongue_yde',
      title: 'Dr',
      full_name: 'Nadine Ebongue Ndongo',
      specialty: 'Gynécologie-Obstétrique',
      specialties: ['Gynécologie-Obstétrique', 'Endocrinologie & Diabétologie'],
      onmc_number: 'ONMC-2020-6044',
      cni_number: '121044782',
      diploma_title: 'DES Gynécologie-Obstétrique (FMSB)',
      university: 'Université de Yaoundé I',
      graduation_year: 2019,
      clinic_name: 'Centre Mère-Enfant Nlongkak',
      region: 'Centre',
      city: 'Yaoundé',
      quarter: 'Nlongkak',
      is_regional_capital: true,
      address: 'Carrefour Nlongkak, Yaoundé',
      lat: 3.8781, lng: 11.5229,
      phone: '675339011', whatsapp: '675339011', payout_phone: '675339011', payout_operator: 'momo',
      email: 'dr.ebongue@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 3 * 3600000).toISOString(),
      availability_note: 'Suivi grossesse, fertilité & diabète gestationnel',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_fokou_baf',
      title: 'Pr',
      full_name: 'Samuel Fokou Talla',
      specialty: 'Gastro-entérologie & Hépatologie',
      specialties: ['Gastro-entérologie & Hépatologie', 'Médecine Interne', 'Endocrinologie & Diabétologie'],
      onmc_number: 'ONMC-2014-3120',
      cni_number: '110338219',
      diploma_title: 'DES Hépato-Gastro-Entérologie & Médecine Interne',
      university: 'Université de Dschang / Yaoundé I',
      graduation_year: 2013,
      clinic_name: 'Hôpital Régional de Bafoussam',
      region: 'Ouest',
      city: 'Bafoussam',
      quarter: 'Tamdja',
      is_regional_capital: true,
      address: 'Quartier Tamdja, Bafoussam',
      lat: 5.4778, lng: 10.4176,
      phone: '699741022', whatsapp: '699741022', payout_phone: '699741022', payout_operator: 'om',
      email: 'pr.fokou@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 4 * 3600000).toISOString(),
      availability_note: 'Ulcères, hépatites, diabète & bilans digestifs',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'annual'
    },
    {
      id: 'doc_nfor_bda',
      title: 'Dr',
      full_name: 'Grace Nfor Che',
      specialty: 'Dermatologie & Vénéréologie',
      specialties: ['Dermatologie & Vénéréologie', 'Médecine Générale'],
      onmc_number: 'ONMC-2018-4982',
      cni_number: '116220944',
      diploma_title: 'MD & Specialist Dermatology (UB Buea)',
      university: 'University of Buea',
      graduation_year: 2017,
      clinic_name: 'Regional Hospital Bamenda Clinic',
      region: 'Nord-Ouest',
      city: 'Bamenda',
      quarter: 'Commercial Avenue',
      is_regional_capital: true,
      address: 'Commercial Avenue, Bamenda',
      lat: 5.9631, lng: 10.1591,
      phone: '677409812', whatsapp: '677409812', payout_phone: '677409812', payout_operator: 'momo',
      email: 'dr.nfor@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: 'Bilingue FR/EN · Dermatologie clinique',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_hamadou_gar',
      title: 'Dr',
      full_name: 'Ibrahima Hamadou Bello',
      specialty: 'Pneumologie',
      specialties: ['Pneumologie', 'Infectiologie & Médecine Tropicale', 'Médecine Générale'],
      onmc_number: 'ONMC-2016-4012',
      cni_number: '113870415',
      diploma_title: 'DES Pneumologie & Allergologie (Hôpital Régional Garoua)',
      university: 'Université de Garoua / Yaoundé I',
      graduation_year: 2015,
      clinic_name: 'Hôpital Général de Garoua',
      region: 'Nord',
      city: 'Garoua',
      quarter: 'Plateau',
      is_regional_capital: true,
      address: 'Quartier Plateau, Garoua',
      lat: 9.3014, lng: 13.3977,
      phone: '698114509', whatsapp: '698114509', payout_phone: '698114509', payout_operator: 'om',
      email: 'dr.hamadou@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: new Date(Date.now() + 7 * 3600000).toISOString(),
      availability_note: 'Asthme, allergies respiratoires & infections tropicales',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'annual'
    },
    {
      id: 'doc_ewane_buea',
      title: 'Dr',
      full_name: 'Victor Ewane Lyonga',
      specialty: 'Neurologie',
      specialties: ['Neurologie', 'Psychiatrie & Bien-être Mental', 'Ophtalmologie'],
      onmc_number: 'ONMC-2015-3788',
      cni_number: '112004871',
      diploma_title: 'Fellowship Neurology & Neuro-Ophthalmology',
      university: 'University of Buea (FHS)',
      graduation_year: 2014,
      clinic_name: 'Buea Regional Specialist Center',
      region: 'Sud-Ouest',
      city: 'Buéa',
      quarter: 'Molyko',
      is_regional_capital: true,
      address: 'Molyko High Street, Buéa',
      lat: 4.1560, lng: 9.2320,
      phone: '674908123', whatsapp: '674908123', payout_phone: '674908123', payout_operator: 'momo',
      email: 'dr.ewane@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: 'Migraines, troubles du sommeil, stress & AVC',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_amina_mar',
      title: 'Dr',
      full_name: 'Amina Oumarou Sadou',
      specialty: 'Ophtalmologie',
      specialties: ['Ophtalmologie', 'ORL & Chirurgie Cervico-Faciale'],
      onmc_number: 'ONMC-2019-5601',
      cni_number: '119442010',
      diploma_title: 'DES Ophtalmologie & ORL',
      university: 'Université de Yaoundé I',
      graduation_year: 2018,
      clinic_name: 'Hôpital Régional de Maroua',
      region: 'Extrême-Nord',
      city: 'Maroua',
      quarter: 'Domayo',
      is_regional_capital: true,
      address: 'Quartier Domayo, Maroua',
      lat: 10.5956, lng: 14.3247,
      phone: '695332198', whatsapp: '695332198', payout_phone: '695332198', payout_operator: 'om',
      email: 'dr.amina@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'busy',
      availability_until: new Date(Date.now() + 45 * 60000).toISOString(),
      availability_note: 'En consultation cabinet — libre sous 45 min',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_aboubakar_ngd',
      title: 'Dr',
      full_name: 'Aboubakar Nana Mohamadou',
      specialty: 'Urologie',
      specialties: ['Urologie', 'Néphrologie', 'Chirurgie Générale'],
      onmc_number: 'ONMC-2016-4299',
      cni_number: '115091823',
      diploma_title: 'DES Urologie & Néphrologie',
      university: 'Université de Yaoundé I',
      graduation_year: 2015,
      clinic_name: 'Hôpital Régional de Ngaoundéré',
      region: 'Adamaoua',
      city: 'Ngaoundéré',
      quarter: 'Dang / Centre',
      is_regional_capital: true,
      address: 'Centre Ville, Ngaoundéré',
      lat: 7.3167, lng: 13.5833,
      phone: '696883104', whatsapp: '696883104', payout_phone: '696883104', payout_operator: 'om',
      email: 'dr.aboubakar@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: 'Urologie, calculs rénaux & bilans prostatiques',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'annual'
    },
    {
      id: 'doc_mbida_ber',
      title: 'Dr',
      full_name: 'Christian Mbida Ze',
      specialty: 'Orthopédie & Traumatologie',
      specialties: ['Orthopédie & Traumatologie', 'Rhumatologie', 'Médecine Générale'],
      onmc_number: 'ONMC-2018-5092',
      cni_number: '117552901',
      diploma_title: 'DES Orthopédie, Traumatologie & Rhumatologie',
      university: 'Université de Yaoundé I',
      graduation_year: 2017,
      clinic_name: 'Hôpital Régional de Bertoua / Ebolowa',
      region: 'Est',
      city: 'Bertoua',
      quarter: 'Mokolo II',
      is_regional_capital: true,
      address: 'Avenue de l\'Hôpital Régional, Bertoua',
      lat: 4.5773, lng: 13.6846,
      phone: '697441820', whatsapp: '697441820', payout_phone: '697441820', payout_operator: 'om',
      email: 'dr.mbida@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: 'Douleurs articulaires, lombalgies & traumatologie',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    },
    {
      id: 'doc_mvondo_ebo',
      title: 'Dr',
      full_name: 'Estelle Mvondo Ntyam',
      specialty: 'Endocrinologie & Diabétologie',
      specialties: ['Endocrinologie & Diabétologie', 'Médecine Générale', 'Pédiatrie'],
      onmc_number: 'ONMC-2020-6218',
      cni_number: '122190441',
      diploma_title: 'DES Endocrinologie & Diabétologie',
      university: 'Université de Yaoundé I',
      graduation_year: 2019,
      clinic_name: 'Hôpital Régional d\'Ebolowa',
      region: 'Sud',
      city: 'Ebolowa',
      quarter: 'Nko\'ovos',
      is_regional_capital: true,
      address: 'Quartier Nko\'ovos, Ebolowa',
      lat: 2.9000, lng: 11.1500,
      phone: '678550192', whatsapp: '678550192', payout_phone: '678550192', payout_operator: 'momo',
      email: 'dr.mvondo@pharmagarde.cm',
      signature_data_url: DEMO_SIG_SVG,
      consultation_hours: DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: 'Diabète, thyroïde, nutrition & médecine familiale',
      auto_schedule_enabled: true,
      verification_status: 'verified', subscription_status: 'active', subscription_plan: 'monthly'
    }
  ];

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const CM_MOMO_OM_RE = /^(65[0-9]|67[0-9]|68[0-36-9]|69[0-9])\d{6}$/;
  const SAFE_SIG_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]{16,}$/;

  function normalizeCmPhone(raw) {
    return String(raw || '').replace(/\D/g, '').replace(/^(00)?237/, '');
  }

  function isValidCmMobileMoney(raw) {
    return CM_MOMO_OM_RE.test(normalizeCmPhone(raw));
  }

  function sanitizeSignatureDataUrl(url) {
    const s = String(url || '').trim();
    if (SAFE_SIG_RE.test(s) && s.length <= 280000) return s;
    return '';
  }

  function stripDoctorPII(doc) {
    if (!doc) return doc;
    const copy = Object.assign({}, doc);
    delete copy.cni_number;
    delete copy.payout_phone;
    delete copy.payout_operator;
    delete copy.signature_data_url;
    delete copy.email;
    delete copy.license_doc_path;
    delete copy._local_pwd_hash;
    return copy;
  }

  function readLS(key, fallback) {
    if (Object.prototype.hasOwnProperty.call(memCache, key)) return memCache[key];
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        memCache[key] = parsed;
        return parsed;
      }
    } catch (e) {}
    return fallback;
  }
  function writeLS(key, val) {
    memCache[key] = val;
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {}
  }

  function resolveRegionInfo(cityName, explicitRegion) {
    const cLower = String(cityName || '').trim().toLowerCase();
    for (let i = 0; i < CAMEROON_REGIONS.length; i++) {
      const r = CAMEROON_REGIONS[i];
      if (r.capital.toLowerCase() === cLower) return { region: r.region, isCapital: true, lat: r.lat, lng: r.lng };
      if (r.hubs.some((h) => h.toLowerCase() === cLower)) return { region: r.region, isCapital: false, lat: r.lat, lng: r.lng };
    }
    if (explicitRegion) {
      const found = CAMEROON_REGIONS.find((r) => r.region.toLowerCase() === String(explicitRegion).toLowerCase());
      if (found) return { region: found.region, isCapital: REGIONAL_CAPITALS.has(cLower), lat: found.lat, lng: found.lng };
    }
    return { region: explicitRegion || 'Littoral', isCapital: REGIONAL_CAPITALS.has(cLower), lat: 4.0511, lng: 9.7085 };
  }

  function getDoctorSpecialties(doc) {
    if (!doc) return ['Médecine Générale'];
    if (Array.isArray(doc.specialties) && doc.specialties.length > 0) {
      return Array.from(new Set(doc.specialties.map((s) => String(s || '').trim()).filter(Boolean)));
    }
    return [doc.specialty || 'Médecine Générale'];
  }

  const DEFAULT_DOCTOR_IDS = new Set(DEFAULT_DOCTORS.map((d) => d.id));

  function isDemoDoctor(doc) {
    if (!doc) return true;
    if (doc.is_demo === true) return true;
    return DEFAULT_DOCTOR_IDS.has(doc.id);
  }

  function normalizeDoctor(doc) {
    const specs = getDoctorSpecialties(doc);
    const regInfo = resolveRegionInfo(doc.city, doc.region);
    const isDemo = doc.is_demo === true || DEFAULT_DOCTOR_IDS.has(doc.id);
    return Object.assign({}, doc, {
      specialty: specs[0],
      specialties: specs,
      region: doc.region || regInfo.region,
      is_regional_capital: typeof doc.is_regional_capital === 'boolean' ? doc.is_regional_capital : regInfo.isCapital,
      is_demo: isDemo
    });
  }

  // ── Annuaire Médecins National (fusion v12 + v14, 0 ms) ────────
  function getDoctors() {
    let saved = readLS(DOC_DIR_KEY, null);
    if (!Array.isArray(saved) || saved.length === 0) {
      const legacy = readLS(LEGACY_DOC_DIR_KEY, []);
      const merged = DEFAULT_DOCTORS.map(normalizeDoctor);
      (Array.isArray(legacy) ? legacy : []).forEach((d) => {
        if (d && !merged.some((m) => m.id === d.id || (m.email && d.email && m.email === d.email))) {
          merged.unshift(normalizeDoctor(d));
        }
      });
      writeLS(DOC_DIR_KEY, merged);
      saved = merged;
    }
    return saved;
  }

  async function syncDoctors() {
    const local = getDoctors();
    if (!window.supabase) return local;
    try {
      // v20.0 : Annuaire public via RPC sécurisée sans PII (cni_number / payout_phone / email protégés)
      const { data, error } = (typeof window.supabase.rpc === 'function')
        ? await window.supabase.rpc('get_public_doctors_directory')
        : { data: null, error: null };
      if (!error && Array.isArray(data) && data.length > 0) {
        const merged = data.map(normalizeDoctor);
        local.forEach((d) => {
          if (!merged.some((m) => m.id === d.id || (m.email && m.email === d.email))) merged.push(normalizeDoctor(d));
        });
        writeLS(DOC_DIR_KEY, merged);
        return merged;
      }
    } catch (e) {}
    return local;
  }

  function saveDoctorInDirectory(doc) {
    const norm = stripDoctorPII(normalizeDoctor(doc));
    const list = getDoctors().slice();
    const idx = list.findIndex((d) => d.id === norm.id);
    if (idx >= 0) list[idx] = Object.assign({}, list[idx], norm);
    else list.unshift(norm);
    writeLS(DOC_DIR_KEY, list);
    return list;
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(DOC_SESSION_KEY) || localStorage.getItem(DOC_SESSION_KEY);
      if (!raw) return null;
      const parsed = normalizeDoctor(JSON.parse(raw));
      if (isDemoDoctor(parsed)) return null;
      return parsed;
    } catch (e) { return null; }
  }
  function saveSession(doc, opts) {
    const norm = normalizeDoctor(doc);
    delete norm._local_pwd_hash;
    const sessionOnly = !!(opts && opts.sessionOnly);
    try {
      sessionStorage.setItem(DOC_SESSION_KEY, JSON.stringify(norm));
      if (sessionOnly) localStorage.removeItem(DOC_SESSION_KEY);
      else localStorage.setItem(DOC_SESSION_KEY, JSON.stringify(norm));
    } catch (e) {}
    if (!isDemoDoctor(norm) && norm.verification_status === 'verified') {
      saveDoctorInDirectory(norm);
    }
  }
  function clearSession() {
    unsubscribeRealtime();
    try {
      if (window.supabase && window.supabase.auth && typeof window.supabase.auth.signOut === 'function') {
        window.supabase.auth.signOut().catch(() => {});
      }
    } catch (e) {}
    try {
      sessionStorage.removeItem(DOC_SESSION_KEY);
      localStorage.removeItem(DOC_SESSION_KEY);
      localStorage.removeItem(CONSULT_KEY);
      localStorage.removeItem(MSGS_KEY);
      localStorage.removeItem(RX_KEY);
      localStorage.removeItem(APPT_KEY);
      localStorage.removeItem(PENDING_CONSULT_KEY);
    } catch (e) {}
    Object.keys(memCache).forEach((k) => { delete memCache[k]; });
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
      const q1 = await window.supabase.from('doctors').select('*').eq('user_id', user.id).maybeSingle();
      if (!q1.error && q1.data) row = q1.data;
      if (!row) {
        const q2 = await window.supabase.from('doctors').select('*').eq('id', user.id).maybeSingle();
        if (!q2.error && q2.data) row = q2.data;
      }
      if (!row) {
        clearSession();
        return null;
      }
      const norm = normalizeDoctor(row);
      saveSession(norm);
      return norm;
    } catch (e) {
      return null;
    }
  }

  async function updateDoctorProfile(doc, updates) {
    if (!doc || !doc.id) throw new Error('Médecin non connecté.');
    const clean = Object.assign({}, updates || {});
    if (clean.payout_phone !== undefined) {
      const p = normalizeCmPhone(clean.payout_phone);
      if (!CM_MOMO_OM_RE.test(p)) {
        throw new Error('Numéro Mobile Money invalide. Utilisez un numéro MTN MoMo (650-654, 67x, 680-683) ou Orange Money (655-659, 69x, 686-689).');
      }
      clean.payout_phone = p;
    }
    if (clean.signature_data_url !== undefined) {
      const safeSig = sanitizeSignatureDataUrl(clean.signature_data_url);
      if (!safeSig) throw new Error('Format de signature invalide (PNG/JPEG/WebP base64 requis).');
      clean.signature_data_url = safeSig;
    }
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Connexion serveur Supabase requise pour enregistrer votre profil.');
    }
    const { data, error } = await window.supabase
      .from('doctors')
      .update(clean)
      .eq('id', doc.id)
      .select('*')
      .single();
    if (error) {
      throw new Error(error.message || 'Échec de l\'enregistrement du profil médecin sur le serveur.');
    }
    const updated = normalizeDoctor(data || Object.assign({}, doc, clean));
    saveSession(updated);
    return updated;
  }

  // ── Moteur Automatisé de Disponibilité Temporisée ──────────────
  function isWithinWeeklySchedule(doc) {
    const days = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];
    const now = new Date();
    const slot = ((doc && doc.consultation_hours) || DEFAULT_SCHEDULE)[days[now.getDay()]];
    if (!slot || !slot.active) return false;
    const cur = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    return cur >= (slot.start || '08:00') && cur <= (slot.end || '20:00');
  }

  function formatDurationRemaining(untilIso) {
    if (!untilIso) return '';
    const diff = new Date(untilIso).getTime() - Date.now();
    if (diff <= 0) return '';
    const mins = Math.ceil(diff / 60000);
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    const d = Math.floor(h / 24);
    const remH = h % 24;
    return remH > 0 ? `${d}j ${remH}h` : `${d}j`;
  }

  /**
   * Calcule automatiquement l'état RÉEL en direct du médecin :
   * • Si une disponibilité/indisponibilité temporisée (`availability_until`) est en cours, elle prévaut.
   * • Dès qu'elle expire, le système rebascule AUTOMATIQUEMENT vers son planning hebdomadaire (0 action manuelle).
   */
  function getEffectiveAvailability(doc) {
    if (!doc) return { status: 'offline', label: 'Hors ligne', badgeColor: '#f87171', remaining: '', isAvailableNow: false };
    let status = doc.availability_status || 'available';
    let remaining = '';
    const hasUntil = !!doc.availability_until;

    if (hasUntil) {
      const rem = formatDurationRemaining(doc.availability_until);
      if (rem) {
        remaining = rem;
      } else {
        // Expiration atteinte → bascule automatique selon le planning hebdo !
        status = (doc.auto_schedule_enabled !== false && isWithinWeeklySchedule(doc)) ? 'available' : 'offline';
      }
    } else if (status === 'available' && doc.auto_schedule_enabled !== false && !isWithinWeeklySchedule(doc)) {
      // Hors plage horaire hebdomadaire sans forçage manuel
      status = 'offline';
    }

    if (status === 'available') {
      return {
        status: 'available',
        isAvailableNow: true,
        badgeColor: '#34d399',
        bg: 'rgba(16,185,129,0.18)',
        shortLabel: remaining ? `🟢 Dispo (${remaining})` : '🟢 Disponible',
        fullLabel: remaining ? `🟢 Disponible encore ${remaining}` : '🟢 Disponible maintenant (Auto)'
      };
    }
    if (status === 'busy') {
      return {
        status: 'busy',
        isAvailableNow: false,
        badgeColor: '#fbbf24',
        bg: 'rgba(245,158,11,0.18)',
        shortLabel: remaining ? `🟡 Occupé (${remaining})` : '🟡 En consultation',
        fullLabel: remaining ? `🟡 En consultation — libre dans ${remaining}` : '🟡 En consultation'
      };
    }
    return {
      status: 'offline',
      isAvailableNow: false,
      badgeColor: '#f87171',
      bg: 'rgba(239,68,68,0.16)',
      shortLabel: remaining ? `🔴 Indispo (${remaining})` : '🔴 Indisponible',
      fullLabel: remaining ? `🔴 Indisponible — retour dans ${remaining}` : '🔴 Indisponible / Hors horaires'
    };
  }

  function isWithinSchedule(doc) {
    return getEffectiveAvailability(doc).isAvailableNow;
  }

  async function setDoctorTimedAvailability(doc, status, durationMinutes, customUntilIso, note) {
    if (!doc) return null;
    let untilIso = null;
    if (customUntilIso) {
      const dt = new Date(customUntilIso);
      if (!isNaN(dt.getTime()) && dt.getTime() > Date.now()) untilIso = dt.toISOString();
    } else if (Number(durationMinutes) > 0) {
      untilIso = new Date(Date.now() + Number(durationMinutes) * 60000).toISOString();
    }

    const nextStatus = status || 'available';
    const nextNote = typeof note === 'string' ? note.trim() : (doc.availability_note || '');

    if (window.supabase && /^[0-9a-f-]{36}$/i.test(String(doc.id))) {
      const { error } = await window.supabase.from('doctors').update({
        availability_status: nextStatus,
        availability_until: untilIso,
        availability_note: nextNote,
        auto_schedule_enabled: true
      }).eq('id', doc.id);
      if (error) {
        throw new Error(error.message || 'Impossible d\'enregistrer la disponibilité sur le serveur.');
      }
    }

    doc.availability_status = nextStatus;
    doc.availability_until = untilIso;
    doc.availability_note = nextNote;
    doc.auto_schedule_enabled = true;
    saveSession(doc);
    return doc;
  }

  // ── Filtrage Instantané (Spécialité, Région / Chef-lieu, Disponibilité) ──
  function filterDoctors(opts) {
    const o = opts || {};
    const spec = o.specialty && o.specialty !== 'all' && o.specialty !== 'any' ? o.specialty : null;
    const region = o.region && o.region !== 'all' ? o.region : null;
    const onlyCapitals = region === 'capitals';
    const onlyAvail = !!o.onlyAvailable;

    return getDoctors().filter((d) => {
      if (spec && !getDoctorSpecialties(d).includes(spec)) return false;
      if (onlyCapitals && !d.is_regional_capital) return false;
      if (region && !onlyCapitals && String(d.region || '').toLowerCase() !== region.toLowerCase()) return false;
      if (onlyAvail && !getEffectiveAvailability(d).isAvailableNow) return false;
      return true;
    }).sort((a, b) => {
      // Priorité : 1. Disponible maintenant, 2. Chef-lieu de région (grands spécialistes), 3. Professeur/Spécialiste
      const avA = getEffectiveAvailability(a).isAvailableNow ? 1 : 0;
      const avB = getEffectiveAvailability(b).isAvailableNow ? 1 : 0;
      if (avB !== avA) return avB - avA;
      const capA = a.is_regional_capital ? 1 : 0;
      const capB = b.is_regional_capital ? 1 : 0;
      if (capB !== capA) return capB - capA;
      return (b.title === 'Pr' ? 1 : 0) - (a.title === 'Pr' ? 1 : 0);
    });
  }

  function getSpecialtyDirectorySummary(regionFilter) {
    const pool = filterDoctors({ region: regionFilter || 'all' });
    return SPECIALTIES.map((sp) => {
      const matches = pool.filter((d) => getDoctorSpecialties(d).includes(sp));
      const avail = matches.filter((d) => getEffectiveAvailability(d).isAvailableNow).length;
      return { specialty: sp, total: matches.length, available: avail };
    });
  }

  // ── Validation Médicale Stricte ONMC (Multi-Spécialités) ───────
  function validateDoctorRegistration(p) {
    const errors = [];
    if (!p.full_name || p.full_name.trim().length < 4) errors.push('Nom complet du médecin requis.');
    const specs = Array.isArray(p.specialties) && p.specialties.length > 0 ? p.specialties : (p.specialty ? [p.specialty] : []);
    if (specs.length === 0) errors.push('Sélectionnez au moins une spécialité médicale.');
    if (!p.onmc_number || !/^(ONMC|ORD|MD)[-\s]?[A-Z0-9-]{4,}$/i.test(p.onmc_number.trim())) {
      errors.push('N° d\'inscription ONMC invalide (ex : ONMC-2021-4580).');
    }
    if (!p.cni_number || p.cni_number.trim().length < 6) errors.push('N° CNI / Passeport valide requis.');
    if (!p.diploma_title || p.diploma_title.trim().length < 5) errors.push('Intitulé du diplôme de Doctorat en Médecine requis.');
    const cleanPhone = normalizeCmPhone(p.phone);
    if (!/^[26]\d{8}$/.test(cleanPhone)) errors.push('Numéro de téléphone camerounais invalide (9 chiffres).');
    const cleanPayout = normalizeCmPhone(p.payout_phone || p.phone);
    if (!CM_MOMO_OM_RE.test(cleanPayout)) {
      errors.push('Numéro OM / MTN MoMo de versement direct invalide (MTN : 650-654, 67x, 680-683 · Orange : 655-659, 69x, 686-689).');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(p.email || '').trim())) errors.push('Adresse email professionnelle invalide.');
    if (!p.password || p.password.length < 8) errors.push('Mot de passe de 8 caractères minimum requis.');
    if (!sanitizeSignatureDataUrl(p.signature_data_url)) {
      errors.push('Votre signature manuscrite numérique (PNG/JPEG/WebP) est obligatoire pour signer les ordonnances.');
    }
    if (p.cgu_accepted !== true) {
      errors.push('Vous devez accepter les Conditions Générales d\'Utilisation Praticien & la Charte ONMC.');
    }
    return errors;
  }

  async function registerDoctor(payload) {
    const errs = validateDoctorRegistration(payload);
    if (errs.length > 0) throw new Error(errs[0]);
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Connexion au serveur Supabase requise pour créer un compte médecin.');
    }

    const specs = Array.from(new Set(
      (Array.isArray(payload.specialties) && payload.specialties.length > 0 ? payload.specialties : [payload.specialty || 'Médecine Générale'])
        .map((s) => String(s || '').trim()).filter(Boolean)
    ));
    const cleanPhone = normalizeCmPhone(payload.phone);
    const cleanPayout = normalizeCmPhone(payload.payout_phone || payload.phone);
    const cityName = (payload.city || 'Douala').trim();
    const regInfo = resolveRegionInfo(cityName, payload.region);
    const hub = (window.CAMEROON_DEPARTMENT_HUBS && window.CAMEROON_DEPARTMENT_HUBS[cityName]) || { lat: regInfo.lat, lng: regInfo.lng };
    const trialEnd = new Date(Date.now() + 14 * 86400000).toISOString();
    const cleanEmail = payload.email.trim().toLowerCase();

    const { data: sData, error: signUpErr } = await window.supabase.auth.signUp({
      email: cleanEmail,
      password: payload.password
    });
    if (signUpErr || !sData || !sData.user || !sData.user.id) {
      throw new Error((signUpErr && signUpErr.message) || 'Impossible de créer le compte d\'authentification médecin.');
    }
    const uid = sData.user.id;

    // Upload réel du justificatif ONMC dans le bucket privé `doctor-licenses` (M2)
    let licenseDocPath = null;
    const licenseFile = payload.license_file;
    if (licenseFile && typeof File !== 'undefined' && licenseFile instanceof File && window.supabase.storage) {
      if (licenseFile.size > 5 * 1024 * 1024) {
        throw new Error('Le justificatif ONMC dépasse la taille maximale autorisée (5 Mo).');
      }
      const ext = String(licenseFile.name || 'pdf').split('.').pop().replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'pdf';
      const storagePath = `${uid}/onmc_${Date.now()}.${ext}`;
      const { error: upErr } = await window.supabase.storage
        .from('doctor-licenses')
        .upload(storagePath, licenseFile, { upsert: true, contentType: licenseFile.type || 'application/octet-stream' });
      if (upErr) {
        console.warn('[MedecinStore] Upload justificatif ONMC échoué:', upErr.message);
      } else {
        licenseDocPath = storagePath;
      }
    }

    const doc = {
      id: uid,
      user_id: uid,
      title: payload.title || 'Dr',
      full_name: payload.full_name.trim(),
      specialty: specs[0],
      specialties: specs,
      onmc_number: payload.onmc_number.trim().toUpperCase(),
      cni_number: payload.cni_number.trim().toUpperCase(),
      diploma_title: payload.diploma_title.trim(),
      university: (payload.university || '').trim(),
      graduation_year: Number(payload.graduation_year) || new Date().getFullYear() - 3,
      clinic_name: (payload.clinic_name || '').trim() || 'Cabinet Médical Privé',
      region: payload.region || regInfo.region,
      city: cityName,
      quarter: (payload.quarter || '').trim(),
      is_regional_capital: regInfo.isCapital,
      address: `${(payload.quarter || '').trim() ? payload.quarter.trim() + ', ' : ''}${cityName}`,
      lat: Number(payload.lat) || hub.lat,
      lng: Number(payload.lng) || hub.lng,
      phone: cleanPhone,
      whatsapp: normalizeCmPhone(payload.whatsapp || cleanPhone),
      payout_phone: cleanPayout,
      payout_operator: payload.payout_operator === 'om' ? 'om' : 'momo',
      email: cleanEmail,
      signature_data_url: sanitizeSignatureDataUrl(payload.signature_data_url),
      license_doc_name: payload.license_doc_name || (licenseFile ? licenseFile.name : 'justificatif_onmc_soumis'),
      license_doc_path: licenseDocPath,
      cgu_accepted_at: new Date().toISOString(),
      consultation_hours: payload.consultation_hours || DEFAULT_SCHEDULE,
      availability_status: 'available',
      availability_until: null,
      availability_note: '',
      auto_schedule_enabled: true,
      verification_status: 'pending',
      subscription_status: 'trial',
      subscription_plan: 'trial',
      trial_ends_at: trialEnd,
      subscription_expires_at: trialEnd,
      created_at: new Date().toISOString()
    };

    const { error: dbErr } = await window.supabase.from('doctors').upsert([doc], { onConflict: 'id' });
    if (dbErr) {
      throw new Error(dbErr.message || 'Échec de l\'enregistrement du dossier médecin en base.');
    }

    saveSession(doc);
    return doc;
  }

  async function loginDoctor(email, password) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password) throw new Error('Email professionnel et mot de passe requis.');
    if (!window.supabase || !window.supabase.auth) {
      throw new Error('Service d\'authentification Supabase indisponible. Vérifiez votre connexion.');
    }

    const { data: authData, error: authErr } = await window.supabase.auth.signInWithPassword({ email: cleanEmail, password });
    if (authErr || !authData || !authData.user) {
      throw new Error('Identifiants incorrects ou compte non confirmé.');
    }

    // Requête paramétrée sans interpolation `.or(...)` (E4)
    let row = null;
    const q1 = await window.supabase.from('doctors').select('*').eq('user_id', authData.user.id).maybeSingle();
    if (!q1.error && q1.data) row = q1.data;
    if (!row) {
      const q2 = await window.supabase.from('doctors').select('*').eq('id', authData.user.id).maybeSingle();
      if (!q2.error && q2.data) row = q2.data;
    }
    if (!row) {
      await window.supabase.auth.signOut().catch(() => {});
      throw new Error('Aucun profil médecin associé à ce compte. Veuillez créer votre dossier ONMC.');
    }
    const norm = normalizeDoctor(row);
    saveSession(norm);
    return norm;
  }

  /**
   * Routage Automatique Intelligent (v24.0 — EXCLUSIVEMENT médecins réels vérifiés ONMC) :
   * Ne sélectionne JAMAIS un profil de démonstration ni un médecin non vérifié.
   */
  function findAvailableDoctor(specialty, preferredDoctorId, options) {
    const opts = options || {};
    const realVerified = getDoctors().filter((d) => !isDemoDoctor(d) && d.verification_status === 'verified');
    if (realVerified.length === 0) return null;

    if (preferredDoctorId) {
      const exact = realVerified.find((d) => d.id === preferredDoctorId);
      if (exact) return exact;
    }

    const isRandomAny = !specialty || specialty === 'any' || specialty === 'all';
    const verifiedAvail = realVerified.filter((d) =>
      getEffectiveAvailability(d).isAvailableNow &&
      (!opts.region || opts.region === 'all' || (opts.region === 'capitals' ? d.is_regional_capital : String(d.region || '').toLowerCase() === opts.region.toLowerCase()))
    );

    if (isRandomAny) {
      const pool = verifiedAvail.length > 0 ? verifiedAvail : realVerified;
      return pool[Math.floor(Math.random() * pool.length)] || null;
    }

    const sameSpecAvail = verifiedAvail.filter((d) => getDoctorSpecialties(d).includes(specialty));
    if (sameSpecAvail.length > 0) {
      return sameSpecAvail[Math.floor(Math.random() * sameSpecAvail.length)];
    }
    const anyWithSpec = realVerified.filter((d) => getDoctorSpecialties(d).includes(specialty));
    return anyWithSpec[0] || verifiedAvail[0] || realVerified[0] || null;
  }

  // ── Téléconsultations 48h & Paiement Split 2 600 FCFA ──────────
  function getConsultations() { return readLS(CONSULT_KEY, []); }
  function saveConsultations(list) { writeLS(CONSULT_KEY, list.slice(0, 80)); }

  const PENDING_CONSULT_KEY = 'pg_pending_consult_pay_v16';
  let realtimeChannel = null;
  let realtimePollTimer = null;

  function generateSecureHex(byteLen) {
    const bytes = new Uint8Array(byteLen || 16);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  function getPatientSessionId() {
    let sid = localStorage.getItem('pg_patient_uid_v12');
    // v19.0 : Exige au moins 24 caractères (entropie CSPRNG 128 bits)
    if (!sid || sid.length < 24) {
      sid = 'PAT-' + generateSecureHex(16);
      localStorage.setItem('pg_patient_uid_v12', sid);
    }
    return sid;
  }

  function savePendingConsultPayment(obj) {
    try { localStorage.setItem(PENDING_CONSULT_KEY, JSON.stringify(obj)); } catch (e) {}
  }
  function getPendingConsultPayment() {
    try {
      const raw = JSON.parse(localStorage.getItem(PENDING_CONSULT_KEY) || 'null');
      if (!raw || !raw.reference) return null;
      if (Date.now() - Number(raw.createdAt || 0) > 2 * 3600 * 1000) {
        clearPendingConsultPayment();
        return null;
      }
      return raw;
    } catch (e) { return null; }
  }
  function clearPendingConsultPayment() {
    try { localStorage.removeItem(PENDING_CONSULT_KEY); } catch (e) {}
  }

  function mergeById(localList, remoteList, limit) {
    const map = new Map();
    (localList || []).forEach((item) => { if (item && item.id) map.set(item.id, item); });
    (remoteList || []).forEach((item) => {
      if (item && item.id) {
        const prev = map.get(item.id) || {};
        map.set(item.id, Object.assign({}, prev, item));
      }
    });
    const out = Array.from(map.values()).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    return limit ? out.slice(0, limit) : out;
  }

  function unsubscribeRealtime() {
    if (realtimeChannel && window.supabase && typeof window.supabase.removeChannel === 'function') {
      try { window.supabase.removeChannel(realtimeChannel); } catch (e) {}
    }
    realtimeChannel = null;
    if (realtimePollTimer) {
      clearInterval(realtimePollTimer);
      realtimePollTimer = null;
    }
  }

  function trimMessagesCache(all) {
    const out = {};
    const keys = Object.keys(all || {});
    keys.slice(-30).forEach((cid) => {
      const list = Array.isArray(all[cid]) ? all[cid] : [];
      out[cid] = list.slice(-100);
    });
    return out;
  }

  async function syncConsultations(doctorId) {
    if (!window.supabase) return getConsultations();
    const collected = [];
    try {
      // 1. Côté patient (RPC sécurisée scopée au patient_session_id)
      const sid = getPatientSessionId();
      if (!doctorId && typeof window.supabase.rpc === 'function') {
        const { data: patData } = await window.supabase.rpc('patient_get_consultations', { p_session_id: sid });
        if (Array.isArray(patData)) collected.push(...patData);
      }
      // 2. Côté médecin authentifié (RLS vérifie auth.uid() et verification_status = 'verified')
      if (doctorId) {
        const { data: docData, error } = await window.supabase
          .from('medical_consultations')
          .select('*')
          .order('created_at', { ascending: false })
          .limit(50);
        if (!error && Array.isArray(docData)) collected.push(...docData);
      }
    } catch (e) {}
    if (collected.length > 0) {
      const merged = mergeById(getConsultations(), collected, 80);
      saveConsultations(merged);
      return merged;
    }
    return getConsultations();
  }

  async function syncMessages(consultId) {
    if (!consultId || !window.supabase) return getMessages(consultId);
    const remote = [];
    try {
      const sid = getPatientSessionId();
      if (typeof window.supabase.rpc === 'function') {
        const { data: patMsgs } = await window.supabase.rpc('patient_get_messages', {
          p_consultation_id: consultId,
          p_session_id: sid
        });
        if (Array.isArray(patMsgs)) remote.push(...patMsgs);
      }
      if (remote.length === 0) {
        const { data: docMsgs, error } = await window.supabase
          .from('consultation_messages')
          .select('id, consultation_id, sender_role, sender_name, body, created_at')
          .eq('consultation_id', consultId)
          .order('created_at', { ascending: true })
          .limit(200);
        if (!error && Array.isArray(docMsgs)) remote.push(...docMsgs);
      }
    } catch (e) {}
    if (remote.length > 0) {
      const all = Object.assign({}, readLS(MSGS_KEY, {}));
      const map = new Map();
      (all[consultId] || []).forEach((m) => { if (m && m.id) map.set(m.id, m); });
      remote.forEach((m) => { if (m && m.id) map.set(m.id, m); });
      all[consultId] = Array.from(map.values()).sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
      writeLS(MSGS_KEY, trimMessagesCache(all));
      return all[consultId];
    }
    return getMessages(consultId);
  }

  async function syncPrescriptions(doctorId) {
    if (!window.supabase) return getPrescriptions();
    const collected = [];
    try {
      const sid = getPatientSessionId();
      if (!doctorId && typeof window.supabase.rpc === 'function') {
        const { data: patRx } = await window.supabase.rpc('patient_get_prescriptions', { p_session_id: sid });
        if (Array.isArray(patRx)) collected.push(...patRx);
      }
      if (doctorId) {
        // M4 : sélection ciblée sans dupliquer `doctor_signature` + `doctor_signature_url`
        const { data: docRx, error } = await window.supabase
          .from('medical_prescriptions')
          .select('id, rx_code, consultation_id, doctor_id, doctor_name, doctor_specialty, doctor_onmc, doctor_clinic, doctor_city, doctor_phone, doctor_signature_url, patient_session_id, patient_alias, diagnosis, medications, advice, valid_until, created_at')
          .eq('doctor_id', doctorId)
          .order('created_at', { ascending: false })
          .limit(50);
        if (!error && Array.isArray(docRx)) collected.push(...docRx);
      }
    } catch (e) {}
    if (collected.length > 0) {
      const merged = mergeById(getPrescriptions(), collected, 100);
      savePrescriptions(merged);
      return merged;
    }
    return getPrescriptions();
  }

  async function syncAppointments(doctorId) {
    if (!window.supabase || !doctorId) return getAppointments();
    try {
      const { data, error } = await window.supabase
        .from('doctor_appointments')
        .select('*')
        .eq('doctor_id', doctorId)
        .order('scheduled_at', { ascending: false })
        .limit(50);
      if (!error && Array.isArray(data) && data.length > 0) {
        const merged = mergeById(getAppointments(), data, 100);
        saveAppointments(merged);
        return merged;
      }
    } catch (e) {}
    return getAppointments();
  }

  function subscribeRealtime(opts) {
    const o = opts || {};
    const onUpdate = typeof o.onUpdate === 'function' ? o.onUpdate : () => {};
    if (!window.supabase || typeof window.supabase.channel !== 'function') return null;

    unsubscribeRealtime();

    // C4 : Zéro canal broadcast public `'pg_consult_live'` ! Uniquement `postgres_changes`
    // filtré par RLS Supabase sur un canal scopé au praticien ou à la consultation.
    const channelName = o.doctorId
      ? `pg_doc_${String(o.doctorId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36)}`
      : (o.consultId ? `pg_consult_${String(o.consultId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 36)}` : `pg_session_${generateSecureHex(4)}`);

    const ch = window.supabase
      .channel(channelName)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'medical_consultations' }, async (payload) => {
        await syncConsultations(o.doctorId);
        const evType = (payload && payload.eventType) || 'UPDATE';
        onUpdate({ type: 'consultation', eventType: evType });
        if (window.PGNotify && evType === 'INSERT' && o.doctorId) {
          const row = payload.new || {};
          const fn = typeof PGNotify.alert === 'function' ? PGNotify.alert : PGNotify.notify;
          fn('🩺 Nouvelle téléconsultation payée !', {
            body: `${row.patient_alias || 'Un patient'} attend votre prise en charge médicale (+2 500 FCFA).`,
            tag: 'pg_consult_' + (row.id || Date.now()),
            url: '/medecin.html',
            critical: true
          });
        }
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'consultation_messages' }, async (payload) => {
        const row = payload && payload.new;
        if (row && row.consultation_id) {
          await syncMessages(row.consultation_id);
          onUpdate({ type: 'message', consultationId: row.consultation_id, senderRole: row.sender_role });
          if (window.PGNotify) {
            const isDocPage = !!o.doctorId;
            if ((isDocPage && row.sender_role === 'patient') || (!isDocPage && row.sender_role === 'doctor')) {
              const fn = typeof PGNotify.alert === 'function' ? PGNotify.alert : PGNotify.notify;
              fn(isDocPage ? '💬 Nouveau message patient' : '🩺 Réponse de votre médecin', {
                body: 'Nouveau message en téléconsultation sécurisée.',
                tag: 'pg_msg_' + row.consultation_id,
                url: isDocPage ? '/medecin.html' : '/index.html'
              });
            }
          }
        }
      })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'medical_prescriptions' }, async (payload) => {
        await syncPrescriptions(o.doctorId);
        onUpdate({ type: 'prescription' });
        if (window.PGNotify && !o.doctorId) {
          const rx = (payload && payload.new) || {};
          const fn = typeof PGNotify.alert === 'function' ? PGNotify.alert : PGNotify.notify;
          fn('📄 Ordonnance signée disponible !', {
            body: `${rx.doctor_name || 'Votre médecin'} a déposé votre ordonnance numérique (${rx.rx_code || 'ONMC'}).`,
            tag: 'pg_rx_' + (rx.id || Date.now()),
            url: '/index.html',
            force: true
          });
        }
      })
      .on('postgres_changes', Object.assign(
        { event: '*', schema: 'public', table: 'doctor_appointments' },
        o.doctorId ? { filter: 'doctor_id=eq.' + o.doctorId } : {}
      ), async (payload) => {
        if (o.doctorId) await syncAppointments(o.doctorId);
        else await syncPatientAppointments();
        const evType = (payload && payload.eventType) || 'UPDATE';
        onUpdate({ type: 'appointment', eventType: evType });
        if (window.PGNotify && evType === 'INSERT' && o.doctorId) {
          const ap = (payload && payload.new) || {};
          const fn = typeof PGNotify.alert === 'function' ? PGNotify.alert : PGNotify.notify;
          fn('📅 Nouveau rendez-vous médical', {
            body: `${ap.patient_name || 'Un patient'} sollicite un RDV (${ap.mode === 'cabinet' ? 'cabinet' : 'téléconsultation'}).`,
            tag: 'pg_appt_' + (ap.id || Date.now()),
            url: '/medecin.html'
          });
        }
      })
      .subscribe();

    realtimeChannel = ch;

    // Filet de sécurité léger (8s) pour les sessions anonymes scopées par RPC (consultations, messages, ordonnances, RDV)
    realtimePollTimer = setInterval(async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const cid = typeof o.getActiveConsultId === 'function' ? o.getActiveConsultId() : o.consultId;
      if (cid) {
        const before = getMessages(cid).length;
        const after = (await syncMessages(cid)).length;
        if (after !== before) onUpdate({ type: 'message', consultationId: cid });
      }
      const prevSnap = getConsultations().map((c) => `${c.id}:${c.status}:${c.doctor_id || ''}`).join('|');
      const nextList = await syncConsultations(o.doctorId);
      const nextSnap = (nextList || []).map((c) => `${c.id}:${c.status}:${c.doctor_id || ''}`).join('|');
      if (nextSnap !== prevSnap) onUpdate({ type: 'consultation' });

      if (!o.doctorId) {
        const prevRx = getPrescriptions().length;
        const nextRx = (await syncPrescriptions()).length;
        if (nextRx !== prevRx) onUpdate({ type: 'prescription' });
      }
    }, 8000);

    return ch;
  }

  async function finalizeConfirmedConsultation(payload, consultId, paymentRef, isAdmin) {
    const cleanPhone = normalizeCmPhone(payload.patient_phone);
    const matchedDoc = findAvailableDoctor(payload.specialty, payload.preferred_doctor_id, { region: payload.region });
    const expiresAt = new Date(Date.now() + SESSION_48H_MS).toISOString();

    const consult = {
      id: consultId,
      patient_session_id: getPatientSessionId(),
      patient_alias: (payload.patient_alias || 'Patient').trim(),
      patient_phone: cleanPhone || '',
      patient_age: Number(payload.patient_age) || null,
      patient_sex: payload.patient_sex || '',
      specialty_requested: (!payload.specialty || payload.specialty === 'any') ? 'Aléatoire (Médecin Disponible)' : payload.specialty,
      symptoms: (payload.symptoms || '').trim(),
      allergies: (payload.allergies || '').trim(),
      doctor_id: matchedDoc ? matchedDoc.id : null,
      doctor_name: matchedDoc ? `${matchedDoc.title || 'Dr'} ${matchedDoc.full_name}` : 'En recherche de médecin...',
      doctor_specialty: matchedDoc ? getDoctorSpecialties(matchedDoc).join(' · ') : payload.specialty,
      doctor_onmc: matchedDoc ? matchedDoc.onmc_number : '',
      doctor_phone: matchedDoc ? matchedDoc.phone : '',
      status: 'searching',
      total_fee: isAdmin ? 0 : CONSULT_TOTAL_FCFA,
      platform_fee: isAdmin ? 0 : PLATFORM_FEE_FCFA,
      doctor_payout_amount: isAdmin ? 0 : DOCTOR_PAYOUT_FCFA,
      payment_ref: paymentRef,
      payment_method: payload.payment_method || 'momo',
      doctor_payout_status: 'pending',
      doctor_payout_ref: null,
      session_expires_at: expiresAt,
      created_at: new Date().toISOString()
    };

    // Étape 2 : Enregistrement OBLIGATOIRE côté serveur (vérifie le paiement NotchPay >= 2 600 FCFA)
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      throw new Error('Connexion au serveur Supabase requise pour enregistrer la téléconsultation.');
    }
    const dbRow = Object.assign({}, consult);
    delete dbRow.doctor_specialty; delete dbRow.doctor_onmc; delete dbRow.doctor_phone;
    const { data: createdRow, error: createErr } = await window.supabase.rpc('patient_create_consultation', { p_payload: dbRow });
    if (createErr || !createdRow || !createdRow.id) {
      throw new Error((createErr && createErr.message) || 'Impossible de valider la téléconsultation côté serveur.');
    }
    Object.assign(consult, createdRow);

    const list = getConsultations().slice();
    list.unshift(consult);
    saveConsultations(list);

    clearPendingConsultPayment();

    // Notice locale uniquement (le reversement 2 500 F est déclenché à l'acceptation JWT du médecin)
    const localMsgs = Object.assign({}, readLS(MSGS_KEY, {}));
    localMsgs[consult.id] = (localMsgs[consult.id] || []).slice();
    localMsgs[consult.id].push({
      id: 'sys_' + Date.now(),
      consultation_id: consult.id,
      sender_role: 'system',
      sender_name: 'Pharma-Garde',
      body: '✅ Paiement NotchPay de 2 600 FCFA confirmé. Votre demande est transmise aux médecins ONMC vérifiés. Le délai de 48h démarrera dès la prise en charge par votre médecin.',
      created_at: new Date().toISOString()
    });
    writeLS(MSGS_KEY, trimMessagesCache(localMsgs));

    await addConsultationMessage(consult.id, 'patient', consult.patient_alias,
      `Motif / Symptômes : ${consult.symptoms}${consult.allergies ? ' · Allergies : ' + consult.allergies : ''}`
    ).catch(() => {});

    return consult;
  }

  async function verifyPendingConsultationPayment(opts) {
    const o = opts || {};
    const pending = getPendingConsultPayment();
    if (!pending) return { confirmed: false, error: 'Aucun paiement téléconsultation en attente.' };
    if (!window.supabase || !window.supabase.functions) {
      return { confirmed: false, error: 'Passerelle de paiement indisponible hors-ligne.' };
    }

    const { data: stData, error: stErr } = await window.supabase.functions.invoke('doctor-consultation-payment', {
      body: { action: 'status', reference: pending.reference }
    });
    if (stErr || !stData) {
      return { confirmed: false, pending: true, error: 'Impossible de joindre NotchPay. Réessayez.' };
    }
    if (stData.status === 'SUCCESSFUL') {
      const consult = await finalizeConfirmedConsultation(pending.payload, pending.consultId, pending.reference, false);
      return { confirmed: true, consultation: consult };
    }
    if (stData.status === 'FAILED') {
      clearPendingConsultPayment();
      return { confirmed: false, failed: true, error: 'Le paiement Mobile Money de 2 600 FCFA a été refusé ou annulé.' };
    }
    return {
      confirmed: false,
      pending: true,
      reference: pending.reference,
      authorization_url: pending.authorization_url,
      error: '⏳ Paiement toujours en attente sur NotchPay. Validez votre code PIN sur votre téléphone puis recliquez.'
    };
  }

  async function initiatePatientConsultation(payload, opts) {
    const o = opts || {};
    const onStatus = typeof o.onStatus === 'function' ? o.onStatus : () => {};
    const isAdmin = window.PGAdmin && PGAdmin.isAdmin();

    // v24.0 : Ne JAMAIS encaisser 2 600 FCFA pour un profil démo ou non vérifié ONMC,
    // et refuser tout contournement hors-ligne si `supabase.functions` est indisponible (C7).
    if (!isAdmin) {
      const realVerifiedDoctors = getDoctors().filter((d) => !isDemoDoctor(d) && d.verification_status === 'verified');
      const prefId = payload.preferred_doctor_id || payload.doctorId;
      if (prefId && DEFAULT_DOCTOR_IDS.has(prefId)) {
        throw new Error('Ce profil est une fiche de démonstration non facturable. Aucun débit n\'a été effectué.');
      }
      if (realVerifiedDoctors.length === 0) {
        throw new Error('Aucun médecin vérifié ONMC n\'est encore disponible pour une téléconsultation payante. Aucun débit n\'a été effectué.');
      }
      if (!window.supabase || !window.supabase.functions) {
        throw new Error('Passerelle de paiement sécurisée indisponible. Vérifiez votre connexion Internet.');
      }
    }

    const cleanPhone = normalizeCmPhone(payload.patient_phone);
    if (!isAdmin) {
      if (window.Payment && typeof window.Payment.validatePhone === 'function') {
        const v = window.Payment.validatePhone(cleanPhone, payload.payment_method || 'momo');
        if (!v.valid) throw new Error(v.error);
      } else if (!CM_MOMO_OM_RE.test(cleanPhone)) {
        throw new Error('Veuillez saisir un numéro MTN MoMo ou Orange Money valide (9 chiffres).');
      }
    }

    const consultId = 'CONS-' + Date.now();
    let paymentRef = isAdmin ? 'ADMIN_FREE_' + Date.now() : 'PG_DOC_' + Date.now();

    // Étape 1 : Encaissement strict 2 600 FCFA via NotchPay (100 F plateforme + 2 500 F médecin)
    if (!isAdmin && window.supabase && window.supabase.functions) {
      onStatus('📲 Initialisation du paiement sécurisé 2 600 FCFA via NotchPay...');
      const { data: payData, error: payErr } = await window.supabase.functions.invoke('doctor-consultation-payment', {
        body: {
          action: 'init_consultation_payment',
          patient_phone: cleanPhone,
          payment_method: payload.payment_method || 'momo',
          consultation_id: consultId
        }
      });

      if (payErr || !payData || !payData.success) {
        throw new Error((payData && payData.error) || (payErr && payErr.message) || 'Erreur lors de l\'initialisation du paiement NotchPay.');
      }

      if (payData.reference) paymentRef = payData.reference;

      // Si NotchPay live est configuré : polling strict obligatoire jusqu'à confirmation SUCCESSFUL
      if (!payData.simulated && payData.status === 'pending_payment') {
        savePendingConsultPayment({
          reference: paymentRef,
          consultId,
          authorization_url: payData.authorization_url || null,
          payload: Object.assign({}, payload, { patient_phone: cleanPhone }),
          createdAt: Date.now()
        });

        if (!payData.direct_charge && payData.authorization_url) {
          return {
            pending: true,
            redirect: true,
            reference: paymentRef,
            authorization_url: payData.authorization_url,
            message: payData.message || 'Finalisez le paiement de 2 600 FCFA sur la page sécurisée NotchPay.'
          };
        }

        onStatus(payData.message || `📲 Push USSD 2 600 FCFA envoyé (+237 ${cleanPhone}). Entrez votre code PIN...`);

        let confirmed = false;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          const { data: stData } = await window.supabase.functions.invoke('doctor-consultation-payment', {
            body: { action: 'status', reference: paymentRef }
          });
          if (stData && stData.status === 'SUCCESSFUL') {
            confirmed = true;
            break;
          }
          if (stData && stData.status === 'FAILED') {
            clearPendingConsultPayment();
            throw new Error('Le paiement Mobile Money de 2 600 FCFA a été annulé ou refusé (solde insuffisant).');
          }
        }

        if (!confirmed) {
          return {
            pending: true,
            redirect: Boolean(payData.authorization_url),
            reference: paymentRef,
            authorization_url: payData.authorization_url || null,
            message: '⏳ Paiement en attente de validation PIN. Validez sur votre téléphone puis cliquez sur « Vérifier mon paiement » (sans repayer).'
          };
        }
      }
    }

    return await finalizeConfirmedConsultation(payload, consultId, paymentRef, isAdmin);
  }

  async function acceptConsultation(consultId, doctor) {
    if (!consultId || !doctor) throw new Error('Consultation ou praticien manquant.');
    if (doctor.verification_status !== 'verified') {
      throw new Error('Votre compte ONMC doit être vérifié par Pharma-Garde avant d\'accepter une téléconsultation.');
    }
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      throw new Error('Connexion au serveur Supabase requise pour accepter la téléconsultation.');
    }

    // C2/M1 : RPC atomique Postgres (FOR UPDATE + démarrage réel des 48h à l'acceptation)
    const { data: rpcRes, error: rpcErr } = await window.supabase.rpc('doctor_accept_consultation', {
      p_consultation_id: consultId
    });
    if (rpcErr || !rpcRes || !rpcRes.ok) {
      throw new Error((rpcRes && rpcRes.error) || (rpcErr && rpcErr.message) || 'Impossible de prendre en charge cette consultation.');
    }

    const updated = Object.assign({}, rpcRes.consultation || {});
    // E1 : Déclencher le reversement réel NotchPay (avec JWT médecin vérifié) SANS jamais pré-remplir un faux succès
    let payoutResult = null;
    if (updated.payment_ref && !String(updated.payment_ref).startsWith('ADMIN_FREE_') && window.supabase.functions) {
      try {
        const { data: pData, error: pErr } = await window.supabase.functions.invoke('doctor-consultation-payment', {
          body: {
            action: 'transfer_doctor_payout',
            consultation_id: consultId,
            payment_ref: updated.payment_ref
          }
        });
        if (!pErr && pData) {
          payoutResult = pData;
          if (pData.status) updated.doctor_payout_status = pData.status;
          if (pData.payout_ref) updated.doctor_payout_ref = pData.payout_ref;
        }
      } catch (e) {
        payoutResult = { success: false, status: 'transfer_queued', error: e.message };
      }
    }

    const list = mergeById(getConsultations(), [updated], 80);
    saveConsultations(list);
    return { consultation: updated, payout: payoutResult };
  }

  async function retryDoctorPayout(consultId, paymentRef) {
    if (!consultId || !paymentRef) throw new Error('Référence de consultation ou de paiement manquante.');
    if (!window.supabase || !window.supabase.functions) {
      throw new Error('Service de reversement indisponible hors-ligne.');
    }
    const { data, error } = await window.supabase.functions.invoke('doctor-consultation-payment', {
      body: {
        action: 'transfer_doctor_payout',
        consultation_id: consultId,
        payment_ref: paymentRef
      }
    });
    if (error) {
      throw new Error(error.message || 'Échec de la relance du reversement NotchPay.');
    }
    if (!data || !data.success) {
      throw new Error((data && (data.error || data.provider_detail)) || 'Reversement non confirmé par NotchPay.');
    }
    const list = getConsultations().slice();
    const item = list.find((c) => c.id === consultId);
    if (item) {
      item.doctor_payout_status = data.status || 'transferred';
      if (data.payout_ref) item.doctor_payout_ref = data.payout_ref;
      saveConsultations(list);
    }
    return data;
  }

  async function closeConsultation(consultId) {
    if (!consultId) throw new Error('Identifiant consultation manquant.');
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      throw new Error('Connexion au serveur Supabase requise.');
    }
    const { data, error } = await window.supabase.rpc('doctor_close_consultation', {
      p_consultation_id: consultId
    });
    if (error || !data || !data.ok) {
      throw new Error((data && data.error) || (error && error.message) || 'Impossible de clôturer la consultation.');
    }
    const updated = data.consultation || { id: consultId, status: 'completed' };
    saveConsultations(mergeById(getConsultations(), [updated], 80));
    return updated;
  }

  // ── Messagerie 48h ─────────────────────────────────────────────
  function getMessages(consultId) {
    const all = readLS(MSGS_KEY, {});
    return Array.isArray(all[consultId]) ? all[consultId] : [];
  }

  async function addConsultationMessage(consultId, senderRole, senderName, body) {
    if (!consultId || !body || !body.trim()) return null;
    const cleanBody = body.trim().slice(0, 4000);
    const msg = {
      id: 'm_' + Date.now() + '_' + generateSecureHex(3),
      consultation_id: consultId,
      sender_role: senderRole,
      sender_name: senderName || senderRole,
      body: cleanBody,
      created_at: new Date().toISOString()
    };

    if (window.supabase) {
      if (senderRole === 'patient' && typeof window.supabase.rpc === 'function') {
        const { error } = await window.supabase.rpc('patient_send_message', {
          p_consultation_id: consultId,
          p_session_id: getPatientSessionId(),
          p_sender_role: 'patient',
          p_sender_name: msg.sender_name,
          p_body: msg.body,
          p_msg_id: msg.id
        });
        if (error) throw new Error(error.message || 'Impossible d\'envoyer le message (session expirée ou clôturée).');
      } else {
        const { error } = await window.supabase.from('consultation_messages').insert([msg]);
        if (error) throw new Error(error.message || 'Impossible d\'enregistrer le message sur le serveur.');
      }
    }

    const all = Object.assign({}, readLS(MSGS_KEY, {}));
    all[consultId] = (all[consultId] || []).slice();
    all[consultId].push(msg);
    writeLS(MSGS_KEY, trimMessagesCache(all));
    return msg;
  }

  function remaining48hLabel(expiresIso) {
    if (!expiresIso) return 'En attente de prise en charge';
    const diff = new Date(expiresIso).getTime() - Date.now();
    if (diff <= 0) return 'Session expirée';
    const h = Math.floor(diff / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    return `Reste ${h}h ${m}m (48h)`;
  }

  // ── Ordonnances Médicales Signées & Téléchargeables PDF ────────
  function getPrescriptions() { return readLS(RX_KEY, []); }
  function savePrescriptions(list) { writeLS(RX_KEY, list.slice(0, 100)); }

  async function issueSignedPrescription(doctor, consult, payload) {
    if (!doctor) throw new Error('Médecin non connecté.');
    if (doctor.verification_status !== 'verified') {
      throw new Error('Votre compte ONMC doit être vérifié par Pharma-Garde avant d\'émettre une ordonnance signée.');
    }
    const meds = (payload.medications || []).filter((m) => m && m.name && m.name.trim());
    if (meds.length === 0) throw new Error('Ajoutez au moins un médicament à prescrire.');

    const safeSig = sanitizeSignatureDataUrl(doctor.signature_data_url);
    const rx = {
      id: 'rx_' + Date.now() + '_' + generateSecureHex(2),
      rx_code: 'ORD-' + new Date().getFullYear() + '-' + generateSecureHex(3),
      consultation_id: consult ? consult.id : null,
      patient_session_id: consult ? consult.patient_session_id : null,
      doctor_id: doctor.id,
      doctor_name: `${doctor.title || 'Dr'} ${doctor.full_name}`,
      doctor_specialty: getDoctorSpecialties(doctor).join(' · '),
      doctor_onmc: doctor.onmc_number,
      doctor_clinic: doctor.clinic_name || '',
      doctor_city: doctor.city || 'Douala',
      doctor_phone: doctor.phone || '',
      doctor_signature_url: safeSig || DEMO_SIG_SVG,
      patient_alias: (payload.patient_alias || (consult && consult.patient_alias) || 'Patient').trim(),
      diagnosis: (payload.diagnosis || '').trim(),
      advice: (payload.advice || '').trim(),
      medications: meds,
      created_at: new Date().toISOString()
    };

    if (!window.supabase) {
      throw new Error('Connexion au serveur Supabase requise pour enregistrer une ordonnance officielle.');
    }

    const { error: rxErr } = await window.supabase.from('medical_prescriptions').insert([{
      id: rx.id,
      rx_code: rx.rx_code,
      consultation_id: rx.consultation_id,
      doctor_id: rx.doctor_id,
      doctor_name: rx.doctor_name,
      doctor_specialty: rx.doctor_specialty,
      doctor_onmc: rx.doctor_onmc,
      doctor_clinic: rx.doctor_clinic,
      doctor_city: rx.doctor_city,
      doctor_phone: rx.doctor_phone,
      doctor_signature: rx.doctor_signature_url,
      doctor_signature_url: rx.doctor_signature_url,
      patient_session_id: rx.patient_session_id,
      patient_user_id: (consult && consult.patient_user_id) || null,
      patient_alias: rx.patient_alias,
      diagnosis: rx.diagnosis,
      medications: rx.medications,
      advice: rx.advice,
      created_at: rx.created_at
    }]);
    if (rxErr) {
      throw new Error(rxErr.message || 'Impossible d\'enregistrer l\'ordonnance en base de données.');
    }

    const list = getPrescriptions().slice();
    list.unshift(rx);
    savePrescriptions(list);

    if (consult) {
      await addConsultationMessage(consult.id, 'doctor', rx.doctor_name,
        `📋 Ordonnance signée émise (${rx.rx_code}) : ${meds.map((m) => m.name).join(', ')}. Vous pouvez la télécharger en PDF et lancer directement la recherche en pharmacie !`
      ).catch(() => {});
    }

    return rx;
  }

  function buildPrescriptionHTML(rx) {
    const dt = new Date(rx.created_at || Date.now()).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
    const safeSig = sanitizeSignatureDataUrl(rx.doctor_signature_url) || DEMO_SIG_SVG;
    return `
      <div class="pg-rx-sheet" style="font-family:Inter,Arial,sans-serif; color:#0f172a; padding:26px; background:#fff; border-top:6px solid #0d9488;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; border-bottom:2px solid #e2e8f0; padding-bottom:14px; margin-bottom:16px;">
          <div>
            <div style="font-size:18px; font-weight:900; color:#0f766e;">${esc(rx.doctor_name)}</div>
            <div style="font-size:12.5px; font-weight:700; color:#334155;">${esc(rx.doctor_specialty)}</div>
            <div style="font-size:11.5px; color:#64748b;">N° ONMC : <strong>${esc(rx.doctor_onmc)}</strong> · ${esc(rx.doctor_clinic || rx.doctor_city)}</div>
            <div style="font-size:11px; color:#64748b;">Tél. : ${esc(rx.doctor_phone)} · Pharma-Garde Cameroun</div>
          </div>
          <div style="text-align:right;">
            <div style="display:inline-block; background:#0f766e; color:#fff; font-weight:800; font-size:11px; padding:4px 10px; border-radius:6px;">ORDONNANCE MÉDICALE</div>
            <div style="font-family:monospace; font-weight:800; font-size:12px; color:#0f172a; margin-top:6px;">${esc(rx.rx_code)}</div>
            <div style="font-size:11.5px; color:#475569; margin-top:2px;">${esc(rx.doctor_city)}, le ${esc(dt)}</div>
          </div>
        </div>
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:10px 14px; margin-bottom:16px; font-size:12.5px;">
          <strong>Patient :</strong> ${esc(rx.patient_alias)}
          ${rx.diagnosis ? `<br><strong>Indication clinique :</strong> ${esc(rx.diagnosis)}` : ''}
        </div>
        <div style="margin-bottom:18px;">
          ${(rx.medications || []).map((m, idx) => `
            <div style="padding:10px 0; border-bottom:1px dashed #cbd5e1;">
              <div style="font-weight:800; font-size:14px; color:#0f172a;">${idx + 1}. ${esc(m.name)}</div>
              <div style="font-size:12.5px; color:#334155; margin-top:2px;">
                Posologie : ${esc(m.dosage || 'Selon avis médical')} ${m.duration ? `· Durée : <strong>${esc(m.duration)}</strong>` : ''}
              </div>
            </div>
          `).join('')}
        </div>
        ${rx.advice ? `<div style="font-size:12px; color:#334155; background:#f0fdfa; border:1px solid #99f6e4; border-radius:8px; padding:10px 12px; margin-bottom:18px;"><strong>Conseils médicaux :</strong> ${esc(rx.advice)}</div>` : ''}
        <div style="display:flex; justify-content:space-between; align-items:flex-end; margin-top:20px; padding-top:12px; border-top:1px solid #e2e8f0;">
          <div style="font-size:10.5px; color:#64748b; max-width:56%;">
            Document généré et signé numériquement sur <strong>Pharma-Garde Cameroun</strong>.<br>
            Vérification d'authenticité : <strong>${esc(rx.rx_code)}</strong> · ONMC <strong>${esc(rx.doctor_onmc)}</strong>.
          </div>
          <div style="text-align:center;">
            <div style="font-size:11px; color:#475569; margin-bottom:4px;">Signature &amp; Cachet du Médecin</div>
            <img src="${esc(safeSig)}" alt="Signature" style="max-height:64px; max-width:200px; display:block; margin:0 auto;">
            <div style="font-size:11px; font-weight:800; color:#0f766e; margin-top:2px;">${esc(rx.doctor_name)}</div>
          </div>
        </div>
      </div>
    `;
  }

  async function downloadPrescriptionPDF(rxOrId) {
    const rx = typeof rxOrId === 'string' ? getPrescriptions().find((r) => r.id === rxOrId) : rxOrId;
    if (!rx) return;
    const html = buildPrescriptionHTML(rx);
    if (typeof window.html2pdf !== 'function' && typeof window.PGLoadHtml2Pdf === 'function') {
      try { await window.PGLoadHtml2Pdf(); } catch (e) {}
    }
    if (typeof window.html2pdf === 'function') {
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      window.html2pdf().set({
        margin: 8,
        filename: `Ordonnance_${rx.rx_code}.pdf`,
        image: { type: 'jpeg', quality: 0.96 },
        html2canvas: { scale: 2 },
        jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
      }).from(wrap).save();
      return;
    }
    const w = window.open('', '_blank', 'width=820,height=900');
    if (w) {
      w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Ordonnance ${esc(rx.rx_code)}</title></head><body>${html}<script>setTimeout(()=>window.print(),300);<\/script></body></html>`);
      w.document.close();
    }
  }

  // ── Rendez-Vous Médicaux ───────────────────────────────────────
  function getAppointments() { return readLS(APPT_KEY, []); }
  function saveAppointments(list) { writeLS(APPT_KEY, list.slice(0, 100)); }

  async function bookAppointment(payload) {
    if (!payload.doctor_id || !payload.patient_name || !payload.scheduled_at) {
      throw new Error('Médecin, nom du patient et date/heure requis.');
    }
    const appt = {
      id: 'appt_' + Date.now(),
      doctor_id: payload.doctor_id,
      doctor_name: payload.doctor_name || 'Médecin',
      patient_session_id: getPatientSessionId(),
      patient_name: payload.patient_name.trim(),
      patient_phone: String(payload.patient_phone || '').replace(/\D/g, '').replace(/^237/, ''),
      scheduled_at: payload.scheduled_at,
      mode: payload.mode === 'cabinet' ? 'cabinet' : 'teleconsultation',
      reason: (payload.reason || 'Consultation médicale').trim(),
      status: 'pending',
      created_at: new Date().toISOString()
    };
    if (window.supabase && typeof window.supabase.rpc === 'function' && !DEFAULT_DOCTOR_IDS.has(payload.doctor_id)) {
      const { error: rpcErr } = await window.supabase.rpc('patient_book_appointment', { p_payload: appt });
      if (rpcErr) {
        throw new Error(rpcErr.message || 'Impossible d\'enregistrer le rendez-vous auprès du serveur.');
      }
    }
    const list = getAppointments().slice();
    list.unshift(appt);
    saveAppointments(list);
    return appt;
  }

  async function syncPatientAppointments() {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') return getAppointments();
    try {
      const { data, error } = await window.supabase.rpc('patient_get_appointments', {
        p_session_id: getPatientSessionId()
      });
      if (!error && Array.isArray(data)) {
        saveAppointments(data);
        return data;
      }
    } catch (e) {}
    return getAppointments();
  }

  async function updateAppointmentStatus(id, status) {
    if (!id) throw new Error('Identifiant rendez-vous manquant.');
    if (window.supabase && !String(id).startsWith('demo_')) {
      const { error } = await window.supabase.from('doctor_appointments').update({ status }).eq('id', id);
      if (error) {
        throw new Error(error.message || 'Impossible de mettre à jour le rendez-vous sur le serveur.');
      }
    }
    const list = getAppointments().slice();
    const item = list.find((a) => a.id === id);
    if (item) {
      item.status = status;
      saveAppointments(list);
    }
    return item || { id, status };
  }

  window.MedecinStore = {
    SPECIALTIES,
    CAMEROON_REGIONS,
    AVAILABILITY_DURATIONS,
    DEFAULT_SCHEDULE,
    CONSULT_TOTAL_FCFA,
    PLATFORM_FEE_FCFA,
    DOCTOR_PAYOUT_FCFA,
    normalizeCmPhone,
    isValidCmMobileMoney,
    sanitizeSignatureDataUrl,
    getDoctorSpecialties,
    getEffectiveAvailability,
    setDoctorTimedAvailability,
    filterDoctors,
    getSpecialtyDirectorySummary,
    getDoctors,
    syncDoctors,
    isDemoDoctor,
    saveDoctorInDirectory,
    loadSession,
    verifyAuthSession,
    updateDoctorProfile,
    saveSession,
    clearSession,
    validateDoctorRegistration,
    registerDoctor,
    loginDoctor,
    isWithinSchedule,
    findAvailableDoctor,
    getConsultations,
    saveConsultations,
    getPatientSessionId,
    getPendingConsultPayment,
    clearPendingConsultPayment,
    verifyPendingConsultationPayment,
    initiatePatientConsultation,
    acceptConsultation,
    retryDoctorPayout,
    closeConsultation,
    syncConsultations,
    syncMessages,
    syncPrescriptions,
    syncAppointments,
    syncPatientAppointments,
    subscribeRealtime,
    unsubscribeRealtime,
    getMessages,
    addConsultationMessage,
    remaining48hLabel,
    getPrescriptions,
    issueSignedPrescription,
    buildPrescriptionHTML,
    downloadPrescriptionPDF,
    getAppointments,
    bookAppointment,
    updateAppointmentStatus
  };
})(window);
