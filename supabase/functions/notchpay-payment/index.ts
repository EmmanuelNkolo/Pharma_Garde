// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Paiement Pass 24h Client (100 FCFA)
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • Montant strictement verrouillé serveur : 100 FCFA (client `amount` ignoré)
//   • Suppression TOTALE du repli gratuit sur `requests` et de la recherche floue
//     `JSON.stringify(meta).includes(phone)` + suppression du `limit(300)`
//   • Protection anti-usurpation de Pass 24h : un tiers qui saisit le numéro d'un
//     autre client ne récupère PAS son Pass (exige `pending_reference`, `pass_token`
//     HMAC signé, ou `session_id` CSPRNG >= 20 car. concordant avec le paiement)
//   • Anti-double-débit simultané (`PENDING` < 90s réutilisé)
//   • Aucune écrasement d'un paiement déjà `SUCCESSFUL` par `FAILED`
//   • Aucune PII (téléphone/payload brut) dans les journaux console
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const ALLOWED_ORIGINS = [
  "https://pharma-garde.vercel.app",
  "https://pharmagarde.cm",
  "https://www.pharmagarde.cm",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

function getCorsHeaders(req?: Request): Record<string, string> {
  const origin = req?.headers.get("origin") || "";
  const allowed = origin && (
    ALLOWED_ORIGINS.includes(origin) ||
    /^https:\/\/pharma-garde[a-z0-9-]*\.vercel\.app$/i.test(origin)
  ) ? origin : "https://pharma-garde.vercel.app";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

const PASS_24H_AMOUNT_XAF = 100;
const SESSION_DURATION_MS = 24 * 60 * 60 * 1000;
const SAFE_REF_RE = /^[A-Za-z0-9._-]{6,90}$/;
const FETCH_TIMEOUT_MS = 15_000;

let activeCorsHeaders: Record<string, string> = getCorsHeaders();

function jsonResp(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...activeCorsHeaders, "Content-Type": "application/json" },
  });
}

function normalizePhone(raw: unknown): string {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00237")) d = d.slice(5);
  else if (d.startsWith("237") && d.length > 9) d = d.slice(3);
  return d.slice(0, 9);
}

function isValidCameroonMobileMoney(phone9: string, method: string): boolean {
  if (!/^6\d{8}$/.test(phone9)) return false;
  if (phone9.startsWith("66")) return false; // Nexttel non supporté MoMo/OM
  if (method === "momo") {
    return /^(65[0-4]|67\d|68[0-5])\d{6}$/.test(phone9);
  }
  return /^(65[5-9]|68[6-9]|69\d)\d{6}$/.test(phone9);
}

function getClientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "unknown")
    .split(",")[0].trim().slice(0, 64);
}

function isPaidStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "complete" || s === "completed" || s === "successful" || s === "paid";
}

function isFailedStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "canceled" || s === "cancelled" || s === "failed" || s === "expired";
}

function randomHex(byteLen = 4): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function utf8ToBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToUtf8(b64u: string): string {
  const pad = b64u.length % 4 === 0 ? "" : "=".repeat(4 - (b64u.length % 4));
  const b64 = b64u.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function signPassToken(payload: Record<string, unknown>, secret: string): Promise<string> {
  const body = utf8ToBase64Url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("PG_PASS24H::" + secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const sigHex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, "0")).join("");
  return `PGPASS.${body}.${sigHex}`;
}

