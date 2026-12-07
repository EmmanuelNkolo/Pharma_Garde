// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Webhook NotchPay Sécurisé
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • Vérification HMAC-SHA256 en temps constant (sans jamais logger la signature)
//   • Ne JAMAIS écraser un paiement déjà `SUCCESSFUL` par un événement `FAILED` tardif
//   • Ne JAMAIS passer en `failed` un abonnement déjà `active`
//   • Vérification du montant payé (`txData.amount >= subRow.amount_fcfa`) avant
//     activation d'un abonnement + liaison unique `notch_reference`
//   • Retour HTTP 500 sur erreur DB ou erreur RPC d'activation pour forcer la
//     nouvelle tentative automatique côté NotchPay
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

async function verifyNotchPaySignature(payload: string, signature: string, secret: string): Promise<boolean> {
  if (!signature || !secret) return false;
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signatureBuffer = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(payload));
  const hashHex = Array.from(new Uint8Array(signatureBuffer), (b) => b.toString(16).padStart(2, "0")).join("").toLowerCase();
  const sigLower = signature.trim().toLowerCase();
  if (hashHex.length !== sigLower.length) return false;
  let diff = 0;
  for (let i = 0; i < hashHex.length; i++) {
    diff |= hashHex.charCodeAt(i) ^ sigLower.charCodeAt(i);
  }
  return diff === 0;
}

function normalizePhone(raw: unknown): string {
  return String(raw || "").replace(/\D/g, "").replace(/^237/, "");
}

function isPaidStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "complete" || s === "completed" || s === "successful" || s === "paid";
}

function isFailedStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "failed" || s === "canceled" || s === "cancelled" || s === "expired";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-notch-signature"
      }
    });
  }

  try {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers: { "Content-Type": "application/json" } });
    }

    const signature = req.headers.get("X-Notch-Signature") || req.headers.get("x-notch-signature");
    if (!signature) {
      return new Response(JSON.stringify({ error: "Missing signature header" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }

    const rawPayload = await req.text();
    if (!rawPayload) {
      return new Response(JSON.stringify({ error: "Empty payload" }), { status: 400, headers: { "Content-Type": "application/json" } });
    }

    const secret = (Deno.env.get("NOTCHPAY_WEBHOOK_HASH") || "").replace(/^["']|["']$/g, "").trim();
    if (!secret) {
      console.error("[NotchPay Webhook] NOTCHPAY_WEBHOOK_HASH is not configured.");
      return new Response(JSON.stringify({ error: "Server configuration error" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }

    const isValid = await verifyNotchPaySignature(rawPayload, signature, secret);
    if (!isValid) {
      // Ne JAMAIS logger la signature reçue
      console.error("[NotchPay Webhook] Invalid HMAC signature rejected.");
      return new Response(JSON.stringify({ error: "Invalid signature" }), { status: 401, headers: { "Content-Type": "application/json" } });
    }

    const event = JSON.parse(rawPayload);
    console.log(`[NotchPay Webhook] Valid event received: ${String(event?.event || "unknown")}`);

    const txData = event?.data || {};
    const notchRef = String(txData.reference || "").trim();
    const merchantRef = String(txData.merchant_reference || txData?.metadata?.merchant_reference || txData?.metadata?.internal_reference || "").trim();
    const reference = notchRef || merchantRef;
    const subRef = merchantRef.startsWith("sub_")
      ? merchantRef
      : (notchRef.startsWith("sub_") ? notchRef : (merchantRef || notchRef));
    const isSubPayment = merchantRef.startsWith("sub_") || notchRef.startsWith("sub_") || txData?.metadata?.type === "subscription";

    const cleanPhone = normalizePhone(
      txData.customer?.phone || txData.phone || txData?.metadata?.phone || txData?.data?.phone || ""
    );

    const txStatus = String(txData.status || "").toLowerCase();
    const isCompleted =
      (event.event === "payment.complete" || event.event === "payment.successful") &&
      isPaidStatus(txStatus);

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(JSON.stringify({ error: "Supabase config missing" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }

    if (reference) {
      const supabase = createClient(supabaseUrl, supabaseServiceKey);

      const { data: existingPay } = await supabase
        .from("payments")
        .select("reference, status, metadata")
        .eq("reference", reference)
        .maybeSingle();

      if (isCompleted) {
        const paidAmount = Number(txData.amount || 0);
        const txCurrency = String(txData.currency || "XAF").toUpperCase();
        if (txCurrency !== "XAF") {
          console.error(`[NotchPay Webhook] Unsupported currency rejected: ${txCurrency}`);
          return new Response(JSON.stringify({ error: "Unsupported currency" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const nowIso = new Date().toISOString();
        const confirmedAt = existingPay?.metadata?.confirmed_at || nowIso;
        const resolvedTxType = isSubPayment
          ? "subscription"
          : (txData?.metadata?.type || existingPay?.metadata?.type ||
            (merchantRef.startsWith("PG_DOC_") || notchRef.startsWith("PG_DOC_")
              ? "doctor_consultation"
              : (merchantRef.startsWith("phg_") || notchRef.startsWith("phg_")
                ? "client_pass_24h"
                : "unknown")));
        const enrichedMetadata = {
          ...(existingPay?.metadata || {}),
          phone: cleanPhone || existingPay?.metadata?.phone || txData?.metadata?.phone || undefined,
          session_id: existingPay?.metadata?.session_id || txData?.metadata?.session_id || undefined,
          merchant_reference: merchantRef || existingPay?.metadata?.merchant_reference || undefined,
          notch_reference: notchRef || undefined,
          type: resolvedTxType,
          confirmed_at: confirmedAt,
          raw_status: txStatus
        };

        const { error: dbError } = await supabase
          .from("payments")
          .upsert({
            reference,
            status: "SUCCESSFUL",
            amount: paidAmount,
            operator: txData.channel || txData.currency || "XAF",
            updated_at: nowIso,
            metadata: enrichedMetadata
          }, { onConflict: "reference" });

        if (dbError) {
          console.error("[NotchPay Webhook] Payments upsert failed:", dbError.message);
          return new Response(JSON.stringify({ error: "Database write failed" }), { status: 500, headers: { "Content-Type": "application/json" } });
        }

        if (isSubPayment && subRef) {
          // Vérifier le montant et lier `notch_reference` avant d'activer
          let subRow: any = null;
          if (notchRef) {
            const { data: byNotch } = await supabase
              .from("subscriptions")
              .select("id, payment_reference, notch_reference, amount_fcfa, status")
              .eq("notch_reference", notchRef)
              .maybeSingle();
            subRow = byNotch || null;
          }
          if (!subRow) {
            const { data: byRef } = await supabase
              .from("subscriptions")
              .select("id, payment_reference, notch_reference, amount_fcfa, status")
              .eq("payment_reference", subRef)
              .maybeSingle();
            subRow = byRef || null;
          }

          if (!subRow) {
            console.error("[NotchPay Webhook] Subscription row not found for ref.");
            return new Response(JSON.stringify({ error: "Subscription not found" }), { status: 500, headers: { "Content-Type": "application/json" } });
          }

          if (paidAmount < Number(subRow.amount_fcfa || 0)) {
            console.error("[NotchPay Webhook] Underpayment rejected for subscription activation.");
            return new Response(JSON.stringify({ error: "Underpayment rejected" }), { status: 400, headers: { "Content-Type": "application/json" } });
          }

          if (notchRef && !subRow.notch_reference) {
            await supabase
              .from("subscriptions")
              .update({ notch_reference: notchRef, updated_at: new Date().toISOString() })
              .eq("id", subRow.id);
          }

          const { data: rpcResult, error: rpcError } = await supabase.rpc(
            "activate_subscription_by_reference",
            { p_reference: subRow.payment_reference }
          );
          if (rpcError || !rpcResult?.success) {
            console.error("[NotchPay Webhook] Subscription activation failed:", rpcError?.message || rpcResult?.error);
            return new Response(JSON.stringify({ error: "Subscription activation failed" }), { status: 500, headers: { "Content-Type": "application/json" } });
          }
          console.log("[NotchPay Webhook] Subscription activated successfully.");
        }
      } else if (isFailedStatus(txStatus)) {
        // Ne JAMAIS écraser un paiement déjà SUCCESSFUL par un échec tardif
        if (existingPay && isPaidStatus(existingPay.status)) {
          console.log("[NotchPay Webhook] Ignoring late failure event for already-paid transaction.");
        } else {
          const { error: failDbErr } = await supabase
            .from("payments")
            .upsert({
              reference,
              status: "FAILED",
              amount: Number(txData.amount || 0),
              operator: txData.channel || txData.currency || "XAF",
              updated_at: new Date().toISOString(),
              metadata: {
                ...(existingPay?.metadata || {}),
                phone: cleanPhone || existingPay?.metadata?.phone || undefined,
                merchant_reference: merchantRef || undefined,
                notch_reference: notchRef || undefined,
                raw_status: txStatus
              }
            }, { onConflict: "reference" });

          if (failDbErr) {
            console.error("[NotchPay Webhook] Failed status upsert error:", failDbErr.message);
            return new Response(JSON.stringify({ error: "Database write failed" }), { status: 500, headers: { "Content-Type": "application/json" } });
          }

          // Ne passer en `failed` QUE les souscriptions encore `pending` (jamais `active`)
          if (isSubPayment && subRef) {
            await supabase
              .from("subscriptions")
              .update({ status: "failed", updated_at: new Date().toISOString() })
              .eq("payment_reference", subRef)
              .eq("status", "pending");
          }
        }
      }
    }

    return new Response(JSON.stringify({ success: true, message: "Webhook processed successfully" }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error: unknown) {
    console.error("[NotchPay Webhook] Unhandled error:", error instanceof Error ? error.message : String(error));
    return new Response(JSON.stringify({ error: "Internal Server Error" }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
