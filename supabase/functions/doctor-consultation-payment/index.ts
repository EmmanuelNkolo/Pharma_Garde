// ============================================================================
// Pharma-Garde v24.0 — Edge Function : Paiement Téléconsultation Médecin 2 600 FCFA
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v24.0 (C1, C3, E5, M4) :
//   • CORS restreint aux origines Pharma-Garde + localhost dev (Vary: Origin)
//   • JWT Supabase vérifié (`auth.getUser`) obligatoire sur `transfer_doctor_payout`
//     (médecin assigné ou platform_admin uniquement)
//   • Rate-limiting persistant Postgres (`server_check_rate_limit`) sur `init` & `status`
//   • Validation stricte préfixes Mobile Money Cameroun MTN/Orange (rejet Camtel/Nexttel,
//     normalisation `00237`/`+237`) + vérification devise `XAF`
//   • Zéro push USSD orphelin : échec DB `payments.upsert` interrompt avant `PUT`
//   • Reprise sans deadlock : vérifie `GET /transfers/{previous_payout_ref}` avant
//     tout nouveau virement + persistance `doctors.notch_beneficiary_id`
//   • Timeouts réseau `AbortSignal.timeout(15000)` sur tous les appels NotchPay
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const TOTAL_FEE_XAF = 2600;
const PLATFORM_FEE_XAF = 100;
const DOCTOR_PAYOUT_XAF = 2500;
const SAFE_REF_RE = /^[A-Za-z0-9._-]{6,90}$/;
const CM_MTN_RE = /^(65[0-4]|67\d|68[0-3])\d{6}$/;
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

function isPaidStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "complete" || s === "completed" || s === "successful" || s === "paid" || s === "transferred";
}

function isFailedStatus(st: unknown): boolean {
  const s = String(st || "").toLowerCase();
  return s === "canceled" || s === "cancelled" || s === "failed" || s === "expired" || s === "rejected";
}

function randomHex(byteLen = 6): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function normalizeCameroonPhone(raw: unknown): string {
  return String(raw || "").replace(/\D/g, "").replace(/^(00)?237/, "");
}

