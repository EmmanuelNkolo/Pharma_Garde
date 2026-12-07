/**
 * Pharma-Garde — Payment Module
 * Handles Mobile Money payments (Orange Money & MTN MoMo) with 24-hour Unlimited Search Sessions.
 *
 * IMPORTANT: The merchant account is NEVER exposed client-side.
 * It is configured server-side in Supabase Edge Functions.
 */

const Payment = (() => {
  // ── Constants ──────────────────────────────────────────
  const SEARCH_COST = 100; // FCFA
  const SESSION_DURATION = 24 * 60 * 60 * 1000; // 24 hours in milliseconds
  const SESSION_KEY = 'pharmagarde_payment_session';
  const PHONE_KEY = 'pharmagarde_client_phone';
  const PENDING_TX_KEY = 'pharmagarde_pending_payment_tx';
  const COOKIE_KEY = 'pg_pass_24h';
  const CLIENT_SID_KEY = 'pharma_session_id';
  const CLIENT_SID_EXP_KEY = 'pharma_session_id_exp';
  const PENDING_TTL = 2 * 60 * 60 * 1000; // 2h window to recover pending USSD/checkout payment

  // v33.0 (Point 5) : Purge immédiate de toute PII héritée en localStorage (téléphone / tx en attente)
  try {
    localStorage.removeItem(PHONE_KEY);
    localStorage.removeItem(PENDING_TX_KEY);
  } catch (e) {}

  // Jeton session CSPRNG 128 bits avec expiration stricte 24h (lie le Pass 24h à cet appareil sans durée illimitée)
  function getClientSessionId() {
    let sid = '';
    let exp = 0;
    const now = Date.now();
    try {
      sid = sessionStorage.getItem(CLIENT_SID_KEY) || localStorage.getItem(CLIENT_SID_KEY) || '';
      exp = Number(localStorage.getItem(CLIENT_SID_EXP_KEY) || 0);
    } catch (e) {}
    if (exp > 0 && exp <= now) {
      sid = '';
      try {
        localStorage.removeItem(CLIENT_SID_KEY);
        localStorage.removeItem(CLIENT_SID_EXP_KEY);
        sessionStorage.removeItem(CLIENT_SID_KEY);
      } catch (e) {}
    }
    if (!sid || sid.length < 24) {
      const bytes = new Uint8Array(16);
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
      }
      sid = 'PGS_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      const nextExp = now + SESSION_DURATION;
      try {
        sessionStorage.setItem(CLIENT_SID_KEY, sid);
        localStorage.setItem(CLIENT_SID_KEY, sid);
        localStorage.setItem(CLIENT_SID_EXP_KEY, String(nextExp));
      } catch (e) {}
    } else if (!exp) {
      try {
        sessionStorage.setItem(CLIENT_SID_KEY, sid);
        localStorage.setItem(CLIENT_SID_EXP_KEY, String(now + SESSION_DURATION));
      } catch (e) {}
    }
    return sid;
  }

  async function extractEdgeError(error, data, fallback) {
    if (data && data.error) return String(data.error);
    if (error && error.context && typeof error.context.json === 'function') {
      try {
        const j = await error.context.json();
        if (j && j.error) return String(j.error);
      } catch (e) {}
    }
    return (error && error.message) || fallback || 'Erreur serveur de paiement';
  }

  // ── Phone number validation (Cameroun — préfixes officiels ART alignés serveur) ──
  const PHONE_PATTERNS = {
    momo: /^(65[0-4]|67\d|68[0-5])\d{6}$/, // MTN MoMo : 650–654, 67x, 680–685
    om: /^(65[5-9]|68[6-9]|69\d)\d{6}$/,   // Orange Money : 655–659, 686–689, 69x
    nexttel: /^66\d{7}$/,                  // Nexttel : 66x (non pris en charge par MoMo / OM)
  };

  /**
   * Normalize a Cameroonian phone number to 9 digits (without +237, 00237 or spaces)
   */
  function normalizePhone(phone) {
    return String(phone || '').replace(/\D/g, '').replace(/^(00)?237/, '');
  }

  /**
   * Validate phone number for the selected operator
   */
  function validatePhone(phone, method) {
    if (!phone) return { valid: false, error: 'Veuillez entrer un numéro de téléphone' };
    const cleaned = normalizePhone(phone);

    if (cleaned.length !== 9) return { valid: false, error: 'Le numéro doit contenir 9 chiffres' };

    if (PHONE_PATTERNS.nexttel.test(cleaned)) {
      return { valid: false, error: 'Les numéros Nexttel (66x) ne sont pas pris en charge par MTN MoMo / Orange Money.' };
    }

    if (method === 'momo') {
      if (!PHONE_PATTERNS.momo.test(cleaned)) {
        return { valid: false, error: 'Ce numéro n\'est pas un numéro MTN MoMo (650–654, 67x, 680–685)' };
      }
    } else if (method === 'om') {
      if (!PHONE_PATTERNS.om.test(cleaned)) {
        return { valid: false, error: 'Ce numéro n\'est pas un numéro Orange Money (655–659, 686–689, 69x)' };
      }
    }

    return { valid: true, cleaned: cleaned };
  }

  /**
   * Cookie helpers (extra persistence fallback for mobile WebViews / Safari / iOS)
   */
  function readSessionCookie() {
    try {
      if (typeof document === 'undefined' || !document.cookie) return null;
      const parts = document.cookie.split(';');
      for (let i = 0; i < parts.length; i++) {
        const kv = parts[i].trim();
        if (kv.indexOf(COOKIE_KEY + '=') === 0) {
          const val = decodeURIComponent(kv.slice(COOKIE_KEY.length + 1));
          const parsed = JSON.parse(val);
          if (parsed && (parsed.expiresAt || parsed.timestamp)) return parsed;
        }
      }
    } catch (e) {}
    return null;
  }

  function writeSessionCookie(sessionObj) {
    try {
      if (typeof document === 'undefined') return;
      const remainingSec = Math.max(60, Math.floor((Number(sessionObj.expiresAt) - Date.now()) / 1000));
      // v28.0 : Ne jamais exposer le numéro de téléphone (PII) dans un cookie lisible/transmis en HTTP
      const compact = JSON.stringify({
        transactionId: sessionObj.transactionId,
        timestamp: sessionObj.timestamp,
        expiresAt: sessionObj.expiresAt
      });
      const secureAttr = (typeof location !== 'undefined' && location.protocol === 'https:') ? '; Secure' : '';
      document.cookie = `${COOKIE_KEY}=${encodeURIComponent(compact)}; Max-Age=${remainingSec}; Path=/; SameSite=Lax${secureAttr}`;
    } catch (e) {}
  }

  function clearSessionCookie() {
    try {
      if (typeof document === 'undefined') return;
      const secureAttr = (typeof location !== 'undefined' && location.protocol === 'https:') ? '; Secure' : '';
      document.cookie = `${COOKIE_KEY}=; Max-Age=0; Path=/; SameSite=Lax${secureAttr}`;
    } catch (e) {}
  }

  /**
   * Persist client phone strictly in sessionStorage (zero persistent PII in localStorage)
   */
  function saveClientPhone(phone) {
    const cleaned = normalizePhone(phone);
    if (!cleaned || cleaned.length !== 9) return '';
    try { localStorage.removeItem(PHONE_KEY); } catch (e) {}
    try { sessionStorage.setItem(PHONE_KEY, cleaned); } catch (e) {}
    return cleaned;
  }

  function getSavedClientPhone() {
    let raw = '';
    try { raw = sessionStorage.getItem(PHONE_KEY) || ''; } catch (e) {}
    if (!raw) {
      const s = getSessionRaw();
      if (s && s.phone) raw = s.phone;
    }
    return normalizePhone(raw);
  }

  /**
   * Pending transaction persistence (sessionStorage only, strict 2h TTL)
   */
  function savePendingTx(tx) {
    if (!tx || !tx.reference) return;
    const payload = {
      reference: String(tx.reference),
      merchantReference: tx.merchantReference ? String(tx.merchantReference) : '',
      phone: normalizePhone(tx.phone || ''),
      method: tx.method || 'momo',
      amount: Number(tx.amount || SEARCH_COST),
      authorizationUrl: tx.authorizationUrl || '',
      createdAt: Date.now()
    };
    try { localStorage.removeItem(PENDING_TX_KEY); } catch (e) {}
    try { sessionStorage.setItem(PENDING_TX_KEY, JSON.stringify(payload)); } catch (e) {}
  }

  function getPendingTx() {
    let parsed = null;
    try {
      const raw = sessionStorage.getItem(PENDING_TX_KEY);
      if (raw) parsed = JSON.parse(raw);
    } catch (e) {}
    if (!parsed || !parsed.reference) return null;
    if (Date.now() - Number(parsed.createdAt || 0) > PENDING_TTL) {
      clearPendingTx();
      return null;
    }
    return parsed;
  }

  function clearPendingTx() {
    try { localStorage.removeItem(PENDING_TX_KEY); } catch (e) {}
    try { sessionStorage.removeItem(PENDING_TX_KEY); } catch (e) {}
  }

  /**
   * Internal: Read session object from localStorage, sessionStorage, or cookie
   * v21.0 : borne strictement l'expiration à timestamp + 24h (anti-prolongation locale)
   * et privilégie les sessions munies d'un jeton serveur `passToken`.
   * NB : L'autorisation réelle de création de demande est vérifiée côté serveur (SQL).
   */
  function getSessionRaw() {
    let best = null;
    let bestScore = -1;
    const now = Date.now();
    const candidates = [];

    try {
      const fromLocal = localStorage.getItem(SESSION_KEY);
      if (fromLocal) candidates.push(JSON.parse(fromLocal));
    } catch (e) {}

    try {
      const fromSession = sessionStorage.getItem(SESSION_KEY);
      if (fromSession) candidates.push(JSON.parse(fromSession));
    } catch (e) {}

    const fromCookie = readSessionCookie();
    if (fromCookie) candidates.push(fromCookie);

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!c || (!c.expiresAt && !c.timestamp)) continue;
      const ts = Number(c.timestamp || 0);
      // Rejeter toute horodatation forgée dans le futur (> +5 min)
      if (ts > now + 5 * 60 * 1000) continue;
      const rawExp = c.expiresAt ? Number(c.expiresAt) : (ts + SESSION_DURATION);
      if (isNaN(rawExp)) continue;
      // Borner strictement l'expiration à au plus 24h après le timestamp (et jamais > now + 24h)
      const boundedExp = ts > 0
        ? Math.min(rawExp, ts + SESSION_DURATION, now + SESSION_DURATION)
        : Math.min(rawExp, now + SESSION_DURATION);
      const hasToken = typeof c.passToken === 'string' && c.passToken.indexOf('PGPASS.') === 0;
      const normalized = Object.assign({}, c, { expiresAt: boundedExp });
      const score = (hasToken ? 1e15 : 0) + boundedExp;
      if (score > bestScore) {
        bestScore = score;
        best = normalized;
      }
    }

    // Re-mirror valid session across storages WITHOUT persisting PII phone in localStorage (v33.0)
    if (best && best.expiresAt > now) {
      try {
        if (!localStorage.getItem(SESSION_KEY)) {
          const safeLocal = Object.assign({}, best);
          delete safeLocal.phone;
          localStorage.setItem(SESSION_KEY, JSON.stringify(safeLocal));
        }
        if (best.phone && !sessionStorage.getItem(PHONE_KEY)) {
          sessionStorage.setItem(PHONE_KEY, normalizePhone(best.phone));
        }
      } catch (e) {}
    }

    return best;
  }

  /**
   * Check if user has an active payment session (valid for 24h)
   */
  function hasActiveSession() {
    const session = getSessionRaw();
    if (!session) return false;

    const now = Date.now();
    const expiresAt = session.expiresAt
      ? Number(session.expiresAt)
      : (Number(session.timestamp) + SESSION_DURATION);

    if (!isNaN(expiresAt) && expiresAt > now) {
      return true;
    }

    // Session has expired — clear it cleanly
    clearSession();
    return false;
  }

  /**
   * Create or renew a 24-hour payment session
   */
  function createSession(transactionId, phone, customTimestamp, passToken) {
    const cleanedPhone = normalizePhone(phone || getSavedClientPhone());
    const parsedCustom = customTimestamp ? Number(customTimestamp) : NaN;
    const now = (!isNaN(parsedCustom) && parsedCustom > 0) ? parsedCustom : Date.now();

    const sessionObj = {
      transactionId: transactionId || ('SES_' + now),
      phone: cleanedPhone,
      passToken: passToken || '',
      timestamp: now,
      expiresAt: now + SESSION_DURATION,
      createdAtIso: new Date(now).toISOString(),
    };

    // v33.0 : localStorage conserve le Pass 24h SANS numéro de téléphone (PII uniquement en sessionStorage)
    const localSessionSafe = Object.assign({}, sessionObj);
    delete localSessionSafe.phone;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(localSessionSafe));
      localStorage.removeItem(PHONE_KEY);
      localStorage.setItem(CLIENT_SID_EXP_KEY, String(sessionObj.expiresAt));
    } catch (e) {}

    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(sessionObj));
      if (cleanedPhone) sessionStorage.setItem(PHONE_KEY, cleanedPhone);
    } catch (e) {}

    writeSessionCookie(sessionObj);
    clearPendingTx();

    return sessionObj;
  }

  /**
   * Clear active payment session
   */
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
    clearSessionCookie();
  }

  function clearAllClientData() {
    clearSession();
    clearPendingTx();
    try {
      localStorage.removeItem(PHONE_KEY);
      localStorage.removeItem(CLIENT_SID_KEY);
      localStorage.removeItem(CLIENT_SID_EXP_KEY);
      localStorage.removeItem('pharma_active_requests');
      localStorage.removeItem('pharma_my_reservations');
    } catch (e) {}
    try {
      sessionStorage.removeItem(PHONE_KEY);
      sessionStorage.removeItem(CLIENT_SID_KEY);
      sessionStorage.removeItem('pharma_active_requests');
      sessionStorage.removeItem('pharma_my_reservations');
    } catch (e) {}
  }

  /**
   * Get the session expiry time remaining (in ms)
   */
  function getSessionTimeRemaining() {
    const session = getSessionRaw();
    if (!session) return 0;

    const now = Date.now();
    const expiresAt = session.expiresAt
      ? Number(session.expiresAt)
      : (Number(session.timestamp) + SESSION_DURATION);

    if (!isNaN(expiresAt) && expiresAt > now) {
      return Math.max(0, expiresAt - now);
    }
    return 0;
  }

  /**
   * Get detailed session info for UI badges and countdowns
   */
  function getSessionInfo() {
    const active = hasActiveSession();
    if (!active) {
      return {
        active: false,
        remainingMs: 0,
        remainingHours: 0,
        remainingMinutes: 0,
        formatted: 'Expiré',
        phone: getSavedClientPhone(),
        transactionId: '',
        passToken: ''
      };
    }

    const session = getSessionRaw() || {};
    const remainingMs = getSessionTimeRemaining();
    const remainingHours = Math.floor(remainingMs / (3600 * 1000));
    const remainingMinutes = Math.floor((remainingMs % (3600 * 1000)) / (60 * 1000));

    let formatted = '';
    if (remainingHours > 0) {
      formatted = `${remainingHours}h ${remainingMinutes < 10 ? '0' + remainingMinutes : remainingMinutes}m`;
    } else {
      formatted = `${Math.max(1, remainingMinutes)}m`;
    }

    const phone = normalizePhone(session.phone) || getSavedClientPhone();

    return {
      active: true,
      remainingMs,
      remainingHours,
      remainingMinutes,
      formatted,
      phone,
      transactionId: session.transactionId || '',
      passToken: session.passToken || ''
    };
  }

  /**
   * Check whether a pending payment transaction (after USSD or NotchPay hosted checkout) was confirmed
   */
  async function checkPendingTransaction() {
    if (hasActiveSession()) return true;
    const pending = getPendingTx();
    if (!pending || !pending.reference) return false;

    const statusCheck = await checkPaymentStatus(pending.reference, pending.phone, { dbOnly: false });
    if (statusCheck.status === 'SUCCESSFUL') {
      const refIso = statusCheck.confirmedAt || statusCheck.createdAt;
      const ts = refIso ? new Date(refIso).getTime() : Date.now();
      createSession(pending.reference, pending.phone || statusCheck.phone || '', ts, statusCheck.passToken || '');
      return true;
    }
    if (statusCheck.status === 'FAILED') {
      clearPendingTx();
    }
    return false;
  }

  /**
   * Verify and auto-restore session from Supabase backend (Edge Function + direct DB fallback)
   * if client has paid within the last 24h
   */
  async function verifyRemoteSession(phone) {
    if (hasActiveSession()) return true;
    if (!window.supabase || !window.supabase.functions) return false;

    const cleaned = normalizePhone(phone || getSavedClientPhone());
    const pending = getPendingTx();
    const rawSess = getSessionRaw();
    const savedPassToken = (rawSess && rawSess.passToken) || '';

    if (cleaned.length !== 9 && !pending && !savedPassToken) return false;

    // v20.0 : Vérification exclusivement côté serveur (scopée par `session_id` / `pending_reference` / `pass_token`)
    try {
      const { data, error } = await window.supabase.functions.invoke('notchpay-payment', {
        body: {
          action: 'verify_session',
          phone: cleaned || (pending && pending.phone) || '',
          session_id: getClientSessionId(),
          pass_token: savedPassToken,
          pending_reference: pending ? pending.reference : ''
        }
      });

      if (!error && data && data.success && data.active) {
        const refIso = data.confirmed_at || data.created_at;
        const paymentTime = refIso ? new Date(refIso).getTime() : Date.now();
        const finalPhone = normalizePhone(data.phone || cleaned || (pending && pending.phone));
        createSession(data.reference || 'SES_REMOTE', finalPhone, paymentTime, data.pass_token || savedPassToken);
        return true;
      }
    } catch (efErr) {
      console.warn('[Payment] Edge verify_session warning:', efErr);
    }

    return false;
  }

  /**
   * Unified restore: checks local session -> pending TX -> remote DB session
   */
  let _restoreInFlight = null;
  async function restoreSessionIfAvailable(explicitPhone) {
    if (hasActiveSession()) return true;
    const targetPhone = normalizePhone(explicitPhone || getSavedClientPhone());
    const pending = getPendingTx();
    if (!targetPhone && !pending) return false;

    if (_restoreInFlight && !explicitPhone) return _restoreInFlight;

    const job = (async () => {
      if (pending) {
        const okPending = await checkPendingTransaction();
        if (okPending) return true;
      }
      return await verifyRemoteSession(targetPhone);
    })();

    if (!explicitPhone) {
      _restoreInFlight = job.finally(() => { _restoreInFlight = null; });
      return _restoreInFlight;
    }
    return job;
  }

  /**
   * Get the cost for a search (0 FCFA if session is active, else 100 FCFA)
   */
  function getSearchCost() {
    return hasActiveSession() ? 0 : SEARCH_COST;
  }

  /**
   * Process a payment via Supabase Edge Function — Push USSD direct (sans popup)
   */
  async function processPayment(phone, method, amount) {
    const validation = validatePhone(phone, method);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }

    const cleaned = validation.cleaned;
    // Persist phone BEFORE payment so returning after USSD / redirect always remembers the client
    saveClientPhone(cleaned);

    const payAmount = (typeof amount === 'number' && amount >= 0) ? amount : SEARCH_COST;

    // 1. If session is already active locally, no payment needed!
    if (hasActiveSession()) {
      const info = getSessionInfo();
      return {
        success: true,
        restored: true,
        transactionId: info.transactionId || 'SESSION_ACTIVE',
        message: `Pass 24h actif · Valide encore ${info.formatted}`,
        amount: 0
      };
    }

    // 2. Check pending transaction or remote DB before ever initiating a new charge
    const restored = await restoreSessionIfAvailable(cleaned);
    if (restored) {
      const info = getSessionInfo();
      return {
        success: true,
        restored: true,
        transactionId: info.transactionId || 'SESSION_RESTORED',
        message: `Pass 24h retrouvé et restauré · Valide encore ${info.formatted}`,
        amount: 0
      };
    }

    try {
      if (!window.supabase) {
        return { success: false, error: "Erreur de configuration serveur (Supabase manquant)" };
      }

      const { data, error } = await window.supabase.functions.invoke('notchpay-payment', {
        body: {
          action: 'collect',
          phone: cleaned,
          method: method,
          session_id: getClientSessionId(),
          description: 'Pharma-Garde - Pass 24h Recherche'
        }
      });

      if (error || !data) {
        throw new Error(await extractEdgeError(error, data, "Erreur de connexion au serveur de paiement"));
      }

      // Server-side anti-double-charge confirmed an existing 24h pass
      if (data.success && data.already_active) {
        const refIso = data.confirmed_at || data.created_at;
        const ts = refIso ? new Date(refIso).getTime() : Date.now();
        createSession(data.reference || 'SES_ACTIVE', cleaned, ts, data.pass_token || '');
        const info = getSessionInfo();
        return {
          success: true,
          restored: true,
          transactionId: info.transactionId,
          message: `Pass 24h déjà actif · Valide encore ${info.formatted}`,
          amount: 0
        };
      }

      if (data.success && data.reference) {
        // Save pending transaction IMMEDIATELY before USSD polling or checkout redirect!
        savePendingTx({
          reference: data.reference,
          merchantReference: data.merchant_reference || '',
          phone: cleaned,
          method: method,
          amount: payAmount,
          authorizationUrl: data.authorization_url || ''
        });

        if (!data.direct_charge) {
          const errMsg = data.error_detail || 'Paiement direct refusé. Veuillez vérifier votre solde et réessayer.';

          if (errMsg.toLowerCase().includes('insufficient') || errMsg.toLowerCase().includes('solde')) {
            clearPendingTx();
            return { success: false, error: 'Désolé, votre solde est insuffisant. Veuillez recharger votre compte.' };
          }

          return {
            success: false,
            error: errMsg,
            reference: data.reference,
            phone: cleaned,
            redirect: Boolean(data.authorization_url),
            authorization_url: data.authorization_url
          };
        }

        // Polling payment confirmation (USSD push entered by user)
        return await pollPaymentStatus(
          data.reference,
          payAmount,
          data.message || 'Veuillez entrer votre code PIN sur votre téléphone pour confirmer.',
          cleaned
        );
      } else {
        return { success: false, error: data.error || 'Paiement refusé par l\'opérateur.' };
      }
    } catch (err) {
      if (err && (err.message || '').toLowerCase().includes('insufficient')) {
        return { success: false, error: 'Désolé, votre solde est insuffisant. Veuillez recharger votre compte avant de relancer la recherche.' };
      }
      console.error('Payment Edge Function error:', err);
      return { success: false, error: 'Erreur réseau : ' + (err.message || 'Erreur inconnue') };
    }
  }

  /**
   * Poll payment status until confirmed or timed out
   * v21.0 : lit d'abord l'état DB (mis à jour en temps réel par le webhook NotchPay)
   * et n'interroge l'API NotchPay en direct qu'un cycle sur trois + vérification finale.
   */
  async function pollPaymentStatus(reference, amount, defaultMessage = 'Veuillez patienter...', clientPhone = '') {
    const cleaned = normalizePhone(clientPhone || getSavedClientPhone());
    let isPaid = false;
    let confirmedTs = Date.now();
    let confirmedPassToken = '';
    let finalMessage = defaultMessage;

    let delayMs = 3000;
    let totalElapsed = 0;
    let tick = 0;
    const MAX_TIMEOUT = 120000; // 2 minutes

    while (totalElapsed < MAX_TIMEOUT) {
      await new Promise(r => setTimeout(r, delayMs));
      totalElapsed += delayMs;
      tick++;

      // Interroger NotchPay en direct uniquement toutes les 3 itérations ou au dernier passage
      const isFinalTick = totalElapsed >= MAX_TIMEOUT;
      const shouldQueryLive = isFinalTick || (tick % 3 === 0);
      const statusCheck = await checkPaymentStatus(reference, cleaned, { dbOnly: !shouldQueryLive });

      if (statusCheck.status === 'SUCCESSFUL') {
        isPaid = true;
        confirmedPassToken = statusCheck.passToken || '';
        const refIso = statusCheck.confirmedAt || statusCheck.createdAt;
        if (refIso) {
          const parsed = new Date(refIso).getTime();
          if (!isNaN(parsed)) confirmedTs = parsed;
        }
        finalMessage = 'Paiement de 100 FCFA confirmé avec succès ! Pass 24h activé 🎉';
        break;
      } else if (statusCheck.status === 'FAILED') {
        clearPendingTx();
        return { success: false, error: 'Désolé, le paiement a échoué (Annulé ou solde insuffisant).' };
      }

      delayMs = Math.min(8000, Math.round(delayMs * 1.35));
    }

    if (isPaid) {
      createSession(reference, cleaned, confirmedTs, confirmedPassToken);
      return {
        success: true,
        transactionId: reference,
        message: finalMessage,
        amount: amount
      };
    } else {
      // Keep pending TX stored so if the user finishes their PIN 10 seconds later, return/re-click restores automatically!
      return {
        success: false,
        pending: true,
        reference: reference,
        error: 'Temps d\'attente dépassé. Si vous avez validé votre code PIN, cliquez à nouveau sur « Confirmer » pour activer votre Pass 24h sans repayer.'
      };
    }
  }

  /**
   * Check payment status via Supabase Edge Function (DB webhook state first, optional NotchPay live)
   */
  async function checkPaymentStatus(reference, clientPhone, opts) {
    try {
      if (!window.supabase || !window.supabase.functions) return { status: 'ERROR', error: 'Supabase manquant' };
      const cleaned = normalizePhone(clientPhone || getSavedClientPhone());
      const dbOnly = Boolean(opts && opts.dbOnly === true);

      // Vérification exclusivement côté serveur (Edge Function `notchpay-payment` service_role)
      const { data, error } = await window.supabase.functions.invoke('notchpay-payment', {
        body: {
          action: 'status',
          reference: reference,
          phone: cleaned,
          session_id: getClientSessionId(),
          db_only: dbOnly
        }
      });

      if (error || !data) throw new Error(await extractEdgeError(error, data, 'Erreur de statut'));

      const rawSt = String(data.raw_status || data.status || '').toLowerCase();
      if (rawSt === 'complete' || rawSt === 'completed' || rawSt === 'successful' || rawSt === 'paid') {
        return {
          status: 'SUCCESSFUL',
          createdAt: data.confirmed_at || data.created_at,
          confirmedAt: data.confirmed_at || data.created_at,
          phone: normalizePhone(data.phone || cleaned),
          passToken: data.pass_token || '',
          data: data.data
        };
      } else if (rawSt === 'canceled' || rawSt === 'cancelled' || rawSt === 'failed' || rawSt === 'expired') {
        return { status: 'FAILED', data: data.data };
      }

      return { status: data.status || 'PENDING', data: data.data };
    } catch (error) {
      return { status: 'ERROR', error: error.message };
    }
  }

  return {
    SEARCH_COST,
    SESSION_DURATION,
    normalizePhone,
    validatePhone,
    hasActiveSession,
    createSession,
    clearSession,
    clearAllClientData,
    getClientSessionId,
    getSessionRaw,
    getSessionInfo,
    getSessionTimeRemaining,
    getSearchCost,
    saveClientPhone,
    getSavedClientPhone,
    getPendingTx,
    clearPendingTx,
    checkPendingTransaction,
    verifyRemoteSession,
    restoreSessionIfAvailable,
    processPayment,
    checkPaymentStatus,
    pollPaymentStatus,
  };
})();

window.Payment = Payment;
