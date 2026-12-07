// ============================================================================
// Pharma-Garde v26.0 — Edge Function : Paiement Abonnements Pro (5 Rôles)
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v26.0 (Lot 1 — C3) :
//   • JWT Supabase vérifié (`auth.getUser`) OBLIGATOIRE sur `collect`
//     (caller `user.id === subscriber_id` ou `platform_admin` uniquement)
//   • Rate-limiting persistant Postgres (`server_check_rate_limit`) sur `collect` & `status`
//   • Validation stricte préfixes Mobile Money Cameroun MTN/Orange (normalisation
//     `00237`, rejet Camtel `2xx`/`62x` & Nexttel `66x`)
//   • Vérification stricte devise `XAF` + montant >= tarif plan avant activation
//   • Zéro push USSD orphelin : échec `payments.upsert` interrompt avant `PUT`
//   • Timeouts réseau `AbortSignal.timeout(15000)` & CORS restreint (`Vary: Origin`)
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SAFE_REF_RE = /^[A-Za-z0-9._-]{6,90}$/;
const CM_MTN_RE = /^(65[0-4]|67\d|68[0-5])\d{6}$/;
const CM_OM_RE = /^(65[5-9]|69\d|68[6-9])\d{6}$/;
const FETCH_TIMEOUT_MS = 15_000;

const DEFAULT_ALLOWED_ORIGINS = [
  "https://pharma-garde.vercel.app",
  "https://pharmagarde.cm",
  "https://www.pharmagarde.cm",
  "https://pharma-garde.cm",
  "https://www.pharma-garde.cm",
];

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = (req.headers.get("origin") || "").trim();
  const extraOrigins = (Deno.env.get("ALLOWED_ORIGINS") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowed = new Set([...DEFAULT_ALLOWED_ORIGINS, ...extraOrigins]);
  const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  const isVercelPreview = /^https:\/\/pharma-garde-[a-z0-9-]+\.vercel\.app$/i.test(origin);

  const allowOrigin = (origin && (allowed.has(origin) || isLocalDev || isVercelPreview))
    ? origin
    : DEFAULT_ALLOWED_ORIGINS[0];

  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function jsonResp(req: Request, payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...getCorsHeaders(req), "Content-Type": "application/json" },
  });
}

function randomHex(byteLen = 4): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function isPaidStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "complete" || s === "completed" || s === "successful" || s === "paid";
}

function isFailedStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "canceled" || s === "cancelled" || s === "failed" || s === "expired";
}

function normalizeCameroonPhone(raw: unknown): string {
  return String(raw || "").replace(/\D/g, "").replace(/^(00)?237/, "");
}

function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || req.headers.get("cf-connecting-ip") || "unknown";
  return fwd.split(",")[0].trim().slice(0, 64) || "unknown";
}

