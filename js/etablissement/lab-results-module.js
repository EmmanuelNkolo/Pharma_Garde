/**
 * Pharma-Garde v13.0 — Module Analyses Médicales, Imagerie & Connecteur SIL/SIH
 * ──────────────────────────────────────────────────────────────────────────────
 * Utilisé par les Laboratoires d'Analyses, Hôpitaux, Cliniques & Centres d'Imagerie :
 *   1. Mini-SIL / Mini-SIH autonome intégré :
 *        - Création de dossiers d'analyse / imagerie liés au Code Patient (PG-PAT-XXXXXX)
 *        - Modèles cliniques pré-configurés (NFS, Palu/Widal, Diabète, Hépato-Rénal, Imagerie, ECG)
 *        - Calcul automatique des drapeaux (NORMAL / BAS / ÉLEVÉ / CRITIQUE)
 *        - Validation Biologiste/Médecin → Dépôt instantané horodaté dans le Carnet Médical (DMP)
 *          du patient + Notification automatique (Realtime + alerte WhatsApp confidentielle) + PDF
 *   2. Connecteur Universel SIL / SIH / LIS / HIS :
 *        - Liaison aux logiciels existants (OpenLIS, SENAITE, OpenMRS, OpenClinic GA, GLIMS, HL7 v2, FHIR R4)
 *        - Clé API secrète + URL Webhook Cloud + Test Daemon local + Import fichiers JSON/FHIR/HL7/CSV
 *        - Simulation Live de réception SIL/SIH pour tester le flux complet en 1 clic
 *
 * Expose : window.PGLabManager
 */
