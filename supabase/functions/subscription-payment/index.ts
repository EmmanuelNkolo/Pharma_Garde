// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Paiement Abonnements Pro (5 Rôles)
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • `status` IGNORE `internal_reference` fourni par l'appelant : liaison stricte
//     1-à-1 via `subscriptions.notch_reference` (index UNIQUE) et/ou `merchant_reference`
//     retourné par NotchPay.
//   • Vérification stricte du montant payé (`tx.amount >= subRow.amount_fcfa`) avant
//     activation : un paiement de 100 F ne peut JAMAIS activer un abonnement Pro.
//   • Fin de l'injection PostgREST `.or(...)` : validation stricte des références + `.eq()`.
//   • Aucune PII (email/téléphone/nom) renvoyée sur un check de statut anonyme.
//   • Anti-double-débit simultané (`pending` < 90s réutilisé).
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SAFE_REF_RE = /^[A-Za-z0-9._-]{6,90}$/;

function jsonResp(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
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
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResp({ success: false, error: "Méthode POST requise." }, 405);
  }

  try {
    const reqData = await req.json();
    const action = String(reqData?.action || "collect");

    // NotchPay Payments API utilise la clé publique dans `Authorization`
    const notchPub = (Deno.env.get("NOTCHPAY_PUBLIC_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return jsonResp({ success: false, error: "Configuration serveur Supabase manquante." }, 500);
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // 1. Consultation de la grille tarifaire
    if (action === "plans") {
      return jsonResp({ success: true, plans: SUBSCRIPTION_PLANS }, 200);
    }

    // 2. Initialisation + Push USSD d'un abonnement professionnel
    if (action === "collect") {
      if (!notchPub) {
        return jsonResp({ success: false, error: "Clés API NotchPay non configurées sur le serveur." }, 503);
      }

      const role = String(reqData.subscriber_role || "").trim();
      const planId = String(reqData.plan_id || "").trim();
      const subscriberId = String(reqData.subscriber_id || "").trim();
      const subscriberName = String(reqData.subscriber_name || "Professionnel Pharma-Garde").trim().slice(0, 140);
      const subscriberEmail = String(reqData.subscriber_email || "pro@pharmagarde.cm").trim().slice(0, 140);
      const phone = String(reqData.phone || "").replace(/\D/g, "").replace(/^237/, "");
      const method = reqData.method === "momo" ? "momo" : "om";

      if (!Object.prototype.hasOwnProperty.call(SUBSCRIPTION_PLANS, role)) {
        return jsonResp({ success: false, error: "Rôle d'abonnement invalide." }, 400);
      }
      const rolePlans = SUBSCRIPTION_PLANS[role];
      if (!Object.prototype.hasOwnProperty.call(rolePlans, planId)) {
        return jsonResp({ success: false, error: "Formule d'abonnement invalide pour ce rôle." }, 400);
      }
      if (!subscriberId || subscriberId.length > 80) {
        return jsonResp({ success: false, error: "Identifiant professionnel (subscriber_id) invalide." }, 400);
      }
      if (!/^[26]\d{8}$/.test(phone)) {
        return jsonResp({ success: false, error: "Numéro Mobile Money camerounais invalide (9 chiffres requis)." }, 400);
      }

      const planConfig = rolePlans[planId];
      const amount = planConfig.amount;

      // Anti-double-débit simultané : si un abonnement `pending` (< 90s) existe déjà pour ce compte + plan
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
        return jsonResp({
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
        body: JSON.stringify(initPayload)
      });

      const initData = await initResponse.json().catch(() => ({}));
      if (!initResponse.ok) {
        return jsonResp({
          success: false,
          error: initData?.message || initData?.error || "Erreur lors de l'initialisation de l'abonnement."
        }, 502);
      }

      const txReference = String(initData?.transaction?.reference || reference).trim();

      // Enregistrer l'abonnement `pending` avec liaison stricte 1-à-1 vers `notch_reference`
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
        return jsonResp({ success: false, error: "Impossible d'enregistrer la souscription en base." }, 500);
      }

      await supabase.from("payments").upsert({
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

      const channel = method === "momo" ? "cm.mtn" : "cm.orange";
      const completeResponse = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txReference)}`, {
        method: "PUT",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          channel,
          data: { phone: "+237" + phone }
        })
      });

      const completeData = await completeResponse.json().catch(() => ({}));

      if (!completeResponse.ok) {
        return jsonResp({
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

      return jsonResp({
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

    // 3. Vérification du statut & activation strictement liée au paiement NotchPay réel
    if (action === "status") {
      if (!notchPub) {
        return jsonResp({ success: false, error: "Clé API NotchPay manquante." }, 503);
      }
      const reference = String(reqData.reference || "").trim();
      if (!SAFE_REF_RE.test(reference)) {
        return jsonResp({ success: false, error: "Référence de transaction invalide." }, 400);
      }

      // Recherche sécurisée sans `.or(...)` interpolé et sans exposition de PII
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
        return jsonResp({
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

      // Interroger NotchPay avec la référence vérifiée
      const notchQueryRef = (subRow && subRow.notch_reference) ? String(subRow.notch_reference) : reference;
      const response = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(notchQueryRef)}`, {
        method: "GET",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json"
        }
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return jsonResp({
          success: false,
          error: data?.message || "Erreur lors de la vérification du statut NotchPay."
        }, 502);
      }

      const tx = data?.transaction || data?.data || {};
      const rawStatus = String(tx?.status || "").toLowerCase();
      let mappedStatus = "PENDING";
      if (isPaidStatus(rawStatus)) mappedStatus = "SUCCESSFUL";
      else if (isFailedStatus(rawStatus)) mappedStatus = "FAILED";

      if (mappedStatus === "SUCCESSFUL") {
        // Résoudre la souscription UNIQUEMENT via `notch_reference` ou `merchant_reference` renvoyé par NotchPay
        // (JAMAIS via `reqData.internal_reference` envoyé par l'appelant !)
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
          return jsonResp({
            success: false,
            error: "Aucun abonnement correspondant à cette transaction NotchPay."
          }, 404);
        }

        // Vérification stricte du montant payé vs tarif du plan en base
        const paidAmount = Number(tx?.amount || 0);
        const requiredAmount = Number(subRow.amount_fcfa || 0);
        if (requiredAmount <= 0 || paidAmount < requiredAmount) {
          return jsonResp({
            success: false,
            error: "Montant payé insuffisant pour activer cet abonnement."
          }, 403);
        }

        // Empêcher qu'une même transaction NotchPay active plusieurs abonnements (index UNIQUE `notch_reference`)
        if (!subRow.notch_reference) {
          const { error: bindErr } = await supabase
            .from("subscriptions")
            .update({ notch_reference: notchQueryRef, updated_at: new Date().toISOString() })
            .eq("id", subRow.id);
          if (bindErr) {
            return jsonResp({
              success: false,
              error: "Cette référence NotchPay a déjà été utilisée pour un autre abonnement."
            }, 409);
          }
        } else if (subRow.notch_reference !== notchQueryRef) {
          return jsonResp({
            success: false,
            error: "Incohérence de référence de paiement sur cet abonnement."
          }, 403);
        }

        const { data: rpcResult, error: rpcError } = await supabase.rpc("activate_subscription_by_reference", {
          p_reference: subRow.payment_reference
        });
        if (rpcError || !rpcResult?.success) {
          console.error("[subscription-payment] Activation RPC error:", rpcError?.message || rpcResult?.error);
          return jsonResp({ success: false, error: "Erreur lors de l'activation de l'abonnement." }, 500);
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
            raw_status: rawStatus
          }
        }, { onConflict: "reference" });

        return jsonResp({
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

      return jsonResp({
        success: true,
        status: mappedStatus,
        raw_status: rawStatus
      }, 200);
    }

    return jsonResp({ success: false, error: "Action non reconnue." }, 400);
  } catch (error: unknown) {
    console.error("[subscription-payment] Unhandled error:", error instanceof Error ? error.message : String(error));
    return jsonResp({ success: false, error: "Erreur interne du service d'abonnement." }, 500);
  }
});