// Grille tarifaire officielle Pharma-Garde Pro (XAF / FCFA)
const SUBSCRIPTION_PLANS: Record<string, Record<string, { amount: number; days: number; label: string }>> = {
  delegate: {
    monthly:   { amount: 5000,   days: 30,  label: "Pass Délégué Pro — Mensuel (30 jours)" },
    quarterly: { amount: 12500,  days: 90,  label: "Pass Délégué Pro — Trimestriel (90 jours, -17%)" },
    annual:    { amount: 45000,  days: 365, label: "Pass Délégué Pro — Annuel (365 jours, -25%)" },
  },
  wholesaler: {
    monthly:   { amount: 15000,  days: 30,  label: "Licence Grossiste-Répartiteur — Mensuel (30 jours)" },
    quarterly: { amount: 40000,  days: 90,  label: "Licence Grossiste-Répartiteur — Trimestriel (90 jours, -11%)" },
    annual:    { amount: 140000, days: 365, label: "Licence Grossiste-Répartiteur — Annuel (365 jours, -22%)" },
  },
  pharmacy: {
    monthly:   { amount: 10000,  days: 30,  label: "Pack Officine Connectée — Mensuel (30 jours)" },
    quarterly: { amount: 25000,  days: 90,  label: "Pack Officine Connectée — Trimestriel (90 jours, -17%)" },
    annual:    { amount: 90000,  days: 365, label: "Pack Officine Connectée — Annuel (365 jours, -25%)" },
  },
  doctor: {
    monthly:   { amount: 5000,   days: 30,  label: "Abonnement Médecin ONMC — Mensuel (30 jours)" },
    annual:    { amount: 50000,  days: 365, label: "Abonnement Médecin ONMC — Annuel (365 jours, 2 mois offerts)" },
  },
  facility: {
    monthly:   { amount: 15000,  days: 30,  label: "Licence Laboratoire / Hôpital / Clinique — Mensuel (30 jours)" },
    annual:    { amount: 150000, days: 365, label: "Licence Laboratoire / Hôpital / Clinique — Annuel (365 jours)" },
  }
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: getCorsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResp(req, { success: false, error: "Méthode POST requise." }, 405);
  }

  try {
    const reqData = await req.json();
    const action = String(reqData?.action || "collect");

    const notchPub = (Deno.env.get("NOTCHPAY_PUBLIC_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResp(req, { success: false, error: "Configuration serveur Supabase manquante." }, 500);
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const clientIp = getClientIp(req);

    // 1. Consultation de la grille tarifaire
    if (action === "plans") {
      return jsonResp(req, { success: true, plans: SUBSCRIPTION_PLANS }, 200);
    }

    // 2. Initialisation + Push USSD d'un abonnement professionnel (JWT obligatoire)
    if (action === "collect") {
      if (!notchPub) {
        return jsonResp(req, { success: false, error: "Clés API NotchPay non configurées sur le serveur." }, 503);
      }

      // C3 : Authentification JWT Supabase obligatoire
      const authHeader = req.headers.get("authorization") || "";
      const jwt = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
      if (!jwt) {
        return jsonResp(req, { success: false, code: "UNAUTHENTICATED", error: "Session authentifiée requise pour souscrire à un abonnement." }, 401);
      }
      const { data: userData, error: userErr } = await supabase.auth.getUser(jwt);
      if (userErr || !userData?.user?.id) {
        return jsonResp(req, { success: false, code: "INVALID_TOKEN", error: "Session expirée ou invalide. Reconnectez-vous." }, 401);
      }
      const callerUid = userData.user.id;

      const role = String(reqData.subscriber_role || "").trim();
      const planId = String(reqData.plan_id || "").trim();
      const requestedSubscriberId = String(reqData.subscriber_id || callerUid).trim();
      const subscriberName = String(reqData.subscriber_name || "Professionnel Pharma-Garde").trim().slice(0, 140);
      const subscriberEmail = String(userData.user.email || reqData.subscriber_email || "pro@pharmagarde.cm").trim().slice(0, 140);
      const phone = normalizeCameroonPhone(reqData.phone);

      if (!Object.prototype.hasOwnProperty.call(SUBSCRIPTION_PLANS, role)) {
        return jsonResp(req, { success: false, error: "Rôle d'abonnement invalide." }, 400);
      }
      const rolePlans = SUBSCRIPTION_PLANS[role];
      if (!Object.prototype.hasOwnProperty.call(rolePlans, planId)) {
        return jsonResp(req, { success: false, error: "Formule d'abonnement invalide pour ce rôle." }, 400);
      }

      // Vérifier que l'appelant paie pour son propre compte (ou est platform_admin)
      let subscriberId = callerUid;
      if (requestedSubscriberId && requestedSubscriberId !== callerUid) {
        const { data: adminRow } = await supabase
          .from("platform_admins")
          .select("user_id")
          .eq("user_id", callerUid)
          .eq("is_active", true)
          .maybeSingle();
        if (!adminRow) {
          return jsonResp(req, { success: false, code: "FORBIDDEN", error: "Vous ne pouvez souscrire un abonnement que pour votre propre compte." }, 403);
        }
        subscriberId = requestedSubscriberId.slice(0, 80);
      }

      const isMtn = CM_MTN_RE.test(phone);
      const isOm = CM_OM_RE.test(phone);
      if (!isMtn && !isOm) {
        return jsonResp(req, {
          success: false,
          error: "Numéro Mobile Money invalide. Utilisez un numéro MTN MoMo (650-654, 67x, 680-683) ou Orange Money (655-659, 69x, 686-689). Les fixes Camtel (2xx/62x) et Nexttel (66x) ne sont pas pris en charge."
        }, 400);
      }
      const method = isOm ? "om" : "momo";

      // Rate-limit persistant anti-bombing USSD (max 6 / 5 min par utilisateur + numéro)
      const rlCol = await supabase.rpc("server_check_rate_limit", {
        p_key: `sub_collect:${callerUid}:${phone}`,
        p_max: 6,
        p_window_seconds: 300,
        p_mode: "fail"
      });
      if (rlCol.data?.blocked) {
        return jsonResp(req, {
          success: false,
          error: `Trop de tentatives de paiement. Réessayez dans ${rlCol.data.wait_seconds || 60} secondes.`
        }, 429);
      }

      const planConfig = rolePlans[planId];
      const amount = planConfig.amount;

      // Anti-double-débit simultané : réutilise un `pending` (< 90s)
      const recentIso = new Date(Date.now() - 90_000).toISOString();
      const { data: pendingSub } = await supabase
        .from("subscriptions")
        .select("payment_reference, notch_reference, amount_fcfa, expires_at")
        .eq("subscriber_id", subscriberId)
        .eq("subscriber_role", role)
        .eq("plan_id", planId)
        .eq("status", "pending")
        .gte("created_at", recentIso)
        .not("notch_reference", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (pendingSub && pendingSub.notch_reference) {
        return jsonResp(req, {
          success: true,
          reference: pendingSub.notch_reference,
          internal_reference: pendingSub.payment_reference,
          direct_charge: true,
          reused_pending: true,
          amount: pendingSub.amount_fcfa,
          plan_label: planConfig.label,
          expires_at: pendingSub.expires_at,
          message: "Paiement déjà en cours de validation PIN sur votre téléphone. Patientez ou vérifiez le statut sans relancer de débit."
        }, 200);
      }

      const reference = `sub_${role.slice(0, 3)}_${planId.slice(0, 1)}_${Date.now()}_${randomHex(4)}`;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + planConfig.days * 24 * 60 * 60 * 1000);

      const initPayload = {
        amount,
        currency: "XAF",
        reference,
        description: planConfig.label,
        email: subscriberEmail,
        phone: "+237" + phone,
        metadata: {
          type: "subscription",
          internal_reference: reference,
          merchant_reference: reference,
          subscriber_id: subscriberId,
          role,
          plan_id: planId,
          phone
        }
      };

      const initResponse = await fetch("https://api.notchpay.co/payments", {
        method: "POST",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        body: JSON.stringify(initPayload)
      });

      const initData = await initResponse.json().catch(() => ({}));
      if (!initResponse.ok) {
        return jsonResp(req, {
          success: false,
          error: initData?.message || initData?.error || "Erreur lors de l'initialisation de l'abonnement."
        }, 502);
      }

      const txReference = String(initData?.transaction?.reference || reference).trim();

      const { error: subErr } = await supabase.from("subscriptions").upsert({
        subscriber_id: subscriberId,
        subscriber_role: role,
        subscriber_name: subscriberName,
        subscriber_email: subscriberEmail,
        subscriber_phone: phone,
        plan_id: planId,
        plan_label: planConfig.label,
        amount_fcfa: amount,
        currency: "XAF",
        status: "pending",
        payment_reference: reference,
        notch_reference: txReference,
        payment_method: method,
        starts_at: now.toISOString(),
        expires_at: expiresAt.toISOString(),
        metadata: {
          type: "subscription",
          destination_account: "pharmagarde_notchpay_merchant",
          role,
          plan_id: planId,
          days: planConfig.days,
          subscriber_id: subscriberId,
          notch_reference: txReference
        }
      }, { onConflict: "payment_reference" });

      if (subErr) {
        console.error("[subscription-payment] Subscription upsert error:", subErr.message);
        return jsonResp(req, { success: false, error: "Impossible d'enregistrer la souscription en base." }, 500);
      }

      const { error: payErr } = await supabase.from("payments").upsert({
        reference: txReference,
        status: "PENDING",
        amount,
        operator: method,
        updated_at: now.toISOString(),
        metadata: {
          type: "subscription",
          internal_reference: reference,
          merchant_reference: reference,
          notch_reference: txReference,
          subscriber_id: subscriberId,
          role,
          plan_id: planId,
          phone
        }
      }, { onConflict: "reference" });

      if (payErr) {
        console.error("[subscription-payment] Payments upsert error (aborting USSD push):", payErr.message);
        return jsonResp(req, { success: false, error: "Impossible d'enregistrer la transaction. Aucun débit lancé." }, 500);
      }

      const channel = method === "momo" ? "cm.mtn" : "cm.orange";
      const completeResponse = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txReference)}`, {
        method: "PUT",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        body: JSON.stringify({
          channel,
          data: { phone: "+237" + phone }
        })
      });

      const completeData = await completeResponse.json().catch(() => ({}));

      if (!completeResponse.ok) {
        return jsonResp(req, {
          success: true,
          reference: txReference,
          internal_reference: reference,
          authorization_url: initData.authorization_url || null,
          direct_charge: false,
          amount,
          plan_label: planConfig.label,
          error_detail: completeData?.message || "Canal Mobile Money direct indisponible"
        }, 200);
      }

      return jsonResp(req, {
        success: true,
        reference: txReference,
        internal_reference: reference,
        direct_charge: true,
        amount,
        plan_label: planConfig.label,
        expires_at: expiresAt.toISOString(),
        message: "Push USSD envoyé sur votre téléphone. Entrez votre code PIN pour activer votre abonnement."
      }, 200);
    }

    // 3. Vérification du statut & activation strictement liée au paiement NotchPay réel (montant + devise XAF)
    if (action === "status") {
      if (!notchPub) {
        return jsonResp(req, { success: false, error: "Clé API NotchPay manquante." }, 503);
      }
      const reference = String(reqData.reference || "").trim();
      if (!SAFE_REF_RE.test(reference)) {
        return jsonResp(req, { success: false, error: "Référence de transaction invalide." }, 400);
      }

      const rlSt = await supabase.rpc("server_check_rate_limit", {
        p_key: `sub_status:${clientIp}`,
        p_max: 40,
        p_window_seconds: 300,
        p_mode: "fail"
      });
      if (rlSt.data?.blocked) {
        return jsonResp(req, { success: false, error: "Trop de vérifications de statut. Patientez un instant." }, 429);
      }

      const safeFields = "id, plan_id, plan_label, amount_fcfa, status, expires_at, payment_reference, notch_reference";
      let subRow: any = null;

      const { data: byNotch } = await supabase
        .from("subscriptions")
        .select(safeFields)
        .eq("notch_reference", reference)
        .maybeSingle();
      subRow = byNotch || null;

      if (!subRow && reference.startsWith("sub_")) {
        const { data: byPayRef } = await supabase
          .from("subscriptions")
          .select(safeFields)
          .eq("payment_reference", reference)
          .maybeSingle();
        subRow = byPayRef || null;
      }

      if (subRow && subRow.status === "active") {
        return jsonResp(req, {
          success: true,
          status: "SUCCESSFUL",
          subscription: {
            id: subRow.id,
            plan_id: subRow.plan_id,
            plan_label: subRow.plan_label,
            status: subRow.status,
            expires_at: subRow.expires_at
          }
        }, 200);
      }

      const notchQueryRef = (subRow && subRow.notch_reference) ? String(subRow.notch_reference) : reference;
      const response = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(notchQueryRef)}`, {
        method: "GET",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json"
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return jsonResp(req, {
          success: false,
          error: data?.message || "Erreur lors de la vérification du statut NotchPay."
        }, 502);
      }

      const tx = data?.transaction || data?.data || {};
      const txCurrency = String(tx?.currency || "XAF").toUpperCase();
      if (txCurrency !== "XAF") {
        return jsonResp(req, {
          success: false,
          error: `Devise invalide (${txCurrency}). Seul le FCFA (XAF) est accepté.`
        }, 403);
      }

      const rawStatus = String(tx?.status || "").toLowerCase();
      let mappedStatus = "PENDING";
      if (isPaidStatus(rawStatus)) mappedStatus = "SUCCESSFUL";
      else if (isFailedStatus(rawStatus)) mappedStatus = "FAILED";

      if (mappedStatus === "SUCCESSFUL") {
        if (!subRow) {
          const notchMerchantRef = String(tx?.merchant_reference || tx?.metadata?.internal_reference || tx?.metadata?.merchant_reference || "").trim();
          if (SAFE_REF_RE.test(notchMerchantRef) && notchMerchantRef.startsWith("sub_")) {
            const { data: found } = await supabase
              .from("subscriptions")
              .select(safeFields)
              .eq("payment_reference", notchMerchantRef)
              .maybeSingle();
            subRow = found || null;
          }
        }

        if (!subRow) {
          return jsonResp(req, {
            success: false,
            error: "Aucun abonnement correspondant à cette transaction NotchPay."
          }, 404);
        }

        const paidAmount = Number(tx?.amount || 0);
        const requiredAmount = Number(subRow.amount_fcfa || 0);
        if (requiredAmount <= 0 || paidAmount < requiredAmount) {
          return jsonResp(req, {
            success: false,
            error: "Montant payé insuffisant pour activer cet abonnement."
          }, 403);
        }

        if (!subRow.notch_reference) {
          const { error: bindErr } = await supabase
            .from("subscriptions")
            .update({ notch_reference: notchQueryRef, updated_at: new Date().toISOString() })
            .eq("id", subRow.id);
          if (bindErr) {
            return jsonResp(req, {
              success: false,
              error: "Cette référence NotchPay a déjà été utilisée pour un autre abonnement."
            }, 409);
          }
        } else if (subRow.notch_reference !== notchQueryRef) {
          return jsonResp(req, {
            success: false,
            error: "Incohérence de référence de paiement sur cet abonnement."
          }, 403);
        }

        const { data: rpcResult, error: rpcError } = await supabase.rpc("activate_subscription_by_reference", {
          p_reference: subRow.payment_reference
        });
        if (rpcError || !rpcResult?.success) {
          console.error("[subscription-payment] Activation RPC error:", rpcError?.message || rpcResult?.error);
          return jsonResp(req, { success: false, error: "Erreur lors de l'activation de l'abonnement." }, 500);
        }

        await supabase.from("payments").upsert({
          reference: notchQueryRef,
          status: "SUCCESSFUL",
          amount: paidAmount,
          operator: tx?.channel || "XAF",
          updated_at: new Date().toISOString(),
          metadata: {
            type: "subscription",
            internal_reference: subRow.payment_reference,
            merchant_reference: subRow.payment_reference,
            notch_reference: notchQueryRef,
            currency: txCurrency,
            raw_status: rawStatus
          }
        }, { onConflict: "reference" });

        return jsonResp(req, {
          success: true,
          status: "SUCCESSFUL",
          raw_status: rawStatus,
          subscription: {
            id: subRow.id,
            plan_id: subRow.plan_id,
            plan_label: subRow.plan_label,
            status: "active",
            expires_at: rpcResult.expires_at || subRow.expires_at
          }
        }, 200);
      }

      if (mappedStatus === "FAILED" && subRow && subRow.status === "pending") {
        await supabase
          .from("subscriptions")
          .update({ status: "failed", updated_at: new Date().toISOString() })
          .eq("id", subRow.id)
          .eq("status", "pending");
      }

      return jsonResp(req, {
        success: true,
        status: mappedStatus,
        raw_status: rawStatus
      }, 200);
    }

    return jsonResp(req, { success: false, error: "Action non reconnue." }, 400);
  } catch (error: unknown) {
    console.error("[subscription-payment] Unhandled error:", error instanceof Error ? error.message : String(error));
    return jsonResp(req, { success: false, error: "Erreur interne du service d'abonnement." }, 500);
  }
});
