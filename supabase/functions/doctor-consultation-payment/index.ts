// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Paiement Téléconsultation Médecin 2 600 FCFA
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • Aucun mode fail-open/simulation si clés NotchPay absentes (HTTP 503)
//   • Montant verrouillé serveur (2 600 FCFA = 100 F plateforme + 2 500 F médecin)
//   • Anti-double-débit simultané (réutilise un PENDING < 90s)
//   • `status` vérifie le type `doctor_consultation` ET le montant >= 2 600 FCFA
//   • `transfer_doctor_payout` : verrou atomique Postgres `server_claim_doctor_payout`
//     (1 seul virement max par consultation payée, numéro lu UNIQUEMENT en DB dans
//     `public.doctors`, zéro bypass ADMIN_FREE_ / ref vide, auth officielle NotchPay
//     `Authorization: <PUBLIC_KEY>` + `X-Grant: <PRIVATE_KEY>`)
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const TOTAL_FEE_XAF = 2600;
const PLATFORM_FEE_XAF = 100;
const DOCTOR_PAYOUT_XAF = 2500;
const SAFE_REF_RE = /^[A-Za-z0-9._-]{6,90}$/;

function jsonResp(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function isPaidStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "complete" || s === "completed" || s === "successful" || s === "paid";
}

function isFailedStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "canceled" || s === "cancelled" || s === "failed" || s === "expired";
}