(function (window) {
  'use strict';

  const ORDERS_KEY = 'pharmagarde_lab_orders_v13';
  const CONN_KEY = 'pharmagarde_sil_sih_connector_v13';

  const EXAM_TEMPLATES = {
    nfs_palu: {
      name: 'NFS (Numération Formule Sanguine) + TDR Paludisme',
      category: 'hematologie',
      params: [
        { name: 'Hémoglobine (Hb)', value: '13.4', unit: 'g/dL', ref_range: '12.0 - 16.5', flag: 'normal' },
        { name: 'Leucocytes (GB)', value: '7.1', unit: '10³/µL', ref_range: '4.0 - 10.0', flag: 'normal' },
        { name: 'Plaquettes', value: '260', unit: '10³/µL', ref_range: '150 - 400', flag: 'normal' },
        { name: 'Goutte Épaisse / TDR Paludisme', value: 'Négatif', unit: '—', ref_range: 'Négatif', flag: 'normal' }
      ],
      conclusion: 'Formule sanguine équilibrée. Recherche de trophozoïtes négative.'
    },
    diabete: {
      name: 'Bilan Glycémique & Diabète (Glycémie + HbA1c)',
      category: 'biochimie',
      params: [
        { name: 'Glycémie à jeun', value: '0.96', unit: 'g/L', ref_range: '0.70 - 1.10', flag: 'normal' },
        { name: 'Hémoglobine Glyquée (HbA1c)', value: '5.6', unit: '%', ref_range: '< 6.0', flag: 'normal' },
        { name: 'Cholestérol Total', value: '1.88', unit: 'g/L', ref_range: '< 2.00', flag: 'normal' }
      ],
      conclusion: 'Équilibre glycémique satisfaisant.'
    },
    hepato_renal: {
      name: 'Bilan Hépatique & Rénal Complet',
      category: 'biochimie',
      params: [
        { name: 'Créatinine sérique', value: '9.2', unit: 'mg/L', ref_range: '6.0 - 13.0', flag: 'normal' },
        { name: 'Urée sanguine', value: '0.28', unit: 'g/L', ref_range: '0.15 - 0.45', flag: 'normal' },
        { name: 'ASAT (TGO)', value: '24', unit: 'UI/L', ref_range: '< 35', flag: 'normal' },
        { name: 'ALAT (TGP)', value: '27', unit: 'UI/L', ref_range: '< 40', flag: 'normal' }
      ],
      conclusion: 'Fonctions hépatique et rénale dans les normes.'
    },
    imagerie: {
      name: 'Échographie Abdomino-Pelvienne / Radiographie',
      category: 'imagerie',
      params: [
        { name: 'Foie & Voies Biliaires', value: 'Normaux, échostructure homogène', unit: '—', ref_range: 'Normal', flag: 'normal' },
        { name: 'Reins & Rate', value: 'Taille normale, sans lithiase', unit: '—', ref_range: 'Normal', flag: 'normal' }
      ],
      conclusion: 'Examen d\'imagerie sans anomalie morphologique décelable ce jour.'
    },
    cardio: {
      name: 'ECG de Repos 12 Dérivations & Bilan Cardiaque',
      category: 'cardiologie',
      params: [
        { name: 'Fréquence Cardiaque', value: '72', unit: 'bpm', ref_range: '60 - 100', flag: 'normal' },
        { name: 'Rythme', value: 'Sinusal régulier', unit: '—', ref_range: 'Sinusal', flag: 'normal' },
        { name: 'Tension Artérielle', value: '122/78', unit: 'mmHg', ref_range: '< 140/90', flag: 'normal' }
      ],
      conclusion: 'Tracé électrocardiographique normal.'
    }
  };

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function readLS(k, fb) { try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : fb; } catch (e) { return fb; } }
  function writeLS(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  function toast(msg, type) {
    const t = document.getElementById('toast'), m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'success');
      m.textContent = (window.I18n && I18n.translateText) ? I18n.translateText(String(msg || '')) : msg;
      t.classList.add('show');
      clearTimeout(t._timer);
      t._timer = setTimeout(() => t.classList.remove('show'), 3800);
    }
  }

  let _ordersSyncedFor = null;
  let _freshApiKeys = {};
  let _labDelegatedBound = false;

  function resetState() {
    _ordersSyncedFor = null;
    _freshApiKeys = {};
  }

  function getOrders() { return readLS(ORDERS_KEY, []); }
  function saveOrders(list) { writeLS(ORDERS_KEY, list.slice(0, 200)); }

  function randomHex(byteLen) {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
      throw new Error('Générateur cryptographique WebCrypto requis (HTTPS).');
    }
    const bytes = new Uint8Array(byteLen || 16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  function generateSilApiKey() {
    return 'PG-SIL-' + randomHex(16);
  }

  function generateLocalToken() {
    return randomHex(18).toLowerCase();
  }

  function maskKey(k) {
    const s = String(k || '');
    if (!s) return 'Clé enregistrée côté serveur (cliquez 🔄 pour régénérer)';
    if (s.length <= 12) return '••••••••';
    return s.slice(0, 7) + '••••••••••••••••' + s.slice(-4);
  }

  function getConnectorCfg(facId) {
    const all = readLS(CONN_KEY, {});
    if (!all[facId]) {
      all[facId] = {
        software_vendor: 'openlis',
        protocol: 'webhook_json',
        endpoint_url: 'http://127.0.0.1:8090',
        api_key_masked: '',
        local_token: generateLocalToken(),
        auto_notify_patient: true,
        last_sync_at: null,
        logs: [
          { ts: new Date().toISOString(), level: 'info', text: 'Passerelle SIL/SIH Pharma-Garde prête (JSON, FHIR R4 Bundle/DiagnosticReport, HL7 v2 ORU^R01, CSV).' }
        ]
      };
      writeLS(CONN_KEY, all);
    }
    // Migrer / purger toute ancienne clé API en clair du localStorage (C7)
    if (all[facId].api_key) {
      all[facId].api_key_masked = maskKey(all[facId].api_key);
      delete all[facId].api_key;
      if (!all[facId].local_token) all[facId].local_token = generateLocalToken();
      writeLS(CONN_KEY, all);
    }
    if (!all[facId].local_token) {
      all[facId].local_token = generateLocalToken();
      writeLS(CONN_KEY, all);
    }
    return all[facId];
  }

  function saveConnectorCfg(facId, cfg) {
    const clean = Object.assign({}, cfg);
    delete clean.api_key;
    const all = readLS(CONN_KEY, {});
    all[facId] = clean;
    writeLS(CONN_KEY, all);
  }

  function appendConnLog(facId, level, text) {
    const cfg = getConnectorCfg(facId);
    cfg.logs = cfg.logs || [];
    cfg.logs.unshift({ ts: new Date().toISOString(), level, text });
    cfg.logs = cfg.logs.slice(0, 40);
    saveConnectorCfg(facId, cfg);
  }

  async function sha256Hex(text) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('Connexion HTTPS requise pour le hachage SHA-256 sécurisé.');
    }
    const bytes = new TextEncoder().encode(String(text || ''));
    const buf = await window.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function syncConnectorToCloud(facility, cfg, rawApiKey) {
    if (!window.supabase || !window.supabase.auth || !facility) {
      throw new Error('Connexion au serveur Supabase requise.');
    }
    const { data: userRes, error: uErr } = await window.supabase.auth.getUser();
    const uid = userRes && userRes.user && userRes.user.id;
    if (uErr || !uid) {
      throw new Error('Session établissement expirée. Reconnectez-vous.');
    }
    const row = {
      facility_id: String(facility.id),
      facility_user_id: uid,
      facility_name: facility.name || 'Établissement',
      software_vendor: cfg.software_vendor || 'openlis',
      protocol: cfg.protocol || 'webhook_json',
      endpoint_url: cfg.endpoint_url || 'http://127.0.0.1:8090',
      auto_notify_patient: cfg.auto_notify_patient !== false,
      is_active: true,
      updated_at: new Date().toISOString()
    };
    if (rawApiKey) {
      row.api_key_hash = await sha256Hex('PG_SIL_KEY_V13::' + rawApiKey);
      row.rotated_at = new Date().toISOString();
    } else {
      // Vérifier si une clé existe déjà en base ; sinon en générer une nouvelle
      const { data: existing } = await window.supabase
        .from('facility_api_connectors')
        .select('api_key_hash')
        .eq('facility_id', String(facility.id))
        .maybeSingle();
      if (!existing || !existing.api_key_hash) {
        const fresh = generateSilApiKey();
        _freshApiKeys[facility.id] = fresh;
        cfg.api_key_masked = maskKey(fresh);
        saveConnectorCfg(facility.id, cfg);
        row.api_key_hash = await sha256Hex('PG_SIL_KEY_V13::' + fresh);
        row.rotated_at = new Date().toISOString();
      } else {
        row.api_key_hash = existing.api_key_hash;
      }
    }
    const { error } = await window.supabase.from('facility_api_connectors').upsert([row], { onConflict: 'facility_id' });
    if (error) {
      throw new Error(error.message || 'Échec de l\'enregistrement du connecteur SIL/SIH sur Supabase.');
    }
  }

  async function syncOrdersFromCloud(facility) {
    if (!window.supabase || !facility) return;
    try {
      const { data, error } = await window.supabase
        .from('lab_analysis_orders')
        .select('*')
        .eq('facility_id', String(facility.id))
        .order('created_at', { ascending: false })
        .limit(100);
      if (!error && Array.isArray(data)) {
        const mapped = data.map((r) => ({
          id: r.id,
          order_code: r.order_code,
          facility_id: r.facility_id,
          facility_name: r.facility_name,
          facility_type: r.facility_type,
          patient_code: r.patient_code,
          patient_name: r.patient_name,
          patient_phone: r.patient_phone,
          exam_category: r.exam_category,
          exam_name: r.exam_name,
          status: r.status,
          parameters: r.parameters_json || [],
          conclusion: r.conclusion || '',
          validator_name: r.validator_name || '',
          source_system: r.source_system || 'web_portal',
          published_at: r.published_at,
          created_at: r.created_at
        }));
        saveOrders(mapped);
      }
    } catch (e) {}
  }

  function computeAutoFlag(rawValue, rawRef) {
    const valStr = String(rawValue || '').trim();
    const refStr = String(rawRef || '').trim();
    if (!valStr || !refStr) return null;

    // 1. Interprétation qualitative sécurisée (v33.0 : jamais "normal" sur "pas normal" / "non négatif" / texte ambigu)
    const vLow = valStr.toLowerCase().replace(/\s+/g, ' ');
    const rLow = refStr.toLowerCase();
    if (/\b(pas\s+normal|non[\s-]+normal|non[\s-]+n[ée]gatif|pas\s+n[ée]gatif|hors[\s-]+norme|anormal|abnormal|pathologique)\b/i.test(vLow)) {
      return 'high';
    }
    if (/\b(douteux|douteuse|limite|ind[ée]termin[ée]e?|ininterpr[ée]table)\b/i.test(vLow)) {
      return null;
    }
    if (/n[ée]gatif|absent|non\s*d[ée]tect[ée]|normal|sinusal/.test(rLow)) {
      if (/^(n[ée]gatif|n[ée]gative|negative|neg|non[\s-]+r[ée]actif|non[\s-]+d[ée]tect[ée]e?|non[\s-]+positif|absent|absente|ind[ée]tectable|normal|normale|normaux|normales|ras|r\.a\.s\.?|sinusal|sinusal\s+r[ée]gulier)$/i.test(vLow)) {
        return 'normal';
      }
      if (/\b(positif|positive|pr[ée]sent|r[ée]actif|d[ée]tect[ée])\b|\+\+/.test(vLow) || /^\+{1,3}$/.test(valStr)) {
        return /\+\+\+|fortement|critique/.test(vLow) ? 'critical' : 'high';
      }
    }

    // 2. Interprétation numérique : borne [min - max], < max, <= max, > min, >= min
    const num = parseFloat(valStr.replace(',', '.'));
    if (!Number.isFinite(num)) return null;

    const rangeMatch = refStr.replace(/,/g, '.').match(/(-?\d+(?:\.\d+)?)\s*(?:-|–|—|à|a|to)\s*(-?\d+(?:\.\d+)?)/i);
    if (rangeMatch) {
      const low = parseFloat(rangeMatch[1]);
      const high = parseFloat(rangeMatch[2]);
      if (Number.isFinite(low) && Number.isFinite(high) && high >= low) {
        const span = Math.max(high - low, Math.abs(high) * 0.25, 0.001);
        if (num < low) return num < low - span * 0.75 ? 'critical' : 'low';
        if (num > high) return num > high + span * 1.5 ? 'critical' : 'high';
        return 'normal';
      }
    }

    const ltMatch = refStr.replace(/,/g, '.').match(/^(?:<=?|inf[ée]rieur\s+[àa])\s*(-?\d+(?:\.\d+)?)/i);
    if (ltMatch) {
      const maxVal = parseFloat(ltMatch[1]);
      if (Number.isFinite(maxVal)) {
        if (num > maxVal) return num > maxVal * 1.5 ? 'critical' : 'high';
        return 'normal';
      }
    }

    const gtMatch = refStr.replace(/,/g, '.').match(/^(?:>=?|sup[ée]rieur\s+[àa])\s*(-?\d+(?:\.\d+)?)/i);
    if (gtMatch) {
      const minVal = parseFloat(gtMatch[1]);
      if (Number.isFinite(minVal)) {
        if (num < minVal) return num < minVal * 0.5 ? 'critical' : 'low';
        return 'normal';
      }
    }
    return null;
  }

  function updateRowAutoFlag(row) {
    if (!row) return;
    const val = row.querySelector('.lp-val')?.value || '';
    const ref = row.querySelector('.lp-ref')?.value || '';
    const flagSel = row.querySelector('.lp-flag');
    if (!flagSel) return;
    const computed = computeAutoFlag(val, ref);
    if (computed) flagSel.value = computed;
  }

  function bindLabDelegation() {
    if (_labDelegatedBound) return;
    _labDelegatedBound = true;

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-lab-action]');
      if (!btn) return;
      const act = btn.getAttribute('data-lab-action');
      if (act === 'add-param-row') addParamRow();
      else if (act === 'submit-order') submitOrder();
      else if (act === 'publish-order') publishExistingOrder(btn.getAttribute('data-id'));
      else if (act === 'download-dmp-pdf' || act === 'download-order-pdf') {
        downloadOrderPDF(btn.getAttribute('data-id'));
      } else if (act === 'test-daemon') testLocalDaemon();
      else if (act === 'copy-webhook') {
        const u = 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/lab-results-webhook';
        if (navigator.clipboard) navigator.clipboard.writeText(u).catch(() => {});
        notifyCopied('URL Webhook');
      } else if (act === 'copy-apikey') {
        const fac = window.FacilityApp && FacilityApp.getCurrentFacility();
        const raw = fac && _freshApiKeys[fac.id];
        if (!raw) {
          toast('ℹ️ Par sécurité, la clé secrète n\'est affichée qu\'une fois. Cliquez sur 🔄 pour en générer une nouvelle.', 'info');
          return;
        }
        if (navigator.clipboard) navigator.clipboard.writeText(raw).catch(() => {});
        notifyCopied('Clé API secrète');
      } else if (act === 'rotate-apikey') rotateApiKey();
      else if (act === 'save-connector') saveConnectorSettings();
      else if (act === 'download-config') downloadConnectorConfig();
    });

    document.addEventListener('input', (e) => {
      if (e.target && (e.target.classList.contains('lp-val') || e.target.classList.contains('lp-ref'))) {
        updateRowAutoFlag(e.target.closest('.lab-param-row'));
      }
    });

    document.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'lab-tpl-select') {
        applyTemplate(e.target.value);
      } else if (e.target && e.target.id === 'sil-import-file') {
        importExternalResultFile(e.target);
      } else if (e.target && e.target.id === 'lab-init-status') {
        const fac = window.FacilityApp && FacilityApp.getCurrentFacility();
        const submitBtn = document.querySelector('[data-lab-action="submit-order"]');
        if (submitBtn && fac && fac.verification_status !== 'verified') {
          const wantsPub = e.target.value === 'published';
          submitBtn.disabled = wantsPub;
          submitBtn.title = wantsPub ? 'Agrément MINSANTE requis pour publier un résultat' : 'Enregistrer en brouillon';
        }
      } else if (e.target && (e.target.classList.contains('lp-val') || e.target.classList.contains('lp-ref'))) {
        updateRowAutoFlag(e.target.closest('.lab-param-row'));
      }
    });
  }

  // ════════════════════════════════════════════════════════════════
  // ONGLET 1 : MINI-SIL / MINI-SIH AUTONOME (ANALYSES & IMAGERIE)
  // ════════════════════════════════════════════════════════════════
  function renderAnalysesPanel(host, facility) {
    if (!host || !facility) return;
    bindLabDelegation();
    if (_ordersSyncedFor !== facility.id) {
      _ordersSyncedFor = facility.id;
      syncOrdersFromCloud(facility).then(() => {
        const h = document.getElementById('fpanel-analyses');
        if (h && h.style.display !== 'none') renderAnalysesPanel(h, facility);
      }).catch(() => {});
    }
    const mine = getOrders().filter((o) => o.facility_id === facility.id);
    const pubCount = mine.filter((o) => o.status === 'published').length;
    const inProgCount = mine.filter((o) => o.status !== 'published').length;
    const isVerified = facility.verification_status === 'verified';

    host.innerHTML = `
      <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(170px, 1fr)); gap:10px; margin-bottom:14px;">
        <div class="pharm-card" style="text-align:center; padding:12px;">
          <div style="font-size:11px; color:#94a3b8; font-weight:800;">DOSSIERS ANALYSES / IMAGERIE</div>
          <div style="font-size:24px; font-weight:900; color:#c4b5fd; margin-top:4px;">${mine.length}</div>
        </div>
        <div class="pharm-card" style="text-align:center; padding:12px;">
          <div style="font-size:11px; color:#94a3b8; font-weight:800;">EN COURS DE TRAITEMENT</div>
          <div style="font-size:24px; font-weight:900; color:#fbbf24; margin-top:4px;">${inProgCount}</div>
        </div>
        <div class="pharm-card" style="text-align:center; padding:12px;">
          <div style="font-size:11px; color:#94a3b8; font-weight:800;">PUBLIÉS AU CARNET PATIENT</div>
          <div style="font-size:24px; font-weight:900; color:#34d399; margin-top:4px;">${pubCount}</div>
        </div>
      </div>

      <div style="display:grid; grid-template-columns:1.1fr 0.9fr; gap:16px;" class="pg-two-col">
        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
            <h3 style="margin:0; font-size:15px; font-weight:800; color:#c4b5fd;">🧪 Saisir &amp; Publier un Résultat d'Analyse / Imagerie</h3>
            <select id="lab-tpl-select" class="form-input form-select" aria-label="Charger un modèle clinique" style="max-width:230px; min-height:36px; font-size:12px;">
              <option value="">⚡ Charger un modèle clinique...</option>
              <option value="nfs_palu">🩸 NFS + TDR Paludisme</option>
              <option value="diabete">🧪 Bilan Diabète (Glycémie + HbA1c)</option>
              <option value="hepato_renal">🧬 Bilan Hépatique &amp; Rénal</option>
              <option value="imagerie">🩻 Imagerie (Écho / Scanner / Radio)</option>
              <option value="cardio">❤️ ECG &amp; Bilan Cardiaque</option>
            </select>
          </div>
          <p style="font-size:12px; color:#94a3b8; margin:0 0 12px;">
            Dès validation, le compte-rendu scellé SHA-256 est enregistré en base et déposé dans le Carnet Médical Numérique du patient si son code DMP est renseigné.
          </p>

          <div class="pa-grid-2" style="margin-bottom:8px;">
            <div class="form-group">
              <label class="form-label" for="lab-pat-code">Code Carnet Patient DMP (optionnel)</label>
              <input type="text" id="lab-pat-code" class="form-input" placeholder="Ex : PG-PAT-XXXXXX" value="" style="text-transform:uppercase; font-family:monospace; font-weight:800;">
            </div>
            <div class="form-group">
              <label class="form-label" for="lab-pat-name">Nom complet du Patient *</label>
              <input type="text" id="lab-pat-name" class="form-input" placeholder="Nom &amp; Prénom du patient" value="">
            </div>
          </div>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <div class="form-group">
              <label class="form-label" for="lab-pat-phone">Téléphone Patient (Alerte dispo)</label>
              <input type="tel" id="lab-pat-phone" class="form-input" placeholder="6XX XXX XXX" value="">
            </div>
            <div class="form-group">
              <label class="form-label" for="lab-exam-cat">Discipline / Catégorie *</label>
              <select id="lab-exam-cat" class="form-input form-select">
                <option value="hematologie">🩸 Hématologie</option>
                <option value="biochimie">🧪 Biochimie</option>
                <option value="parasitologie">🔬 Parasitologie / Paludisme</option>
                <option value="microbiologie">🦠 Microbiologie / Bactériologie</option>
                <option value="imagerie">🩻 Imagerie Médicale (Radio / Écho / Scanner / IRM)</option>
                <option value="cardiologie">❤️ Cardiologie / ECG</option>
                <option value="anatomopathologie">🧫 Anatomopathologie</option>
              </select>
            </div>
          </div>

          <div class="pa-grid-2" style="margin-bottom:10px;">
            <div class="form-group">
              <label class="form-label" for="lab-exam-name">Intitulé de l'Examen / Analyse *</label>
              <input type="text" id="lab-exam-name" class="form-input" placeholder="Ex : NFS + CRP + TDR Paludisme">
            </div>
            <div class="form-group">
              <label class="form-label" for="lab-exam-order-code">Bon d'Examen Médecin (optionnel)</label>
              <input type="hidden" id="lab-exam-order-id" value="">
              <input type="hidden" id="lab-specimen-code" value="">
              <input type="text" id="lab-exam-order-code" class="form-input" placeholder="Ex : EXM-2026-XXXXXX" style="text-transform:uppercase; font-family:monospace;">
            </div>
          </div>

          <div style="font-size:12px; font-weight:800; color:#34d399; margin-bottom:6px;">📊 Paramètres Mesurés, Unités, Normes &amp; Interprétation</div>
          <div id="lab-params-rows" style="display:flex; flex-direction:column; gap:6px; margin-bottom:8px;">
            ${buildParamRowHtml({ name: '', value: '', unit: '', ref_range: '', flag: 'normal' })}
          </div>
          <button type="button" class="btn btn--secondary btn--sm" data-lab-action="add-param-row" style="margin-bottom:10px;">+ Ajouter un paramètre</button>

          <div class="pa-grid-2" style="margin-bottom:10px;">
            <div class="form-group">
              <label class="form-label" for="lab-validator">Biologiste / Médecin Validateur *</label>
              <input type="text" id="lab-validator" class="form-input" value="${esc(facility.director_name || 'Dr Biologiste Responsable')}">
            </div>
            <div class="form-group">
              <label class="form-label" for="lab-init-status">Statut initial</label>
              <select id="lab-init-status" class="form-input form-select">
                <option value="published" ${isVerified ? 'selected' : 'disabled'}>🔔 Publier immédiatement &amp; Déposer DMP${isVerified ? '' : ' (Agrément MINSANTE requis)'}</option>
                <option value="draft" ${isVerified ? '' : 'selected'}>🔬 Enregistrer « En cours d'analyse » (brouillon)</option>
              </select>
            </div>
          </div>

          <div class="form-group" style="margin-bottom:12px;">
            <label class="form-label" for="lab-conclusion">Conclusion Clinique / Commentaire Biologiste</label>
            <textarea id="lab-conclusion" class="form-input" rows="2" placeholder="Interprétation synthétique et recommandation clinique..."></textarea>
          </div>

          <button type="button" class="btn btn--primary btn--block" data-lab-action="submit-order" title="${isVerified ? 'Valider et enregistrer le compte-rendu' : 'Brouillon autorisé — agrément MINSANTE requis pour publier'}">
            ${isVerified ? '✅ Enregistrer / Valider le Résultat' : '🔬 Enregistrer en Brouillon (Agrément en attente)'}
          </button>
        </div>

        <div class="pharm-card">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; gap:8px;">
            <h3 style="margin:0; font-size:15px; font-weight:800; color:#34d399;">📋 Dossiers Récents (${mine.length})</h3>
            <span style="font-size:11px; color:#94a3b8;">SIL / SIH Intégré</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:10px; max-height:620px; overflow-y:auto;">
            ${mine.length === 0 ? '<div style="text-align:center; padding:26px; color:#94a3b8; font-size:12.5px;">Aucun dossier saisi pour le moment.</div>' : mine.map((o) => {
              const isPub = o.status === 'published';
              const waPhone = String(o.patient_phone || '').replace(/\D/g, '').replace(/^(00)?237/, '');
              // M5 : Notification WhatsApp générique sans exposer le nom complet ni les données cliniques dans l'URL
              const waMsg = encodeURIComponent(`Bonjour, votre compte-rendu d'analyse (${o.order_code}) est disponible dans votre espace confidentiel Pharma-Garde.`);
              return `
                <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.7); border:1px solid ${isPub ? 'rgba(52,211,153,0.4)' : 'rgba(251,191,36,0.4)'};">
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:4px;">
                    <strong style="color:#fbbf24; font-family:monospace; font-size:12.5px;">${esc(o.order_code)}</strong>
                    <span style="padding:2px 8px; border-radius:999px; font-size:10.5px; font-weight:800; background:${isPub ? 'rgba(16,185,129,0.18)' : 'rgba(245,158,11,0.18)'}; color:${isPub ? '#34d399' : '#fbbf24'};">
                      ${isPub ? '🔔 Publié' : '🔬 En cours'}
                    </span>
                  </div>
                  <div style="font-weight:800; color:#fff; font-size:13.5px;">${esc(o.exam_name)}</div>
                  <div style="font-size:11.5px; color:#cbd5e1; margin:3px 0 8px;">
                    👤 ${esc(o.patient_name)} (<code style="color:#38bdf8;">${esc(o.patient_code || 'Sans code DMP')}</code>) · 🕒 ${esc(new Date(o.created_at).toLocaleString('fr-FR'))}
                  </div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    ${!isPub ? `<button type="button" class="btn btn--primary btn--sm" data-lab-action="publish-order" data-id="${esc(o.id)}" ${isVerified ? '' : 'disabled title="Agrément MINSANTE requis pour publier"'}>🔔 Valider &amp; Publier</button>` : ''}
                    ${isPub ? `<button type="button" class="btn btn--secondary btn--sm" data-lab-action="download-order-pdf" data-id="${esc(o.id)}">📄 PDF Officiel</button>` : ''}
                    ${isPub && waPhone ? `<a href="https://wa.me/237${esc(waPhone)}?text=${waMsg}" target="_blank" rel="noopener noreferrer" class="btn btn--secondary btn--sm" style="color:#34d399; border-color:rgba(52,211,153,0.4);">💬 Alerte WhatsApp</a>` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function buildParamRowHtml(p) {
    return `
      <div class="lab-param-row">
        <input type="text" class="form-input lp-name" placeholder="Paramètre" value="${esc(p.name || '')}" aria-label="Paramètre" style="min-height:38px; font-size:12px;">
        <input type="text" class="form-input lp-val" placeholder="Valeur" value="${esc(p.value || '')}" aria-label="Valeur" style="min-height:38px; font-size:12px;">
        <input type="text" class="form-input lp-unit" placeholder="Unité" value="${esc(p.unit || '')}" aria-label="Unité" style="min-height:38px; font-size:12px;">
        <input type="text" class="form-input lp-ref" placeholder="Norme" value="${esc(p.ref_range || '')}" aria-label="Norme de référence" style="min-height:38px; font-size:12px;">
        <select class="form-input form-select lp-flag" aria-label="Interprétation" style="min-height:38px; font-size:11.5px;">
          <option value="normal" ${p.flag === 'normal' ? 'selected' : ''}>✅ Normal</option>
          <option value="low" ${p.flag === 'low' ? 'selected' : ''}>🔵 Bas</option>
          <option value="high" ${p.flag === 'high' ? 'selected' : ''}>🟠 Élevé</option>
          <option value="critical" ${p.flag === 'critical' ? 'selected' : ''}>🔴 Critique</option>
        </select>
      </div>
    `;
  }

  function addParamRow(prefill) {
    const wrap = document.getElementById('lab-params-rows');
    if (!wrap) return;
    const div = document.createElement('div');
    div.innerHTML = buildParamRowHtml(prefill || { name: '', value: '', unit: '', ref_range: '', flag: 'normal' });
    wrap.appendChild(div.firstElementChild);
  }

  function applyTemplate(key) {
    const tpl = EXAM_TEMPLATES[key];
    if (!tpl) return;
    const nameEl = document.getElementById('lab-exam-name');
    const catEl = document.getElementById('lab-exam-cat');
    const concEl = document.getElementById('lab-conclusion');
    const wrap = document.getElementById('lab-params-rows');
    if (nameEl) nameEl.value = tpl.name;
    if (catEl) catEl.value = tpl.category;
    if (concEl) concEl.value = tpl.conclusion;
    if (wrap) wrap.innerHTML = tpl.params.map(buildParamRowHtml).join('');
  }

  function collectParamsFromForm() {
    const out = [];
    document.querySelectorAll('.lab-param-row').forEach((row) => {
      const name = (row.querySelector('.lp-name')?.value || '').trim();
      const value = (row.querySelector('.lp-val')?.value || '').trim();
      const unit = (row.querySelector('.lp-unit')?.value || '').trim();
      const ref_range = (row.querySelector('.lp-ref')?.value || '').trim();
      const flag = row.querySelector('.lp-flag')?.value || 'normal';
      if (name && value) out.push({ name, value, unit, ref_range, flag });
    });
    return out;
  }

  async function publishViaRpc(facility, orderPayload) {
    if (!window.supabase || typeof window.supabase.rpc !== 'function') {
      throw new Error('Connexion au serveur Supabase requise pour enregistrer le résultat.');
    }
    const integrityHash = await sha256Hex(JSON.stringify({
      orderCode: orderPayload.order_code,
      facility: facility.id,
      patient: orderPayload.patient_code || orderPayload.patient_phone || orderPayload.patient_name,
      examName: orderPayload.exam_name,
      parameters: orderPayload.parameters,
      conclusion: orderPayload.conclusion
    }));
    const { data, error } = await window.supabase.rpc('facility_publish_lab_result', {
      p_payload: Object.assign({}, orderPayload, { integrity_hash: integrityHash })
    });
    if (error || !data || !data.ok) {
      throw new Error((data && data.error) || (error && error.message) || 'Impossible d\'enregistrer le résultat sur le serveur.');
    }
    return data;
  }

  async function submitOrder() {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const patientCode = (document.getElementById('lab-pat-code')?.value || '').trim().toUpperCase();
    const patientName = (document.getElementById('lab-pat-name')?.value || '').trim();
    const patientPhone = (document.getElementById('lab-pat-phone')?.value || '').replace(/\D/g, '').replace(/^(00)?237/, '');
    const examName = (document.getElementById('lab-exam-name')?.value || '').trim();
    const examCat = document.getElementById('lab-exam-cat')?.value || 'biochimie';
    const validator = (document.getElementById('lab-validator')?.value || '').trim() || facility.director_name || 'Biologiste';
    const conclusion = (document.getElementById('lab-conclusion')?.value || '').trim();
    const initStatus = document.getElementById('lab-init-status')?.value === 'published' ? 'published' : 'draft';
    const params = collectParamsFromForm();

    if (!patientName || !examName) {
      toast('⚠️ Veuillez indiquer le nom du patient et l\'intitulé de l\'examen.', 'error');
      return;
    }
    if (patientCode && !/^PG-PAT-[A-Z0-9-]{4,}$/i.test(patientCode)) {
      toast('⚠️ Format du Code Carnet Patient invalide (attendu : PG-PAT-XXXXXX).', 'error');
      return;
    }

    try {
      const orderCode = `LAB-${new Date().getFullYear()}-${randomHex(4)}`;
      const examOrderId = (document.getElementById('lab-exam-order-id')?.value || '').trim();
      const examOrderCode = (document.getElementById('lab-exam-order-code')?.value || '').trim().toUpperCase();
      const specimenCode = (document.getElementById('lab-specimen-code')?.value || '').trim().toUpperCase();
      const res = await publishViaRpc(facility, {
        order_code: orderCode,
        patient_code: patientCode,
        patient_name: patientName,
        patient_phone: patientPhone,
        exam_category: examCat,
        exam_name: examName,
        exam_order_id: examOrderId || null,
        exam_order_code: examOrderCode || null,
        status: initStatus,
        parameters: params,
        conclusion,
        validator_name: validator,
        validator_license: facility.license_number || '',
        source_system: 'web_portal'
      });

      if (specimenCode && res && res.order_id && window.supabase) {
        try {
          await window.supabase.from('lab_analysis_orders').update({ specimen_code: specimenCode }).eq('id', res.order_id);
        } catch (e) {}
      }

      await syncOrdersFromCloud(facility);
      toast(initStatus === 'published'
        ? (res.doctor_notified
            ? `🔔 Résultat ${res.order_code} publié, déposé au DMP et transmis automatiquement au médecin prescripteur !`
            : (res.dmp_delivered
                ? `🔔 Résultat ${res.order_code} publié et déposé dans le Carnet Médical (${patientCode}) !`
                : `🔔 Résultat ${res.order_code} publié et archivé sur le serveur !`))
        : `🔬 Brouillon ${res.order_code} enregistré sur le serveur.`, 'success');
      renderAnalysesPanel(document.getElementById('fpanel-analyses'), facility);
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function publishExistingOrder(orderId) {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const order = getOrders().find((o) => o.id === orderId);
    if (!order) return;
    try {
      const res = await publishViaRpc(facility, {
        order_code: order.order_code,
        patient_code: order.patient_code || '',
        patient_name: order.patient_name,
        patient_phone: order.patient_phone || '',
        exam_category: order.exam_category || 'biochimie',
        exam_name: order.exam_name,
        status: 'published',
        parameters: order.parameters || [],
        conclusion: order.conclusion || '',
        validator_name: order.validator_name || facility.director_name || 'Biologiste',
        validator_license: facility.license_number || '',
        source_system: order.source_system || 'web_portal'
      });
      await syncOrdersFromCloud(facility);
      toast(`🔔 Résultat ${res.order_code} validé et publié sur le serveur !`, 'success');
      renderAnalysesPanel(document.getElementById('fpanel-analyses'), facility);
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function downloadOrderPDF(orderId) {
    const order = getOrders().find((o) => String(o.id) === String(orderId) || String(o.dmp_record_id) === String(orderId));
    if (!order) {
      toast('⚠️ Compte-rendu introuvable.', 'error');
      return;
    }
    try {
      if (window.PGLoadHtml2Pdf) await window.PGLoadHtml2Pdf();
      const params = Array.isArray(order.parameters) ? order.parameters : [];
      const dt = new Date(order.published_at || order.created_at || Date.now()).toLocaleString('fr-FR');
      const rowsHtml = params.map((p) => {
        const fl = String(p.flag || 'normal').toLowerCase();
        const flColor = fl === 'critical' ? '#dc2626' : (fl === 'high' || fl === 'low' ? '#d97706' : '#059669');
        const flLabel = fl === 'critical' ? 'CRITIQUE' : (fl === 'high' ? 'Élevé' : fl === 'low' ? 'Bas' : 'Normal');
        return `<tr>
          <td style="padding:7px 8px; border-bottom:1px solid #e2e8f0; font-weight:600;">${esc(p.name)}</td>
          <td style="padding:7px 8px; border-bottom:1px solid #e2e8f0; font-weight:800; color:${flColor};">${esc(p.value)} ${esc(p.unit || '')}</td>
          <td style="padding:7px 8px; border-bottom:1px solid #e2e8f0; color:#475569;">${esc(p.ref_range || '—')}</td>
          <td style="padding:7px 8px; border-bottom:1px solid #e2e8f0; font-weight:700; color:${flColor};">${flLabel}</td>
        </tr>`;
      }).join('');
      const el = document.createElement('div');
      el.style.cssText = 'font-family:Inter,Arial,sans-serif; color:#0f172a; padding:24px; background:#fff; max-width:740px;';
      el.innerHTML = `
        <div style="display:flex; justify-content:space-between; border-bottom:3px solid #7c3aed; padding-bottom:12px; margin-bottom:14px;">
          <div>
            <div style="font-size:18px; font-weight:900; color:#5b21b6;">🔬 ${esc(order.facility_name || 'Laboratoire Pharma-Garde')}</div>
            <div style="font-size:12px; color:#475569;">Compte-rendu Officiel d'Analyse Médicale · Cameroun</div>
          </div>
          <div style="text-align:right; font-size:12px;">
            <div style="font-family:monospace; font-weight:800; color:#0f172a;">Réf : ${esc(order.order_code)}</div>
            <div style="color:#64748b;">${esc(dt)}</div>
          </div>
        </div>
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:10px 12px; margin-bottom:14px; font-size:12.5px;">
          <strong>Patient :</strong> ${esc(order.patient_name)} &nbsp;·&nbsp;
          <strong>Code DMP :</strong> ${esc(order.patient_code || 'Non lié')} &nbsp;·&nbsp;
          <strong>Examen :</strong> ${esc(order.exam_name)}
        </div>
        ${params.length > 0 ? `
          <table style="width:100%; border-collapse:collapse; font-size:12px; margin-bottom:14px;">
            <thead>
              <tr style="background:#ede9fe; text-align:left;">
                <th style="padding:7px 8px;">Paramètre</th>
                <th style="padding:7px 8px;">Résultat</th>
                <th style="padding:7px 8px;">Valeurs de référence</th>
                <th style="padding:7px 8px;">Interprétation</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        ` : ''}
        ${order.conclusion ? `<div style="padding:10px 12px; border-left:4px solid #7c3aed; background:#faf5ff; font-size:12.5px; margin-bottom:14px;"><strong>Conclusion biologique :</strong> ${esc(order.conclusion)}</div>` : ''}
        <div style="display:flex; justify-content:space-between; align-items:flex-end; border-top:1px solid #e2e8f0; padding-top:10px; font-size:11.5px; color:#475569;">
          <div>Validé par : <strong>${esc(order.validator_name || 'Biologiste responsable')}</strong></div>
          <div>Pharma-Garde Cameroun · Document authentifié</div>
        </div>
      `;
      if (typeof window.html2pdf === 'function') {
        await window.html2pdf().set({
          margin: 10,
          filename: `${order.order_code || 'resultat-analyse'}.pdf`,
          image: { type: 'jpeg', quality: 0.96 },
          html2canvas: { scale: 2 },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
        }).from(el).save();
        toast('📄 Compte-rendu PDF téléchargé.', 'success');
      } else {
        const fullDoc = '<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>' + esc(order.order_code || 'Compte-rendu') + '</title></head><body>' + el.outerHTML + '</body></html>';
        const blobUrl = URL.createObjectURL(new Blob([fullDoc], { type: 'text/html;charset=utf-8' }));
        window.open(blobUrl, '_blank', 'noopener,noreferrer');
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      }
    } catch (err) {
      toast('❌ Impossible de générer le PDF : ' + (err && err.message ? err.message : 'erreur'), 'error');
    }
  }

  function prefillFromBooking(patientName, patientPhone, examName, examOrderId) {
    if (window.FacilityApp) FacilityApp.switchTab('analyses');
    setTimeout(() => {
      const pn = document.getElementById('lab-pat-name');
      const pp = document.getElementById('lab-pat-phone');
      const en = document.getElementById('lab-exam-name');
      const eoid = document.getElementById('lab-exam-order-id');
      if (pn) pn.value = patientName || '';
      if (pp) pp.value = patientPhone || '';
      if (en) en.value = examName || '';
      if (eoid) eoid.value = examOrderId || '';
    }, 60);
  }

  // ════════════════════════════════════════════════════════════════
  // ONGLET 2 : CONNECTEUR UNIVERSEL SIL / SIH / LIS / HIS
  // ════════════════════════════════════════════════════════════════
  function renderConnectorPanel(host, facility) {
    if (!host || !facility) return;
    bindLabDelegation();
    const cfg = getConnectorCfg(facility.id);
    const webhookUrl = 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/lab-results-webhook';
    const freshKey = _freshApiKeys[facility.id] || '';
    const displayedKey = freshKey ? freshKey : (cfg.api_key_masked || 'Cliquez 🔄 pour générer votre clé API secrète');

    host.innerHTML = `
      <div class="pharm-card" style="margin-bottom:14px; border-color:rgba(56,189,248,0.45);">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
          <div>
            <h3 style="margin:0; font-size:15.5px; font-weight:900; color:#38bdf8;">🔌 Connecteur Universel SIL / SIH / Imagerie</h3>
            <p style="font-size:12px; color:#94a3b8; margin:4px 0 0;">
              Connectez Pharma-Garde directement au logiciel de votre Laboratoire, Hôpital ou Clinique (JSON, FHIR R4 Bundle/DiagnosticReport, HL7 v2 ORU^R01).
            </p>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn--secondary btn--sm" data-lab-action="test-daemon">📡 Tester Daemon Local</button>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:10px; margin-bottom:12px;">
          <div class="form-group">
            <label class="form-label" for="sil-vendor">Logiciel SIL / SIH Existant</label>
            <select id="sil-vendor" class="form-input form-select">
              <option value="openlis" ${cfg.software_vendor === 'openlis' ? 'selected' : ''}>OpenLIS / OpenELIS Global</option>
              <option value="senaite" ${cfg.software_vendor === 'senaite' ? 'selected' : ''}>SENAITE / Bika LIMS</option>
              <option value="openmrs" ${cfg.software_vendor === 'openmrs' ? 'selected' : ''}>OpenMRS / Bahmni (Hôpital)</option>
              <option value="openclinic" ${cfg.software_vendor === 'openclinic' ? 'selected' : ''}>OpenClinic GA (SIH Cameroun/Afrique)</option>
              <option value="glims" ${cfg.software_vendor === 'glims' ? 'selected' : ''}>GLIMS / SilLab / MedaSys / Hexalis</option>
              <option value="hl7_fhir" ${cfg.software_vendor === 'hl7_fhir' ? 'selected' : ''}>Serveur HL7 v2 (ORU^R01) / FHIR R4</option>
              <option value="db_direct" ${cfg.software_vendor === 'db_direct' ? 'selected' : ''}>Base MySQL / PostgreSQL / SQL Server</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="sil-protocol">Protocole d'Échange</label>
            <select id="sil-protocol" class="form-input form-select">
              <option value="webhook_json" ${cfg.protocol === 'webhook_json' ? 'selected' : ''}>Webhook HTTPS JSON Temps Réel</option>
              <option value="hl7_v2" ${cfg.protocol === 'hl7_v2' ? 'selected' : ''}>HL7 v2.5 (ORU^R01 — Labos/Hôpitaux)</option>
              <option value="fhir_r4" ${cfg.protocol === 'fhir_r4' ? 'selected' : ''}>HL7 FHIR R4 (DiagnosticReport / Bundle)</option>
              <option value="local_daemon" ${cfg.protocol === 'local_daemon' ? 'selected' : ''}>Daemon Local (Surveillance dossier exports)</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="sil-endpoint">URL Serveur / Daemon Local</label>
            <input type="url" id="sil-endpoint" class="form-input" value="${esc(cfg.endpoint_url || 'http://127.0.0.1:8090')}">
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:12px;" class="pg-two-col">
          <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.8); border:1px solid rgba(56,189,248,0.3);">
            <div style="font-size:11px; font-weight:800; color:#38bdf8; margin-bottom:4px;">🌐 URL WEBHOOK CLOUD (HTTPS POST)</div>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              <input type="text" readonly class="form-input" value="${webhookUrl}" aria-label="URL Webhook Cloud" style="flex:1; min-width:160px; font-family:monospace; font-size:11px; min-height:36px;">
              <button type="button" class="btn btn--secondary btn--sm" data-lab-action="copy-webhook" aria-label="Copier URL Webhook">📋</button>
            </div>
          </div>
          <div style="padding:10px 12px; border-radius:10px; background:rgba(15,23,42,0.8); border:1px solid rgba(251,191,36,0.35);">
            <div style="font-size:11px; font-weight:800; color:#fbbf24; margin-bottom:4px;">🔑 CLÉ API SECRÈTE (X-Facility-Key · Hachée SHA-256)</div>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              <input type="text" readonly id="sil-api-key-display" class="form-input" value="${esc(displayedKey)}" aria-label="Clé API secrète" style="flex:1; min-width:150px; font-family:monospace; font-size:11px; min-height:36px; color:#fbbf24;">
              <button type="button" class="btn btn--secondary btn--sm" data-lab-action="copy-apikey" aria-label="Copier clé API">📋</button>
              <button type="button" class="btn btn--secondary btn--sm" data-lab-action="rotate-apikey" title="Générer / régénérer la clé" aria-label="Régénérer la clé API">🔄</button>
            </div>
          </div>
        </div>

        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
          <button type="button" class="btn btn--primary btn--sm" data-lab-action="save-connector">💾 Enregistrer la Liaison SIL/SIH</button>
          <button type="button" class="btn btn--secondary btn--sm" data-lab-action="download-config">📥 Télécharger sil-sih-config.json</button>
          <label class="btn btn--secondary btn--sm" for="sil-import-file" style="cursor:pointer;">
            📁 Importer Fichier Résultat (JSON / FHIR / HL7 / CSV)
            <input type="file" id="sil-import-file" accept=".json,.hl7,.txt,.csv" style="display:none;">
          </label>
        </div>
        <div id="sil-test-status" style="margin-top:10px; font-size:12px; color:#94a3b8;"></div>
      </div>

      <div class="pharm-card">
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:8px;">
          <h4 style="margin:0; font-size:14px; font-weight:800; color:#34d399;">📟 Journal Passerelle SIL / SIH (${(cfg.logs || []).length})</h4>
          <span style="font-size:11px; color:#94a3b8;">Script local : <code>connecteur/pharmagarde-sil-sih-connector.js</code></span>
        </div>
        <div style="background:#050b14; border:1px solid rgba(52,211,153,0.2); border-radius:10px; padding:10px; max-height:210px; overflow-y:auto; font-family:monospace; font-size:11.5px;">
          ${(cfg.logs || []).map((l) => `
            <div style="padding:3px 0; border-bottom:1px solid rgba(255,255,255,0.04); color:${l.level === 'warn' ? '#fbbf24' : '#34d399'};">
              <span style="color:#64748b;">[${esc(new Date(l.ts).toLocaleTimeString('fr-FR'))}]</span> ${esc(l.text)}
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  function notifyCopied(label) { toast(`📋 ${label} copiée dans le presse-papiers !`, 'info'); }

  async function saveConnectorSettings() {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const cfg = getConnectorCfg(facility.id);
    cfg.software_vendor = document.getElementById('sil-vendor')?.value || 'openlis';
    cfg.protocol = document.getElementById('sil-protocol')?.value || 'webhook_json';
    cfg.endpoint_url = (document.getElementById('sil-endpoint')?.value || 'http://127.0.0.1:8090').trim().replace(/\/$/, '');
    try {
      await syncConnectorToCloud(facility, cfg, _freshApiKeys[facility.id] || null);
      saveConnectorCfg(facility.id, cfg);
      appendConnLog(facility.id, 'info', `Configuration synchronisée sur Supabase : ${cfg.software_vendor.toUpperCase()} (${cfg.protocol})`);
      toast('💾 Configuration Connecteur SIL/SIH enregistrée sur le serveur !', 'success');
      renderConnectorPanel(document.getElementById('fpanel-connector'), facility);
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function rotateApiKey() {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const cfg = getConnectorCfg(facility.id);
    try {
      const freshKey = generateSilApiKey();
      await syncConnectorToCloud(facility, cfg, freshKey);
      _freshApiKeys[facility.id] = freshKey;
      cfg.api_key_masked = maskKey(freshKey);
      cfg.local_token = generateLocalToken();
      saveConnectorCfg(facility.id, cfg);
      appendConnLog(facility.id, 'warn', 'Nouvelle clé API secrète générée et enregistrée côté serveur (SHA-256). Téléchargez sil-sih-config.json maintenant.');
      toast('🔑 Nouvelle clé API générée (copiez ou téléchargez sil-sih-config.json maintenant).', 'info');
      renderConnectorPanel(document.getElementById('fpanel-connector'), facility);
    } catch (err) {
      toast('❌ ' + err.message, 'error');
    }
  }

  async function testLocalDaemon() {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const url = (document.getElementById('sil-endpoint')?.value || 'http://127.0.0.1:8090').trim().replace(/\/$/, '');
    if (!/^https?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url)) {
      toast('⚠️ L\'URL du daemon local doit pointer vers localhost ou votre réseau local (http/https).', 'error');
      return;
    }
    const cfg = getConnectorCfg(facility.id);
    const st = document.getElementById('sil-test-status');
    if (st) st.innerHTML = `<span style="color:#fbbf24;">⏳ Test sécurisé vers ${esc(url)}/health...</span>`;
    try {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 3500);
      const r = await fetch(url + '/health', {
        signal: ctrl.signal,
        headers: { 'X-Connector-Token': cfg.local_token || '' }
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const data = await r.json();
      appendConnLog(facility.id, 'info', `🟢 Daemon SIL/SIH connecté (${data.software_vendor || 'OK'}) — ${data.total_results || 0} résultats indexés.`);
      if (st) st.innerHTML = `<span style="color:#34d399; font-weight:800;">🟢 Connecteur SIL/SIH en ligne (${esc(data.service || 'OK')})</span>`;
      toast('🟢 Daemon SIL/SIH connecté !', 'success');
    } catch (e) {
      appendConnLog(facility.id, 'warn', `Daemon local hors-ligne ou token différent sur ${url}. Téléchargez sil-sih-config.json puis lancez le daemon.`);
      if (st) st.innerHTML = `<span style="color:#fbbf24;">ℹ️ Daemon local non joignable sur ${esc(url)} (${esc(e.message)}) — vérifiez sil-sih-config.json ou utilisez le Webhook Cloud HTTPS.</span>`;
    }
  }

  function importExternalResultFile(input) {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    const file = input && input.files && input.files[0];
    if (!facility || !file) return;
    if (file.size > 1024 * 1024) {
      toast('❌ Fichier trop volumineux (limite 1 Mo).', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const raw = String(e.target.result || '');
        const lowerName = file.name.toLowerCase();
        let patientCode = '', patientName = 'Patient Importé', examName = file.name.replace(/\.[^.]+$/, ''), params = [], conclusion = '';
        if (lowerName.endsWith('.json')) {
          const j = JSON.parse(raw);
          if (j.resourceType === 'DiagnosticReport' || j.resourceType === 'Bundle') {
            const report = j.resourceType === 'Bundle' && Array.isArray(j.entry)
              ? ((j.entry.find((en) => en?.resource?.resourceType === 'DiagnosticReport') || {}).resource || j)
              : j;
            const obsList = (j.resourceType === 'Bundle' && Array.isArray(j.entry)
              ? j.entry.map((en) => en?.resource).filter((r) => r?.resourceType === 'Observation')
              : []).concat(Array.isArray(report.contained) ? report.contained.filter((r) => r?.resourceType === 'Observation') : []);
            patientCode = String(report?.subject?.identifier?.value || report?.subject?.reference || '').replace(/^Patient\//, '').trim().toUpperCase();
            patientName = String(report?.subject?.display || patientName);
            examName = String(report?.code?.text || examName);
            conclusion = String(report?.conclusion || '');
            params = obsList.map((o) => ({
              name: String(o?.code?.text || 'Observation'),
              value: String(o?.valueQuantity?.value ?? o?.valueString ?? o?.valueCodeableConcept?.text ?? ''),
              unit: String(o?.valueQuantity?.unit || ''),
              ref_range: '',
              flag: 'normal'
            }));
          } else {
            patientCode = String(j.patient_code || '').trim().toUpperCase();
            patientName = j.patient_name || patientName;
            examName = j.exam_name || examName;
            params = Array.isArray(j.parameters) ? j.parameters : [];
            conclusion = j.conclusion || '';
          }
        } else if (raw.includes('MSH|') || raw.includes('OBX|')) {
          raw.split(/\r?\n/).forEach((line) => {
            const s = line.split('|');
            if (s[0] === 'PID') {
              if (s[3]) patientCode = s[3].split('^')[0].trim().toUpperCase();
              if (s[5]) patientName = s[5].replace(/\^+/g, ' ').trim();
            } else if (s[0] === 'OBR' && s[4]) {
              examName = s[4].split('^')[1] || s[4].split('^')[0];
            } else if (s[0] === 'OBX') {
              const pName = (s[3] || '').split('^')[1] || (s[3] || '').split('^')[0];
              if (pName && s[5]) params.push({ name: pName, value: s[5], unit: s[6] || '', ref_range: s[7] || '', flag: (s[8] === 'H' ? 'high' : s[8] === 'L' ? 'low' : 'normal') });
            }
          });
        } else {
          const lines = raw.split(/\r?\n/).filter(Boolean);
          const sep = lines[0] && lines[0].includes(';') ? ';' : ',';
          for (let i = 1; i < lines.length; i++) {
            const c = lines[i].split(sep).map((x) => x.trim().replace(/^["']|["']$/g, ''));
            if (c[0]) params.push({ name: c[0], value: c[1] || '', unit: c[2] || '', ref_range: c[3] || '', flag: (c[4] || 'normal').toLowerCase() });
          }
        }

        const orderCode = `IMP-${new Date().getFullYear()}-${randomHex(4)}`;
        const res = await publishViaRpc(facility, {
          order_code: orderCode,
          patient_code: patientCode,
          patient_name: patientName,
          patient_phone: '',
          exam_category: 'biochimie',
          exam_name: examName,
          status: 'published',
          parameters: params,
          conclusion: conclusion || `Importé depuis ${file.name}`,
          validator_name: facility.director_name || 'Biologiste',
          validator_license: facility.license_number || '',
          source_system: 'sih_connector'
        });

        await syncOrdersFromCloud(facility);
        appendConnLog(facility.id, 'info', `📁 Import ${file.name} enregistré (${res.order_code}, ${params.length} paramètre(s)).`);
        toast(`📁 Fichier ${file.name} importé et enregistré (${res.order_code}) !`, 'success');
        renderConnectorPanel(document.getElementById('fpanel-connector'), facility);
      } catch (err) {
        toast('❌ Erreur import fichier : ' + err.message, 'error');
      } finally {
        if (input) input.value = '';
      }
    };
    reader.readAsText(file);
  }

  function downloadConnectorConfig() {
    const facility = window.FacilityApp && FacilityApp.getCurrentFacility();
    if (!facility) return;
    const cfg = getConnectorCfg(facility.id);
    const rawKey = _freshApiKeys[facility.id] || '';
    if (!rawKey) {
      toast('⚠️ Cliquez d\'abord sur 🔄 pour générer une clé API active avant de télécharger sil-sih-config.json.', 'warning');
      return;
    }
    const out = {
      facility_id: facility.id,
      facility_name: facility.name,
      facility_type: facility.facility_type || 'laboratory',
      software_vendor: cfg.software_vendor,
      webhook_url: 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/lab-results-webhook',
      api_key: rawKey,
      local_token: cfg.local_token,
      poll_interval_ms: 15000
    };
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sil-sih-config.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('📥 sil-sih-config.json téléchargé (incluant api_key et local_token).', 'success');
  }

  window.PGLabManager = {
    renderAnalysesPanel,
    renderConnectorPanel,
    syncOrdersFromCloud,
    computeAutoFlag,
    applyTemplate,
    addParamRow,
    submitOrder,
    publishExistingOrder,
    prefillFromBooking,
    saveConnectorSettings,
    rotateApiKey,
    testLocalDaemon,
    importExternalResultFile,
    downloadConnectorConfig,
    notifyCopied,
    resetState
  };
})(window);