function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || "unknown";
  return fwd.split(",")[0].trim().slice(0, 64) || "unknown";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: getCorsHeaders(req) });
  }
  if (req.method !== "POST") {
    return jsonResp(req, { success: false, error: "Méthode POST requise." }, 405);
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

    const notchPub = (Deno.env.get("NOTCHPAY_PUBLIC_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const notchPriv = (Deno.env.get("NOTCHPAY_PRIVATE_KEY") || Deno.env.get("NOTCHPAY_SECRET_KEY") || "").replace(/^["']|["']$/g, "").trim();
    const sbUrl = Deno.env.get("SUPABASE_URL") || "";
    const sbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

    if (!sbUrl || !sbKey) {
      return jsonResp(req, { success: false, error: "Configuration serveur Supabase incomplète." }, 500);
    }
    const sb = createClient(sbUrl, sbKey);
    const clientIp = getClientIp(req);

    // ── ACTION 1 : Initialiser l'encaissement 2 600 FCFA (push USSD ou checkout NotchPay) ──
    if (action === "init_consultation_payment") {
      if (!notchPub) {
        return jsonResp(req, {
          success: false,
          error: "Passerelle de paiement NotchPay non configurée sur le serveur."
        }, 503);
      }

      const cleanPhone = normalizeCameroonPhone(patient_phone);
      const isMtn = CM_MTN_RE.test(cleanPhone);
      const isOm = CM_OM_RE.test(cleanPhone);
      if (!isMtn && !isOm) {
        return jsonResp(req, {
          success: false,
          error: "Numéro Mobile Money invalide. Utilisez un numéro MTN MoMo (650-654, 67x, 680-683) ou Orange Money (655-659, 69x, 686-689). Les fixes Camtel (2xx/62x) et Nexttel (66x) ne sont pas pris en charge."
        }, 400);
      }

      // Rate-limiting persistant anti-bombing USSD (max 6 tentatives / 5 min par IP + numéro)
      const rlInit = await sb.rpc("server_check_rate_limit", {
        p_key: `doc_pay_init:${clientIp}:${cleanPhone}`,
        p_max: 6,
        p_window_seconds: 300,
        p_mode: "fail"
      });
      if (rlInit.data?.blocked) {
        return jsonResp(req, {
          success: false,
          error: `Trop de tentatives de paiement. Réessayez dans ${rlInit.data.wait_seconds || 60} secondes.`
        }, 429);
      }

      const cleanConsultId = String(consultation_id || "").trim().slice(0, 80);

      // Anti-double-débit simultané : réutilise PENDING < 90s ou renvoie déjà payé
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
            return jsonResp(req, {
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
            return jsonResp(req, {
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
      // Auto-cohérence opérateur selon le préfixe réel Cameroun
      const method = isOm ? "om" : (payment_method === "om" && isOm ? "om" : "momo");
      const channel = method === "om" ? "cm.orange" : "cm.mtn";

      const initRes = await fetch("https://api.notchpay.co/payments", {
        method: "POST",
        headers: {
          "Authorization": notchPub,
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
        return jsonResp(req, {
          success: false,
          error: initJson?.message || initJson?.error || "Erreur lors de l'initialisation du paiement NotchPay."
        }, 502);
      }

      const txRef = String(initJson?.transaction?.reference || ref).trim();

      // E5 : Enregistrement DB OBLIGATOIRE AVANT tout push USSD (zéro paiement orphelin)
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
        console.error("[doctor-consultation-payment] DB upsert error (aborting USSD push):", upsertErr.message);
        return jsonResp(req, {
          success: false,
          error: "Impossible d'enregistrer la transaction en base. Aucun débit n'a été lancé."
        }, 500);
      }

      let directCharge = false;
      let errorDetail = "";
      try {
        const completeRes = await fetch(`https://api.notchpay.co/payments/${encodeURIComponent(txRef)}`, {
          method: "PUT",
          headers: { "Authorization": notchPub, "Accept": "application/json", "Content-Type": "application/json" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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

      return jsonResp(req, {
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

    // ── ACTION 2 : Polling strict de confirmation NotchPay (type + montant >= 2 600 + devise XAF) ──
    if (action === "status") {
      if (!notchPub) {
        return jsonResp(req, { success: false, error: "Passerelle de paiement NotchPay non configurée." }, 503);
      }
      const txRef = String(reference || payment_ref || "").trim();
      if (!SAFE_REF_RE.test(txRef)) {
        return jsonResp(req, { success: false, error: "Référence de transaction invalide." }, 400);
      }

      const rlSt = await sb.rpc("server_check_rate_limit", {
        p_key: `doc_pay_status:${clientIp}`,
        p_max: 40,
        p_window_seconds: 300,
        p_mode: "fail"
      });
      if (rlSt.data?.blocked) {
        return jsonResp(req, { success: false, error: "Trop de vérifications de statut. Patientez un instant." }, 429);
      }

      const { data: existingRow } = await sb
        .from("payments")
        .select("reference, status, amount, created_at, metadata")
        .eq("reference", txRef)
        .maybeSingle();

      if (existingRow) {
        const rowType = String(existingRow.metadata?.type || "").toLowerCase();
        if (rowType && rowType !== "doctor_consultation") {
          return jsonResp(req, {
            success: false,
            error: "Cette référence ne correspond pas à un paiement de téléconsultation."
          }, 403);
        }
        if (isPaidStatus(existingRow.status)) {
          if (Number(existingRow.amount || 0) < TOTAL_FEE_XAF) {
            return jsonResp(req, {
              success: false,
              error: "Montant insuffisant pour une téléconsultation (2 600 FCFA requis)."
            }, 403);
          }
          return jsonResp(req, {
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
        headers: { "Authorization": notchPub, "Accept": "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const stJson = await stRes.json().catch(() => ({}));
      if (!stRes.ok) {
        return jsonResp(req, {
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
      const txCurrency = String(tx?.currency || "XAF").toUpperCase();

      const isConsultTx = txType === "doctor_consultation" || txMerchantRef.startsWith("PG_DOC_") || txRef.startsWith("PG_DOC_");
      if (!isConsultTx) {
        return jsonResp(req, {
          success: false,
          error: "Référence non éligible à une téléconsultation."
        }, 403);
      }

      if (txCurrency !== "XAF") {
        return jsonResp(req, {
          success: false,
          error: `Devise invalide (${txCurrency}). Seul le FCFA (XAF) est accepté.`
        }, 403);
      }

      const rawStatus = String(tx?.status || "").toLowerCase();
      let mappedStatus = "PENDING";
      if (isPaidStatus(rawStatus)) {
        if (txAmount < TOTAL_FEE_XAF) {
          return jsonResp(req, {
            success: false,
            error: "Montant payé inférieur au tarif de téléconsultation (2 600 FCFA)."
          }, 403);
        }
        mappedStatus = "SUCCESSFUL";
      } else if (isFailedStatus(rawStatus)) {
        mappedStatus = "FAILED";
      }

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
            currency: txCurrency,
            type: "doctor_consultation",
            raw_status: rawStatus
          }
        }, { onConflict: "reference" });
      }

      return jsonResp(req, {
        success: true,
        status: mappedStatus,
        raw_status: rawStatus,
        reference: txRef,
        amount: txAmount || TOTAL_FEE_XAF
      }, 200);
    }

    // ── ACTION 3 : Reversement atomique 2 500 FCFA (JWT médecin assigné / admin obligatoire) ──
    if (action === "transfer_doctor_payout") {
      // C1 : Exiger un JWT Supabase valide appartenant au médecin assigné ou à un platform_admin
      const authHeader = req.headers.get("authorization") || "";
      const jwt = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
      if (!jwt) {
        return jsonResp(req, {
          success: false,
          code: "UNAUTHENTICATED",
          error: "Authentification médecin (JWT Supabase) requise pour déclencher le reversement."
        }, 401);
      }

      const { data: userData, error: userErr } = await sb.auth.getUser(jwt);
      if (userErr || !userData?.user?.id) {
        return jsonResp(req, {
          success: false,
          code: "INVALID_TOKEN",
          error: "Session expirée ou invalide. Reconnectez-vous à votre espace médecin."
        }, 401);
      }
      const callerUid = userData.user.id;

      const cleanConsultId = String(consultation_id || "").trim();
      const txRef = String(payment_ref || reference || "").trim();

      if (!cleanConsultId || !SAFE_REF_RE.test(txRef) || txRef.startsWith("ADMIN_FREE_")) {
        return jsonResp(req, {
          success: false,
          error: "Identifiant consultation et référence de paiement NotchPay confirmée obligatoires."
        }, 400);
      }

      if (!notchPub || !notchPriv) {
        return jsonResp(req, {
          success: false,
          error: "Clés NotchPay Transfer non configurées côté serveur."
        }, 503);
      }

      // Vérifier que l'appelant est bien le médecin assigné à cette consultation ou un platform_admin
      const { data: adminRow } = await sb
        .from("platform_admins")
        .select("user_id")
        .eq("user_id", callerUid)
        .eq("is_active", true)
        .maybeSingle();

      const isAdmin = !!adminRow;
      if (!isAdmin) {
        const { data: mcOwner } = await sb
          .from("medical_consultations")
          .select("id, doctor_id")
          .eq("id", cleanConsultId)
          .maybeSingle();

        if (!mcOwner || !mcOwner.doctor_id) {
          return jsonResp(req, { success: false, code: "FORBIDDEN", error: "Consultation introuvable ou sans médecin assigné." }, 403);
        }

        const { data: docOwner } = await sb
          .from("doctors")
          .select("id, user_id, verification_status")
          .eq("id", mcOwner.doctor_id)
          .maybeSingle();

        if (!docOwner || (docOwner.user_id !== callerUid && docOwner.id !== callerUid)) {
          return jsonResp(req, {
            success: false,
            code: "FORBIDDEN",
            error: "Seul le médecin assigné à cette consultation peut déclencher son reversement."
          }, 403);
        }
        if (docOwner.verification_status !== "verified") {
          return jsonResp(req, {
            success: false,
            code: "DOCTOR_NOT_VERIFIED",
            error: "Votre compte ONMC doit être vérifié par Pharma-Garde avant tout reversement."
          }, 403);
        }
      }

      // Verrou atomique PostgreSQL (`FOR UPDATE`) v24 : anti-double-payout + reprise contrôlée
      const { data: claim, error: claimErr } = await sb.rpc("server_claim_doctor_payout", {
        p_consultation_id: cleanConsultId,
        p_payment_ref: txRef
      });

      if (claimErr) {
        console.error("[doctor-consultation-payment] claim RPC error:", claimErr.message);
        return jsonResp(req, { success: false, error: "Erreur lors de la vérification du reversement." }, 500);
      }

      if (!claim || !claim.ok) {
        const code = String(claim?.code || "DENIED");
        const httpStatus = code === "ALREADY_PAID_OUT" || code === "PAYOUT_IN_PROGRESS"
          ? 409
          : (code === "UNPAID" || code === "REF_MISMATCH" || code === "DOCTOR_NOT_VERIFIED" ? 403 : 400);
        return jsonResp(req, {
          success: false,
          code,
          error: claim?.error || "Reversement médecin refusé.",
          payout_ref: claim?.payout_ref || null,
          status: claim?.payout_status || null
        }, httpStatus);
      }

      const payoutRef = String(claim.payout_ref);
      const prevPayoutRef = claim.previous_payout_ref ? String(claim.previous_payout_ref) : "";
      const docPhone = String(claim.payout_phone);
      const channel = claim.payout_operator === "om" ? "cm.orange" : "cm.mtn";

      const notchHeaders = {
        "Authorization": notchPub,
        "X-Grant": notchPriv,
        "Accept": "application/json",
        "Content-Type": "application/json",
      };

      // C3 : Si une tentative précédente existait, vérifier auprès de NotchPay qu'elle n'a pas déjà abouti
      if (prevPayoutRef) {
        try {
          const prevRes = await fetch(`https://api.notchpay.co/transfers/${encodeURIComponent(prevPayoutRef)}`, {
            method: "GET",
            headers: notchHeaders,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          const prevJson = await prevRes.json().catch(() => ({}));
          const prevStatus = String(prevJson?.transfer?.status || prevJson?.data?.status || "").toLowerCase();
          if (prevRes.ok && isPaidStatus(prevStatus)) {
            await sb.from("medical_consultations").update({
              doctor_payout_status: "transferred",
              doctor_payout_ref: prevPayoutRef,
              doctor_payout_at: new Date().toISOString(),
              doctor_payout_last_error: null,
            }).eq("id", cleanConsultId);
            return jsonResp(req, {
              success: true,
              already_transferred: true,
              payout_ref: prevPayoutRef,
              doctor_id: claim.doctor_id,
              amount: DOCTOR_PAYOUT_XAF,
              destination_masked: `+237 *******${docPhone.slice(-2)}`,
              status: "transferred"
            }, 200);
          }
        } catch (e: unknown) {
          console.warn("[doctor-consultation-payment] Previous transfer lookup skipped:", e instanceof Error ? e.message : String(e));
        }
      }

      // Charger nom/email/beneficiary persisté du médecin
      const { data: docInfo } = await sb
        .from("doctors")
        .select("title, full_name, email, notch_beneficiary_id")
        .eq("id", claim.doctor_id)
        .maybeSingle();

      const docDisplayName = docInfo
        ? `${docInfo.title || "Dr"} ${docInfo.full_name || "Médecin Pharma-Garde"}`.trim()
        : "Médecin Pharma-Garde";
      const docEmail = (docInfo && docInfo.email) ? String(docInfo.email).trim() : `doc_${docPhone}@pharmagarde.cm`;

      // Étape A : Réutiliser `notch_beneficiary_id` persisté, sinon créer `POST /beneficiaries` et persister
      let beneficiaryId = String(claim.notch_beneficiary_id || docInfo?.notch_beneficiary_id || "").trim();
      let transferStatus = "transfer_queued";
      let transferOk = false;
      let providerMessage = "";

      try {
        if (!beneficiaryId) {
          const benRes = await fetch("https://api.notchpay.co/beneficiaries", {
            method: "POST",
            headers: notchHeaders,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            body: JSON.stringify({
              name: docDisplayName,
              channel,
              phone: `+237${docPhone}`,
              account_number: `237${docPhone}`,
              country: "CM",
              type: "mobile_money",
              email: docEmail,
              reference: `pg_doc_${String(claim.doctor_id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}_${docPhone.slice(-4)}`,
              description: `Médecin ONMC Pharma-Garde (${docDisplayName})`,
            }),
          });
          const benJson = await benRes.json().catch(() => ({}));
          beneficiaryId = String(benJson?.beneficiary?.id || benJson?.recipient?.id || benJson?.data?.id || benJson?.id || "").trim();
          if (beneficiaryId) {
            await sb.from("doctors")
              .update({ notch_beneficiary_id: beneficiaryId })
              .eq("id", claim.doctor_id);
          } else {
            providerMessage = String(benJson?.message || `Beneficiary HTTP ${benRes.status}`);
            console.error("[doctor-consultation-payment] Beneficiary creation failed:", benRes.status, providerMessage);
          }
        }

        // Étape B : Déclencher le transfert officiel de 2 500 FCFA (`POST /transfers`)
        if (beneficiaryId) {
          const trRes = await fetch("https://api.notchpay.co/transfers", {
            method: "POST",
            headers: notchHeaders,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
          const notchTrStatus = String(trJson?.transfer?.status || trJson?.data?.status || "").toLowerCase();
          transferStatus = trRes.ok
            ? (isPaidStatus(notchTrStatus) ? "transferred" : (notchTrStatus || "transferred"))
            : "transfer_queued";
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
        doctor_payout_last_error: transferOk ? null : (providerMessage || "Transfert mis en file d'attente").slice(0, 300),
      }).eq("id", cleanConsultId).eq("doctor_payout_ref", payoutRef);

      return jsonResp(req, {
        success: transferOk,
        payout_ref: payoutRef,
        beneficiary_id: beneficiaryId || null,
        doctor_id: claim.doctor_id,
        amount: DOCTOR_PAYOUT_XAF,
        destination_masked: `+237 *******${docPhone.slice(-2)}`,
        status: transferStatus,
        provider_detail: transferOk ? undefined : (providerMessage || "Transfert mis en file d'attente (reprise possible)")
      }, transferOk ? 200 : 502);
    }

    return jsonResp(req, { success: false, error: "Action inconnue." }, 400);
  } catch (err: unknown) {
    console.error("[doctor-consultation-payment] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp(req, { success: false, error: "Erreur interne du service de paiement téléconsultation." }, 500);
  }
});