function randomHex(byteLen = 6): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResp({ success: false, error: "Méthode POST requise." }, 405);
  }

  try {
    const body = await req.json();
    const {
      action = "init_consultation_payment",
      patient_phone,
      payment_method = "momo",
      consultation_id,
      reference,
      payment_ref,
    } = body || {};

    // NotchPay API officielle :
    // • /payments utilise Authorization: <PUBLIC_KEY>
    // • /transfers utilise Authorization: <PUBLIC_KEY> + X-Grant: <PRIVATE_KEY>
    const notchPub = (Deno.env.get("NOTCHPAY_PUBLIC_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const notchPriv = (Deno.env.get("NOTCHPAY_PRIVATE_KEY") || Deno.env.get("NOTCHPAY_SECRET_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const sbUrl = Deno.env.get("SUPABASE_URL") || "";
    const sbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

    if (!sbUrl || !sbKey) {
      return jsonResp({ success: false, error: "Configuration serveur Supabase incomplète." }, 500);
    }
    const sb = createClient(sbUrl, sbKey);

    // ── ACTION 1 : Initialiser l'encaissement 2 600 FCFA (push USSD ou checkout NotchPay) ──
    if (action === "init_consultation_payment") {
      if (!notchPub) {
        return jsonResp({
          success: false,
          error: "Passerelle de paiement NotchPay non configurée sur le serveur."
        }, 503);
      }

      const cleanPhone = String(patient_phone || "").replace(/\D/g, "").replace(/^237/, "");
      if (!/^[26]\d{8}$/.test(cleanPhone)) {
        return jsonResp({ success: false, error: "Numéro Mobile Money camerounais invalide (9 chiffres requis)." }, 400);
      }

      const cleanConsultId = String(consultation_id || "").trim().slice(0, 80);

      // Anti-double-débit simultané : si un paiement PENDING (< 90s) ou SUCCESSFUL existe déjà pour cette consultation
      if (cleanConsultId) {
        const recentIso = new Date(Date.now() - 90_000).toISOString();
        const { data: existing } = await sb
          .from("payments")
          .select("reference, status, amount, created_at, metadata")
          .eq("metadata->>type", "doctor_consultation")
          .eq("metadata->>consultation_id", cleanConsultId)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (existing) {
          if (isPaidStatus(existing.status)) {
            return jsonResp({
              success: true,
              reference: existing.reference,
              merchant_reference: existing.metadata?.merchant_reference || existing.reference,
              already_paid: true,
              total_amount: TOTAL_FEE_XAF,
              platform_fee: PLATFORM_FEE_XAF,
              doctor_payout: DOCTOR_PAYOUT_XAF,
              status: "SUCCESSFUL",
              message: "Paiement déjà confirmé pour cette téléconsultation."
            }, 200);
          }
          if (String(existing.status || "").toUpperCase() === "PENDING" && String(existing.created_at || "") >= recentIso) {
            return jsonResp({
              success: true,
              reference: existing.reference,
              merchant_reference: existing.metadata?.merchant_reference || existing.reference,
              direct_charge: true,
              reused_pending: true,
              total_amount: TOTAL_FEE_XAF,
              platform_fee: PLATFORM_FEE_XAF,
              doctor_payout: DOCTOR_PAYOUT_XAF,
              status: "pending_payment",
              message: "Paiement déjà en cours de validation USSD. Entrez votre code PIN sans relancer de débit."
            }, 200);
          }
        }
      }

      const ref = `PG_DOC_${Date.now()}_${randomHex(4)}`;
      const method = payment_method === "om" ? "om" : "momo";
      const channel = method === "om" ? "cm.orange" : "cm.mtn";

      const initRes = await fetch("https://api.notchpay.co/payments", {
        method: "POST",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: TOTAL_FEE_XAF,
          currency: "XAF",
          email: `patient_${cleanPhone}@pharmagarde.cm`,
          phone: `+237${cleanPhone}`,
          reference: ref,
          description: "Téléconsultation Pharma-Garde (100F plateforme + 2500F médecin · Session 48h)",
          metadata: {
            consultation_id: cleanConsultId || null,
            phone: cleanPhone,
            merchant_reference: ref,
            platform_fee: PLATFORM_FEE_XAF,
            doctor_payout: DOCTOR_PAYOUT_XAF,
            method,
            type: "doctor_consultation"
          }
        }),
      });
      const initJson = await initRes.json().catch(() => ({}));
      if (!initRes.ok) {
        return jsonResp({
          success: false,
          error: initJson?.message || initJson?.error || "Erreur lors de l'initialisation du paiement NotchPay."
        }, 502);
      }

      const txRef = String(initJson?.transaction?.reference || ref).trim();

      const { error: upsertErr } = await sb.from("payments").upsert({
        reference: txRef,
        status: "PENDING",
        amount: TOTAL_FEE_XAF,
        operator: method,
        updated_at: new Date().toISOString(),
        metadata: {
          phone: cleanPhone,
          merchant_reference: ref,
          notch_reference: txRef,
          consultation_id: cleanConsultId || null,
          platform_fee: PLATFORM_FEE_XAF,
          doctor_payout: DOCTOR_PAYOUT_XAF,
          method,
          type: "doctor_consultation"
        }
      }, { onConflict: "reference" });

      if (upsertErr) {
        console.error("[doctor-consultation-payment] DB upsert error:", upsertErr.message);
      }

      let directCharge = false;
      let errorDetail = "";
      try {
        const completeRes = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txRef)}`, {
          method: "PUT",
          headers: { "Authorization": notchPub, "Accept": "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({ channel, data: { phone: `+237${cleanPhone}` } }),
        });
        const completeJson = await completeRes.json().catch(() => ({}));
        directCharge = completeRes.ok;
        if (!completeRes.ok) {
          errorDetail = completeJson?.message || "Canal Mobile Money direct indisponible";
        }
      } catch (e: unknown) {
        errorDetail = e instanceof Error ? e.message : "Canal direct indisponible";
      }

      return jsonResp({
        success: true,
        reference: txRef,
        merchant_reference: ref,
        direct_charge: directCharge,
        error_detail: errorDetail || undefined,
        total_amount: TOTAL_FEE_XAF,
        platform_fee: PLATFORM_FEE_XAF,
        doctor_payout: DOCTOR_PAYOUT_XAF,
        authorization_url: initJson?.authorization_url || null,
        status: "pending_payment",
        message: directCharge
          ? "📲 Push USSD de 2 600 FCFA envoyé sur votre téléphone. Validez votre code PIN pour ouvrir la téléconsultation 48h."
          : "Finalisez le paiement de 2 600 FCFA sur la page sécurisée NotchPay."
      }, 200);
    }

    // ── ACTION 2 : Polling strict de confirmation NotchPay (type + montant >= 2 600 FCFA vérifiés) ──
    if (action === "status") {
      if (!notchPub) {
        return jsonResp({ success: false, error: "Passerelle de paiement NotchPay non configurée." }, 503);
      }
      const txRef = String(reference || payment_ref || "").trim();
      if (!SAFE_REF_RE.test(txRef)) {
        return jsonResp({ success: false, error: "Référence de transaction invalide." }, 400);
      }

      const { data: existingRow } = await sb
        .from("payments")
        .select("reference, status, amount, created_at, metadata")
        .eq("reference", txRef)
        .maybeSingle();

      if (existingRow) {
        const rowType = String(existingRow.metadata?.type || "").toLowerCase();
        if (rowType && rowType !== "doctor_consultation") {
          return jsonResp({
            success: false,
            error: "Cette référence ne correspond pas à un paiement de téléconsultation."
          }, 403);
        }
        if (isPaidStatus(existingRow.status)) {
          if (Number(existingRow.amount || 0) < TOTAL_FEE_XAF) {
            return jsonResp({
              success: false,
              error: "Montant insuffisant pour une téléconsultation (2 600 FCFA requis)."
            }, 403);
          }
          return jsonResp({
            success: true,
            status: "SUCCESSFUL",
            reference: txRef,
            amount: Number(existingRow.amount),
            raw_status: existingRow.status
          }, 200);
        }
      }

      const stRes = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txRef)}`, {
        method: "GET",
        headers: { "Authorization": notchPub, "Accept": "application/json" }
      });
      const stJson = await stRes.json().catch(() => ({}));
      if (!stRes.ok) {
        return jsonResp({
          success: false,
          status: "PENDING",
          error: stJson?.message || "Impossible de vérifier le statut NotchPay."
        }, 502);
      }

      const tx = stJson?.transaction || stJson?.data || {};
      const txMeta = tx?.metadata || {};
      const txType = String(txMeta?.type || existingRow?.metadata?.type || "").toLowerCase();
      const txMerchantRef = String(tx?.merchant_reference || txMeta?.merchant_reference || existingRow?.metadata?.merchant_reference || "");
      const txAmount = Number(tx?.amount || 0);

      // Rejeter toute référence qui n'est pas une téléconsultation de >= 2 600 FCFA
      const isConsultTx = txType === "doctor_consultation" || txMerchantRef.startsWith("PG_DOC_") || txRef.startsWith("PG_DOC_");
      if (!isConsultTx) {
        return jsonResp({
          success: false,
          error: "Référence non éligible à une téléconsultation."
        }, 403);
      }

      const rawStatus = String(tx?.status || "").toLowerCase();
      let mappedStatus = "PENDING";
      if (isPaidStatus(rawStatus)) {
        if (txAmount < TOTAL_FEE_XAF) {
          return jsonResp({
            success: false,
            error: "Montant payé inférieur au tarif de téléconsultation (2 600 FCFA)."
          }, 403);
        }
        mappedStatus = "SUCCESSFUL";
      } else if (isFailedStatus(rawStatus)) {
        mappedStatus = "FAILED";
      }

      // Ne jamais écraser un paiement déjà SUCCESSFUL par FAILED
      if ((mappedStatus === "SUCCESSFUL" || mappedStatus === "FAILED") && !(existingRow && isPaidStatus(existingRow.status))) {
        await sb.from("payments").upsert({
          reference: txRef,
          status: mappedStatus,
          amount: txAmount || existingRow?.amount || TOTAL_FEE_XAF,
          operator: existingRow?.metadata?.method || "XAF",
          updated_at: new Date().toISOString(),
          metadata: {
            ...(existingRow?.metadata || {}),
            merchant_reference: txMerchantRef || undefined,
            notch_reference: txRef,
            platform_fee: PLATFORM_FEE_XAF,
            doctor_payout: DOCTOR_PAYOUT_XAF,
            type: "doctor_consultation",
            raw_status: rawStatus
          }
        }, { onConflict: "reference" });
      }

      return jsonResp({
        success: true,
        status: mappedStatus,
        raw_status: rawStatus,
        reference: txRef,
        amount: txAmount || TOTAL_FEE_XAF
      }, 200);
    }

    // ── ACTION 3 : Reversement atomique 2 500 FCFA au compte officiel du médecin (DB uniquement) ──
    if (action === "transfer_doctor_payout") {
      const cleanConsultId = String(consultation_id || "").trim();
      const txRef = String(payment_ref || reference || "").trim();

      if (!cleanConsultId || !SAFE_REF_RE.test(txRef) || txRef.startsWith("ADMIN_FREE_")) {
        return jsonResp({
          success: false,
          error: "Identifiant consultation et référence de paiement NotchPay confirmée obligatoires."
        }, 400);
      }

      if (!notchPub || !notchPriv) {
        return jsonResp({
          success: false,
          error: "Clés NotchPay Transfer non configurées côté serveur."
        }, 503);
      }

      // Verrou atomique PostgreSQL (`FOR UPDATE`) : vérifie paiement >= 2600, empêche tout double virement,
      // et lit le numéro payout EXCLUSIVEMENT depuis `public.doctors` (jamais du body HTTP) !
      const { data: claim, error: claimErr } = await sb.rpc("server_claim_doctor_payout", {
        p_consultation_id: cleanConsultId,
        p_payment_ref: txRef
      });

      if (claimErr) {
        console.error("[doctor-consultation-payment] claim RPC error:", claimErr.message);
        return jsonResp({ success: false, error: "Erreur lors de la vérification du reversement." }, 500);
      }

      if (!claim || !claim.ok) {
        const code = String(claim?.code || "DENIED");
        const httpStatus = code === "ALREADY_PAID_OUT" ? 409 : (code === "UNPAID" || code === "REF_MISMATCH" ? 403 : 400);
        return jsonResp({
          success: false,
          code,
          error: claim?.error || "Reversement médecin refusé.",
          payout_ref: claim?.payout_ref || null,
          status: claim?.payout_status || null
        }, httpStatus);
      }

      const payoutRef = String(claim.payout_ref);
      const docPhone = String(claim.payout_phone);
      const channel = claim.payout_operator === "om" ? "cm.orange" : "cm.mtn";

      // Charger nom/email officiels du médecin pour créer/résoudre le Bénéficiaire NotchPay (`ben_...`)
      const { data: docInfo } = await sb
        .from("doctors")
        .select("title, full_name, email")
        .eq("id", claim.doctor_id)
        .maybeSingle();

      const docDisplayName = docInfo
        ? `${docInfo.title || "Dr"} ${docInfo.full_name || "Médecin Pharma-Garde"}`.trim()
        : "Médecin Pharma-Garde";
      const docEmail = (docInfo && docInfo.email) ? String(docInfo.email).trim() : `doc_${docPhone}@pharmagarde.cm`;

      const notchHeaders = {
        "Authorization": notchPub,
        "X-Grant": notchPriv,
        "Accept": "application/json",
        "Content-Type": "application/json",
      };

      // Étape A : Créer ou résoudre le Bénéficiaire NotchPay officiel (`POST /beneficiaries` -> `ben_...`)
      let beneficiaryId = "";
      let transferStatus = "transfer_queued";
      let transferOk = false;
      let providerMessage = "";

      try {
        const benRes = await fetch("https://api.notchpay.co/beneficiaries", {
          method: "POST",
          headers: notchHeaders,
          body: JSON.stringify({
            name: docDisplayName,
            channel,
            phone: `+237${docPhone}`,
            account_number: `237${docPhone}`,
            country: "CM",
            type: "mobile_money",
            email: docEmail,
            reference: `pg_doc_${String(claim.doctor_id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 28)}_${docPhone.slice(-4)}`,
            description: `Médecin ONMC Pharma-Garde (${docDisplayName})`,
          }),
        });
        const benJson = await benRes.json().catch(() => ({}));
        beneficiaryId = String(benJson?.beneficiary?.id || benJson?.recipient?.id || benJson?.data?.id || benJson?.id || "").trim();
        if (!benRes.ok && !beneficiaryId) {
          providerMessage = String(benJson?.message || `Beneficiary HTTP ${benRes.status}`);
          console.error("[doctor-consultation-payment] Beneficiary creation failed:", benRes.status, providerMessage);
        }

        // Étape B : Déclencher le transfert officiel de 2 500 FCFA vers le bénéficiaire (`POST /transfers`)
        if (beneficiaryId) {
          const trRes = await fetch("https://api.notchpay.co/transfers", {
            method: "POST",
            headers: notchHeaders,
            body: JSON.stringify({
              amount: DOCTOR_PAYOUT_XAF,
              currency: "XAF",
              channel,
              beneficiary: beneficiaryId,
              reference: payoutRef,
              description: `Honoraires téléconsultation Pharma-Garde (${cleanConsultId})`,
            }),
          });
          const trJson = await trRes.json().catch(() => ({}));
          transferOk = trRes.ok;
          transferStatus = trRes.ok ? String(trJson?.transfer?.status || "transferred") : "transfer_queued";
          if (!trRes.ok) {
            providerMessage = String(trJson?.message || `Transfer HTTP ${trRes.status}`);
            console.error("[doctor-consultation-payment] Transfer failed:", trRes.status, providerMessage);
          }
        }
      } catch (e: unknown) {
        providerMessage = e instanceof Error ? e.message : String(e);
        console.error("[doctor-consultation-payment] Transfer network error:", providerMessage);
        transferStatus = "transfer_queued";
      }

      await sb.from("medical_consultations").update({
        doctor_payout_status: transferStatus,
        doctor_payout_at: new Date().toISOString(),
      }).eq("id", cleanConsultId).eq("doctor_payout_ref", payoutRef);

      return jsonResp({
        success: transferOk,
        payout_ref: payoutRef,
        beneficiary_id: beneficiaryId || null,
        doctor_id: claim.doctor_id,
        amount: DOCTOR_PAYOUT_XAF,
        destination_masked: `+237 *******${docPhone.slice(-2)}`,
        status: transferStatus,
        provider_detail: transferOk ? undefined : (providerMessage || "Transfert mis en file d'attente")
      }, transferOk ? 200 : 502);
    }

    return jsonResp({ success: false, error: "Action inconnue." }, 400);
  } catch (err: unknown) {
    console.error("[doctor-consultation-payment] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp({ success: false, error: "Erreur interne du service de paiement téléconsultation." }, 500);
  }
});