async function verifyPassToken(token: string, secret: string): Promise<Record<string, unknown> | null> {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || parts[0] !== "PGPASS") return null;
    const [, body, sigHex] = parts;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("PG_PASS24H::" + secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const expBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
    const expHex = Array.from(new Uint8Array(expBuf), (b) => b.toString(16).padStart(2, "0")).join("");
    if (!timingSafeEqual(expHex, sigHex)) return null;
    const payload = JSON.parse(base64UrlToUtf8(body));
    if (!payload || Number(payload.exp || 0) <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function fetchNotchPayStatus(reference: string, apiKey: string) {
  const response = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(reference)}`, {
    method: "GET",
    headers: {
      "Authorization": apiKey,
      "Accept": "application/json",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.message || data?.error || "Erreur lors de la vérification du statut");
  }
  const tx = data?.transaction || data?.data || {};
  const rawStatus = String(tx.status || "").toLowerCase();
  let mappedStatus = "PENDING";
  if (isPaidStatus(rawStatus)) mappedStatus = "SUCCESSFUL";
  else if (isFailedStatus(rawStatus)) mappedStatus = "FAILED";

  const phoneFromTx = normalizePhone(tx.customer?.phone || tx.phone || tx.metadata?.phone || "");
  const currency = String(tx.currency || "XAF").toUpperCase();

  return {
    mappedStatus,
    rawStatus,
    tx,
    phone: phoneFromTx,
    amount: Number(tx.amount || 0),
    currency,
    createdAt: tx.created_at || new Date().toISOString(),
  };
}

function getPassStartMs(row: any, fallbackMs = Date.now()): number {
  const candidates = [
    row?.metadata?.confirmed_at,
    row?.updated_at,
    row?.created_at,
  ];
  for (const c of candidates) {
    if (!c) continue;
    const ms = new Date(c).getTime();
    if (!isNaN(ms) && ms > 0) return ms;
  }
  return fallbackMs;
}

// Recherche indexée stricte par `(phone, session_id)` — zéro scan `limit(300)`, zéro fallback `requests`
async function findScopedClientPass(
  supabase: any,
  cleanedPhone: string,
  sessionId: string,
  notchPub: string
) {
  if (!supabase || cleanedPhone.length !== 9 || sessionId.length < 20) return null;
  // Fenêtre large 48h sur created_at pour inclure un paiement initié plus tôt mais confirmé < 24h
  const lookbackIso = new Date(Date.now() - 2 * SESSION_DURATION_MS).toISOString();

  // 1. Paiement Pass 24h déjà confirmé pour CETTE session + CE numéro (indexé sur metadata->>phone)
  const { data: paidRows } = await supabase
    .from("payments")
    .select("reference, status, amount, created_at, updated_at, metadata")
    .eq("metadata->>phone", cleanedPhone)
    .eq("metadata->>session_id", sessionId)
    .eq("metadata->>type", "client_pass_24h")
    .gte("created_at", lookbackIso)
    .gte("amount", PASS_24H_AMOUNT_XAF)
    .order("updated_at", { ascending: false })
    .limit(5);

  if (Array.isArray(paidRows) && paidRows.length > 0) {
    const paid = paidRows.find((p: any) => {
      if (!isPaidStatus(p.status)) return false;
      const startMs = getPassStartMs(p);
      return startMs + SESSION_DURATION_MS > Date.now();
    });
    if (paid) {
      const startMs = getPassStartMs(paid);
      const startIso = new Date(startMs).toISOString();
      return {
        active: true,
        reference: paid.reference,
        created_at: startIso,
        confirmed_at: startIso,
        expires_at: new Date(startMs + SESSION_DURATION_MS).toISOString(),
        phone: cleanedPhone,
        source: "payments_scoped",
      };
    }

    // 2. Récupération d'un paiement PENDING récent (< 2h) de CETTE session auprès de NotchPay
    if (notchPub) {
      const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
      const pending = paidRows.find((p: any) => {
        const st = String(p.status || "").toLowerCase();
        const ts = new Date(p.created_at || 0).getTime();
        return (st === "pending" || st === "processing") && ts >= twoHoursAgo;
      });
      if (pending && pending.reference) {
        try {
          const live = await fetchNotchPayStatus(pending.reference, notchPub);
          if (live.mappedStatus === "SUCCESSFUL" && live.amount >= PASS_24H_AMOUNT_XAF) {
            const confirmedIso = pending.metadata?.confirmed_at || new Date().toISOString();
            await supabase.from("payments").upsert({
              reference: pending.reference,
              status: "SUCCESSFUL",
              amount: live.amount,
              operator: pending.metadata?.method || "XAF",
              updated_at: confirmedIso,
              metadata: {
                ...(pending.metadata || {}),
                phone: cleanedPhone,
                session_id: sessionId,
                type: "client_pass_24h",
                confirmed_at: confirmedIso,
                raw_status: live.rawStatus,
              },
            }, { onConflict: "reference" });
            const startMs = new Date(confirmedIso).getTime();
            return {
              active: true,
              reference: pending.reference,
              created_at: confirmedIso,
              confirmed_at: confirmedIso,
              expires_at: new Date(startMs + SESSION_DURATION_MS).toISOString(),
              phone: cleanedPhone,
              source: "notchpay_live_recovered",
            };
          }
        } catch { /* ignore transient check error */ }
      }
    }
  }

  return null;
}

Deno.serve(async (req: Request) => {
  activeCorsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: activeCorsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResp({ success: false, error: "Méthode POST requise." }, 405);
  }

  try {
    const reqData = await req.json();
    const action = String(reqData?.action || "");
    const reference = String(reqData?.reference || "").trim();
    const phone = reqData?.phone;
    const sessionId = String(reqData?.session_id || "").trim();
    const passToken = String(reqData?.pass_token || "").trim();

    // NotchPay Payments API utilise la clé publique dans `Authorization`
    const notchPub = (Deno.env.get("NOTCHPAY_PUBLIC_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResp({ success: false, error: "Configuration serveur Supabase manquante." }, 500);
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Rate-limit persistant par IP (anti-abus / anti-scan de références — v33.0: mode 'fail' + champ `blocked`)
    const clientIp = getClientIp(req);
    const rlMax = action === "collect" ? 15 : 60;
    const { data: rl } = await supabase.rpc("server_check_rate_limit", {
      p_key: `notch_pass:${action}:${clientIp}`,
      p_max: rlMax,
      p_window_seconds: 300,
      p_mode: "fail",
    });
    if (rl && rl.blocked === true) {
      return jsonResp({ success: false, error: "Trop de tentatives. Veuillez patienter quelques minutes." }, 429);
    }

    if (action === "verify_session") {
      const cleanedPhone = normalizePhone(phone);
      const pendingRef = String(reqData?.pending_reference || reference || "").trim();

      // A. Jeton HMAC signé `pass_token` — v33.0 : lié strictement à `session_id` (et téléphone si fourni)
      if (passToken) {
        const verified = await verifyPassToken(passToken, supabaseServiceKey);
        if (verified && verified.ref) {
          const tokenSid = String(verified.sid || "").trim();
          const tokenPhone = normalizePhone(verified.phone || "");
          const sidMatches = !tokenSid || (sessionId.length >= 20 && timingSafeEqual(tokenSid, sessionId));
          const phoneMatches = !cleanedPhone || !tokenPhone || timingSafeEqual(tokenPhone, cleanedPhone);
          if (sidMatches && phoneMatches) {
            return jsonResp({
              success: true,
              active: true,
              reference: String(verified.ref),
              created_at: String(verified.iat_iso || new Date().toISOString()),
              expires_at: new Date(Number(verified.exp)).toISOString(),
              phone: tokenPhone || cleanedPhone,
              pass_token: passToken,
              source: "signed_token",
            }, 200);
          }
        }
      }

      // B. Transaction en attente connue par référence exacte (ex: retour USSD / checkout NotchPay)
      if (SAFE_REF_RE.test(pendingRef)) {
        const { data: existingRow } = await supabase
          .from("payments")
          .select("reference, status, amount, created_at, updated_at, metadata")
          .eq("reference", pendingRef)
          .maybeSingle();

        // v33.0 : exiger EXPLICITEMENT metadata.type === "client_pass_24h" (zéro fallback sur paiement sans type)
        const rowType = String(existingRow?.metadata?.type || "").toLowerCase();
        const rowSid = String(existingRow?.metadata?.session_id || "").trim();
        const rowSidOk = !rowSid || (sessionId.length >= 20 && timingSafeEqual(rowSid, sessionId));
        if (existingRow && rowType === "client_pass_24h" && rowSidOk && isPaidStatus(existingRow.status) && Number(existingRow.amount || 0) >= PASS_24H_AMOUNT_XAF) {
          const startMs = getPassStartMs(existingRow);
          const startIso = new Date(startMs).toISOString();
          const expMs = startMs + SESSION_DURATION_MS;
          if (expMs > Date.now()) {
            const resolvedPhone = cleanedPhone || normalizePhone(existingRow.metadata?.phone);
            const signed = await signPassToken({
              ref: existingRow.reference,
              phone: resolvedPhone,
              sid: sessionId || rowSid || "",
              iat_iso: startIso,
              exp: expMs
            }, supabaseServiceKey);
            return jsonResp({
              success: true,
              active: true,
              reference: existingRow.reference,
              created_at: startIso,
              confirmed_at: startIso,
              expires_at: new Date(expMs).toISOString(),
              phone: resolvedPhone,
              pass_token: signed,
              source: "pending_db",
            }, 200);
          }
        }

        if (notchPub && existingRow && rowType === "client_pass_24h" && rowSidOk) {
          try {
            const live = await fetchNotchPayStatus(pendingRef, notchPub);
            const liveType = String(live.tx?.metadata?.type || existingRow?.metadata?.type || "").toLowerCase();
            const isPassTx = liveType === "client_pass_24h";
            if (live.mappedStatus === "SUCCESSFUL" && isPassTx && live.amount >= PASS_24H_AMOUNT_XAF && live.currency === "XAF") {
              const resolvedPhone = cleanedPhone || live.phone;
              const confirmedIso = existingRow?.metadata?.confirmed_at || new Date().toISOString();
              const startMs = new Date(confirmedIso).getTime();
              const expMs = startMs + SESSION_DURATION_MS;
              if (expMs > Date.now()) {
                await supabase.from("payments").upsert({
                  reference: pendingRef,
                  status: "SUCCESSFUL",
                  amount: live.amount,
                  operator: existingRow?.metadata?.method || "XAF",
                  updated_at: confirmedIso,
                  metadata: {
                    ...(existingRow?.metadata || {}),
                    phone: resolvedPhone,
                    session_id: sessionId || existingRow?.metadata?.session_id || undefined,
                    type: "client_pass_24h",
                    confirmed_at: confirmedIso,
                    raw_status: live.rawStatus,
                    notch_reference: pendingRef,
                  },
                }, { onConflict: "reference" });

                const signed = await signPassToken({
                  ref: pendingRef,
                  phone: resolvedPhone,
                  sid: sessionId || "",
                  iat_iso: confirmedIso,
                  exp: expMs
                }, supabaseServiceKey);
                return jsonResp({
                  success: true,
                  active: true,
                  reference: pendingRef,
                  created_at: confirmedIso,
                  confirmed_at: confirmedIso,
                  expires_at: new Date(expMs).toISOString(),
                  phone: resolvedPhone,
                  pass_token: signed,
                  source: "pending_live",
                }, 200);
              }
            }
          } catch { /* continue */ }
        }
      }

      // C. Restauration scopée par `(phone, session_id)` uniquement (empêche d'usurper le pass d'un tiers)
      if (cleanedPhone.length === 9 && sessionId.length >= 20) {
        const found = await findScopedClientPass(supabase, cleanedPhone, sessionId, notchPub);
        if (found) {
          const signed = await signPassToken({
            ref: found.reference,
            phone: cleanedPhone,
            sid: sessionId,
            iat_iso: found.created_at,
            exp: new Date(found.expires_at).getTime()
          }, supabaseServiceKey);
          return jsonResp({ success: true, ...found, pass_token: signed }, 200);
        }
      }

      return jsonResp({ success: true, active: false }, 200);
    }

    if (!notchPub) {
      return jsonResp({ success: false, error: "Les clés API NotchPay ne sont pas configurées." }, 503);
    }

    if (action === "collect") {
      const method = reqData.method === "momo" ? "momo" : "om";
      const cleanedPhone = normalizePhone(phone);
      if (!isValidCameroonMobileMoney(cleanedPhone, method)) {
        return jsonResp({
          success: false,
          error: method === "momo"
            ? "Numéro MTN Mobile Money invalide (préfixes 650–654, 67x, 680–685 attendus)."
            : "Numéro Orange Money invalide (préfixes 655–659, 686–689, 69x attendus)."
        }, 400);
      }

      // 1. Si CETTE session possède déjà un Pass 24h actif, ne pas redébiter
      if (sessionId.length >= 20) {
        const already = await findScopedClientPass(supabase, cleanedPhone, sessionId, notchPub);
        if (already) {
          const signed = await signPassToken({
            ref: already.reference,
            phone: cleanedPhone,
            sid: sessionId,
            iat_iso: already.created_at,
            exp: new Date(already.expires_at).getTime()
          }, supabaseServiceKey);
          return jsonResp({
            success: true,
            already_active: true,
            reference: already.reference,
            created_at: already.created_at,
            expires_at: already.expires_at,
            phone: cleanedPhone,
            pass_token: signed,
            message: "Votre Pass 24h est déjà actif ! Recherche gratuite sans nouveau paiement.",
          }, 200);
        }

        // 2. Anti-double-débit simultané : réutiliser un PENDING créé il y a < 90s pour ce numéro + session
        const recentIso = new Date(Date.now() - 90_000).toISOString();
        const { data: pendingRecent } = await supabase
          .from("payments")
          .select("reference, metadata")
          .eq("metadata->>phone", cleanedPhone)
          .eq("metadata->>session_id", sessionId)
          .eq("metadata->>type", "client_pass_24h")
          .eq("status", "PENDING")
          .gte("created_at", recentIso)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (pendingRecent && pendingRecent.reference) {
          return jsonResp({
            success: true,
            reference: pendingRecent.reference,
            merchant_reference: pendingRecent.metadata?.merchant_reference || pendingRecent.reference,
            direct_charge: true,
            reused_pending: true,
            message: "Un message USSD est déjà en attente de validation sur votre téléphone. Entrez votre code PIN sans relancer de débit.",
          }, 200);
        }
      }

      // Montant strictement verrouillé à 100 FCFA côté serveur (client `amount` ignoré)
      const merchantRef = `phg_${Date.now()}_${randomHex(4)}`;
      const payload = {
        amount: PASS_24H_AMOUNT_XAF,
        currency: "XAF",
        reference: merchantRef,
        description: "Recherche Pharma-Garde - Pass 24h",
        email: `client_${cleanedPhone}@pharmagarde.cm`,
        phone: "+237" + cleanedPhone,
        metadata: {
          phone: cleanedPhone,
          session_id: sessionId.length >= 20 ? sessionId : undefined,
          merchant_reference: merchantRef,
          method,
          type: "client_pass_24h",
        },
      };

      const initResponse = await fetch("https://api.notchpay.co/payments", {
        method: "POST",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const initData = await initResponse.json().catch(() => ({}));
      if (!initResponse.ok) {
        console.error("[notchpay-payment] Init failed with status:", initResponse.status);
        return jsonResp({
          success: false,
          error: initData?.message || initData?.error || "Erreur lors de l'initialisation du paiement."
        }, 502);
      }

      const txReference = String(initData?.transaction?.reference || merchantRef).trim();

      const { error: pendingDbErr } = await supabase.from("payments").upsert({
        reference: txReference,
        status: "PENDING",
        amount: PASS_24H_AMOUNT_XAF,
        operator: method,
        updated_at: new Date().toISOString(),
        metadata: {
          phone: cleanedPhone,
          session_id: sessionId.length >= 20 ? sessionId : undefined,
          merchant_reference: merchantRef,
          notch_reference: txReference,
          method,
          type: "client_pass_24h",
        },
      }, { onConflict: "reference" });

      if (pendingDbErr) {
        console.error("[notchpay-payment] Pending DB upsert failed:", pendingDbErr.message);
        return jsonResp({ success: false, error: "Impossible d'enregistrer la transaction en base avant le débit." }, 500);
      }

      const channel = method === "momo" ? "cm.mtn" : "cm.orange";
      const completeResponse = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txReference)}`, {
        method: "PUT",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          channel,
          data: { phone: "+237" + cleanedPhone },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const completeData = await completeResponse.json().catch(() => ({}));

      if (!completeResponse.ok) {
        console.error("[notchpay-payment] Direct charge unavailable, status:", completeResponse.status);
        return jsonResp({
          success: true,
          reference: txReference,
          merchant_reference: merchantRef,
          authorization_url: initData.authorization_url || null,
          direct_charge: false,
          error_detail: completeData?.message || "Canal Mobile Money non disponible",
        }, 200);
      }

      return jsonResp({
        success: true,
        reference: txReference,
        merchant_reference: merchantRef,
        direct_charge: true,
        message: "Un message USSD de 100 FCFA a été envoyé sur votre téléphone. Veuillez entrer votre code PIN pour confirmer.",
      }, 200);

    } else if (action === "status") {
      if (!SAFE_REF_RE.test(reference)) {
        return jsonResp({ success: false, error: "Référence invalide." }, 400);
      }
      const cleanedPhone = normalizePhone(phone);
      const dbOnly = reqData?.db_only === true;

      const { data: existingRow } = await supabase
        .from("payments")
        .select("reference, status, amount, created_at, updated_at, metadata")
        .eq("reference", reference)
        .maybeSingle();

      if (existingRow && isPaidStatus(existingRow.status)) {
        const rowType = String(existingRow.metadata?.type || "").toLowerCase();
        const rowSid = String(existingRow.metadata?.session_id || "").trim();
        if (rowType !== "client_pass_24h" || Number(existingRow.amount || 0) < PASS_24H_AMOUNT_XAF) {
          return jsonResp({ success: false, error: "Transaction non valide pour un Pass 24h." }, 403);
        }
        if (rowSid && sessionId.length >= 20 && !timingSafeEqual(rowSid, sessionId)) {
          return jsonResp({ success: false, error: "Cette transaction est liée à une autre session." }, 403);
        }
        const startMs = getPassStartMs(existingRow);
        const startIso = new Date(startMs).toISOString();
        const resolvedPhone = cleanedPhone || normalizePhone(existingRow.metadata?.phone);
        const signed = await signPassToken({
          ref: existingRow.reference,
          phone: resolvedPhone,
          sid: sessionId || existingRow.metadata?.session_id || "",
          iat_iso: startIso,
          exp: startMs + SESSION_DURATION_MS
        }, supabaseServiceKey);
        return jsonResp({
          success: true,
          status: "SUCCESSFUL",
          raw_status: existingRow.status,
          reference: existingRow.reference,
          created_at: startIso,
          confirmed_at: startIso,
          phone: resolvedPhone,
          pass_token: signed,
          source: "db_webhook",
        }, 200);
      }

      if (existingRow && isFailedStatus(existingRow.status)) {
        return jsonResp({
          success: true,
          status: "FAILED",
          raw_status: existingRow.status,
          reference: existingRow.reference,
          source: "db_webhook",
        }, 200);
      }

      // v21.0 : les vérifications intermédiaires lisent la DB (alimentée par le webhook NotchPay) sans surcharger l'API externe
      if (dbOnly) {
        return jsonResp({
          success: true,
          status: "PENDING",
          raw_status: existingRow?.status || "pending",
          reference,
          db_only: true,
        }, 200);
      }

      const live = await fetchNotchPayStatus(reference, notchPub);
      const resolvedPhone = cleanedPhone || live.phone || normalizePhone(existingRow?.metadata?.phone);
      const txType = String(live.tx?.metadata?.type || existingRow?.metadata?.type || "").toLowerCase();

      if (live.mappedStatus === "SUCCESSFUL" && (txType !== "client_pass_24h" || live.amount < PASS_24H_AMOUNT_XAF || live.currency !== "XAF")) {
        return jsonResp({ success: false, error: "Montant, devise (XAF) ou type de transaction invalide pour un Pass 24h." }, 403);
      }

      const nowIso = new Date().toISOString();
      const confirmedIso = existingRow?.metadata?.confirmed_at || nowIso;

      if ((live.mappedStatus === "SUCCESSFUL" || live.mappedStatus === "FAILED") && !(existingRow && isPaidStatus(existingRow.status))) {
        await supabase.from("payments").upsert({
          reference,
          status: live.mappedStatus,
          amount: live.amount || existingRow?.amount || PASS_24H_AMOUNT_XAF,
          operator: existingRow?.metadata?.method || "XAF",
          updated_at: nowIso,
          metadata: {
            ...(existingRow?.metadata || {}),
            phone: resolvedPhone || undefined,
            session_id: sessionId.length >= 20 ? sessionId : (existingRow?.metadata?.session_id || undefined),
            notch_reference: reference,
            type: txType || "client_pass_24h",
            confirmed_at: live.mappedStatus === "SUCCESSFUL" ? confirmedIso : existingRow?.metadata?.confirmed_at,
            raw_status: live.rawStatus,
          },
        }, { onConflict: "reference" });
      }

      let signed: string | undefined;
      if (live.mappedStatus === "SUCCESSFUL") {
        const startMs = new Date(confirmedIso).getTime();
        signed = await signPassToken({
          ref: reference,
          phone: resolvedPhone,
          sid: sessionId || existingRow?.metadata?.session_id || "",
          iat_iso: confirmedIso,
          exp: startMs + SESSION_DURATION_MS
        }, supabaseServiceKey);
      }

      return jsonResp({
        success: true,
        status: live.mappedStatus,
        raw_status: live.rawStatus,
        reference,
        created_at: live.mappedStatus === "SUCCESSFUL" ? confirmedIso : (existingRow?.created_at || live.createdAt),
        confirmed_at: live.mappedStatus === "SUCCESSFUL" ? confirmedIso : undefined,
        phone: resolvedPhone,
        pass_token: signed,
        source: "notchpay_live",
      }, 200);
    }

    return jsonResp({ success: false, error: "Action non reconnue." }, 400);
  } catch (error: unknown) {
    console.error("[notchpay-payment] Unhandled error:", error instanceof Error ? error.message : String(error));
    return jsonResp({ success: false, error: "Erreur interne du service de paiement." }, 500);
  }
});
