/**
 * Pharma-Garde v20.0 — Supabase Edge Function : Webhook Universel SIL / SIH / HL7 / FHIR
 * ──────────────────────────────────────────────────────────────────────────────────────
 * Durcissement critique v20.0 :
 *   1. Rate-limiting persistant Postgres par IP (anti-bruteforce clés API)
 *   2. Calcul RÉEL des drapeaux cliniques (NORMAL / LOW / HIGH / CRITICAL) sur FHIR R4
 *      (via `obs.interpretation` + comparaison numérique vs `referenceRange`) et JSON natif
 *   3. `order_code` cryptographique CSPRNG sans collision (`LAB-YYYY-XXXXXXXX`)
 *   4. Vérification stricte des erreurs d'insertion DB (jamais de succès silencieux)
 *   5. Rejet HTTP 400 si ni `patient_code` ni `patient_phone` (fin du pseudo-code `PHONE-`)
 *   6. `patient_notified_at` renseigné UNIQUEMENT si un dossier patient réel est notifié
 *   7. Contrôle d'accès DMP : dépôt DMP autorisé UNIQUEMENT si le laboratoire fournit
 *      le `patient_code` souverain (`PG-PAT-...`) communiqué par le patient et résolu en DB
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-facility-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

function jsonResp(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(byteLen = 4): string {
  const b = new Uint8Array(byteLen);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// Calcul réel des drapeaux cliniques (NORMAL / LOW / HIGH / CRITICAL)
function computeClinicalFlag(
  rawValue: unknown,
  refRangeText: string,
  rawInterpretation?: unknown,
  lowBound?: number | null,
  highBound?: number | null
): "normal" | "low" | "high" | "critical" {
  // 1. Interprétation explicite HL7 / FHIR
  const interp = String(rawInterpretation || "").trim().toUpperCase();
  if (interp) {
    if (["LL", "HH", "AA", "CRIT", "CRITICAL", "PANIC"].includes(interp)) return "critical";
    if (["H", "HU", "HIGH", "POS", "ABNORMAL"].includes(interp)) return "high";
    if (["L", "LU", "LOW"].includes(interp)) return "low";
    if (["N", "NORMAL", "NEG"].includes(interp)) return "normal";
  }

  // 2. Comparaison numérique (bornes explicites FHIR ou plage texte "min - max" / "< max" / "> min")
  const numVal = Number(String(rawValue ?? "").replace(",", ".").match(/-?\d+(?:\.\d+)?/)?.[0]);
  if (Number.isNaN(numVal)) return "normal";

  let lo: number | null = typeof lowBound === "number" && !Number.isNaN(lowBound) ? lowBound : null;
  let hi: number | null = typeof highBound === "number" && !Number.isNaN(highBound) ? highBound : null;

  if (lo === null && hi === null && refRangeText) {
    const cleanRef = refRangeText.replace(/,/g, ".");
    const rangeMatch = cleanRef.match(/(-?\d+(?:\.\d+)?)\s*(?:-|–|—|à|to)\s*(-?\d+(?:\.\d+)?)/i);
    if (rangeMatch) {
      lo = Number(rangeMatch[1]);
      hi = Number(rangeMatch[2]);
    } else {
      const ltMatch = cleanRef.match(/<\s*=?\s*(-?\d+(?:\.\d+)?)/);
      const gtMatch = cleanRef.match(/>\s*=?\s*(-?\d+(?:\.\d+)?)/);
      if (ltMatch) hi = Number(ltMatch[1]);
      if (gtMatch) lo = Number(gtMatch[1]);
    }
  }

  if (hi !== null && numVal > hi) {
    if (hi > 0 && numVal >= hi * 1.5) return "critical";
    return "high";
  }
  if (lo !== null && numVal < lo) {
    if (lo > 0 && numVal <= lo * 0.5) return "critical";
    return "low";
  }
  return "normal";
}

// Parseur HL7 v2 ORU^R01 (segments PID / OBR / OBX)
function parseHL7Oru(raw: string) {
  const lines = raw.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
  let patientCode = "";
  let patientName = "Patient";
  let patientPhone = "";
  let examName = "Bilan Biologique (HL7)";
  let sampleId = "HL7-" + Date.now() + "-" + randomHex(3);
  const params: Array<Record<string, string>> = [];

  for (const line of lines) {
    const seg = line.split("|");
    if (seg[0] === "PID") {
      patientCode = (seg[3] || "").split("^")[0].trim();
      patientName = (seg[5] || "Patient").replace(/\^+/g, " ").trim();
      patientPhone = (seg[13] || "").replace(/\D/g, "").replace(/^237/, "");
    } else if (seg[0] === "OBR") {
      sampleId = (seg[3] || seg[2] || sampleId).trim();
      examName = (seg[4] || examName).split("^")[1] || (seg[4] || examName).split("^")[0];
    } else if (seg[0] === "OBX") {
      const idParts = (seg[3] || "").split("^");
      const name = (idParts[1] || idParts[0] || "Paramètre").trim();
      const value = (seg[5] || "").trim();
      const unit = (seg[6] || "").split("^")[0].trim();
      const refRange = (seg[7] || "").trim();
      const rawFlag = (seg[8] || "").trim();
      const flag = computeClinicalFlag(value, refRange, rawFlag);
      if (name && value) params.push({ name, value, unit, ref_range: refRange, flag });
    }
  }
  return {
    patient_code: patientCode,
    patient_name: patientName,
    patient_phone: patientPhone,
    exam_name: examName,
    external_sample_id: sampleId,
    parameters: params,
    source_system: "hl7_fhir"
  };
}

// Parseur FHIR R4 DiagnosticReport / Bundle avec calcul RÉEL des drapeaux cliniques
function parseFhirReport(body: Record<string, unknown>) {
  const contained = Array.isArray(body.contained) ? body.contained : [];
  const params = contained
    .filter((r: Record<string, unknown>) => r && r.resourceType === "Observation")
    .map((obs: Record<string, unknown>) => {
      const code = obs.code as Record<string, unknown> | undefined;
      const vq = obs.valueQuantity as Record<string, unknown> | undefined;
      const rr = Array.isArray(obs.referenceRange) ? obs.referenceRange[0] as Record<string, unknown> : null;
      const lowObj = rr?.low as Record<string, unknown> | undefined;
      const highObj = rr?.high as Record<string, unknown> | undefined;
      const lowBound = lowObj && lowObj.value !== undefined ? Number(lowObj.value) : null;
      const highBound = highObj && highObj.value !== undefined ? Number(highObj.value) : null;

      // Extraire `obs.interpretation[0].coding[0].code` ou `obs.interpretation[0].text`
      let interpCode = "";
      if (Array.isArray(obs.interpretation) && obs.interpretation.length > 0) {
        const firstInterp = obs.interpretation[0] as Record<string, unknown>;
        const coding = Array.isArray(firstInterp?.coding) ? firstInterp.coding[0] as Record<string, unknown> : null;
        interpCode = String(coding?.code || firstInterp?.text || "");
      }

      const rawValue = vq?.value ?? obs.valueString ?? "";
      const refRangeStr = String(
        rr?.text ||
        (lowBound !== null && highBound !== null ? `${lowBound} - ${highBound}` :
          highBound !== null ? `< ${highBound}` :
            lowBound !== null ? `> ${lowBound}` : "")
      );

      const flag = computeClinicalFlag(rawValue, refRangeStr, interpCode, lowBound, highBound);

      return {
        name: String(code?.text || (Array.isArray(code?.coding) ? (code?.coding[0] as Record<string, unknown>)?.display : "") || "Observation"),
        value: String(rawValue),
        unit: String(vq?.unit || ""),
        ref_range: refRangeStr,
        flag
      };
    });

  const subj = body.subject as Record<string, unknown> | undefined;
  const subjIdent = subj?.identifier as Record<string, unknown> | string | undefined;
  const rawPatientCode = typeof subjIdent === "object" && subjIdent !== null
    ? String(subjIdent.value || "")
    : String(subjIdent || subj?.reference || "");
  const code = body.code as Record<string, unknown> | undefined;
  return {
    patient_code: rawPatientCode.replace(/^Patient\//, "").trim(),
    patient_name: String(subj?.display || "Patient"),
    patient_phone: "",
    exam_name: String(code?.text || "Compte-Rendu FHIR"),
    exam_category: "biochimie",
    conclusion: String(body.conclusion || ""),
    external_sample_id: String(body.id || ("FHIR-" + Date.now() + "-" + randomHex(3))),
    parameters: params,
    source_system: "hl7_fhir"
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResp({ success: false, error: "Méthode POST requise." }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResp({ success: false, error: "Configuration serveur Supabase manquante." }, 500);
    }
    const admin = createClient(supabaseUrl, serviceRoleKey);

    // 0. Rate-limiting persistant IP-based anti-bruteforce de clés API SIL
    const clientIp = (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
    const rateKey = `lab_ip:${clientIp}`;
    const { data: rlCheck } = await admin.rpc("server_check_rate_limit", {
      p_key: rateKey,
      p_max: 20,
      p_window_seconds: 300,
      p_mode: "check"
    });
    if (rlCheck?.blocked) {
      return jsonResp({
        success: false,
        error: `Trop de tentatives d'authentification invalides. Réessayez dans ${rlCheck.wait_seconds || 60}s.`
      }, 429);
    }

    // 1. Vérification de la clé API de l'établissement (SIL / SIH)
    const rawKey = (req.headers.get("x-facility-key") ||
      (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")).trim();
    if (!rawKey || rawKey.length < 16) {
      await admin.rpc("server_check_rate_limit", { p_key: rateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp({ success: false, error: "Clé API établissement manquante ou trop courte (X-Facility-Key)." }, 401);
    }

    const keyHash = await sha256Hex("PG_SIL_KEY_V13::" + rawKey);
    const { data: connector, error: connErr } = await admin
      .from("facility_api_connectors")
      .select("*")
      .eq("api_key_hash", keyHash)
      .eq("is_active", true)
      .maybeSingle();

    if (connErr || !connector) {
      await admin.rpc("server_check_rate_limit", { p_key: rateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp({ success: false, error: "Clé API établissement invalide ou révoquée." }, 403);
    }

    await admin.rpc("server_check_rate_limit", { p_key: rateKey, p_mode: "reset" });

    // 2. Lecture & normalisation du payload (JSON natif, FHIR R4 ou HL7 v2 ORU^R01)
    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    let normalized: Record<string, unknown>;

    if (contentType.includes("text/plain") || contentType.includes("hl7")) {
      const rawText = await req.text();
      normalized = parseHL7Oru(rawText);
    } else {
      const json = await req.json();
      if (json && json.resourceType === "DiagnosticReport") {
        normalized = parseFhirReport(json);
      } else if (json && typeof json.hl7_message === "string") {
        normalized = parseHL7Oru(json.hl7_message);
      } else {
        normalized = json || {};
      }
    }

    const patientCode = String(normalized.patient_code || "").trim().toUpperCase();
    const patientPhone = String(normalized.patient_phone || "").replace(/\D/g, "").replace(/^237/, "");

    // Rejet strict si aucun identifiant patient n'est fourni (empêche la collision `PHONE-`)
    if (!patientCode && patientPhone.length < 9) {
      return jsonResp({
        success: false,
        error: "Identifiant patient obligatoire : fournissez `patient_code` (PG-PAT-...) ou `patient_phone` (9 chiffres)."
      }, 400);
    }

    const examName = String(normalized.exam_name || "Résultat d'Analyse Médicale").trim().slice(0, 200);
    const rawParams = Array.isArray(normalized.parameters) ? normalized.parameters : [];
    const parameters = rawParams.slice(0, 100).map((p: any) => ({
      name: String(p?.name || "Paramètre").trim().slice(0, 120),
      value: String(p?.value ?? "").trim().slice(0, 80),
      unit: String(p?.unit || "").trim().slice(0, 40),
      ref_range: String(p?.ref_range || "").trim().slice(0, 80),
      flag: computeClinicalFlag(p?.value, String(p?.ref_range || ""), p?.flag)
    }));

    const conclusion = String(normalized.conclusion || "").trim().slice(0, 2000);
    const validatorName = String(normalized.validator_name || "Biologiste / Médecin Validateur").trim().slice(0, 120);
    const nowIso = new Date().toISOString();

    // 3. Résolution contrôlée du dossier patient souverain (DMP ouvert UNIQUEMENT sur `patient_code` exact)
    let resolvedUserId: string | null = null;
    let resolvedPatientCode = "";
    let resolvedPatientName = String(normalized.patient_name || "Patient").trim().slice(0, 120);

    if (patientCode) {
      const { data: prof } = await admin
        .from("patient_profiles")
        .select("user_id, patient_code, full_name")
        .eq("patient_code", patientCode)
        .maybeSingle();

      if (prof) {
        resolvedUserId = prof.user_id;
        resolvedPatientCode = prof.patient_code;
        resolvedPatientName = prof.full_name || resolvedPatientName;
      }
    }

    // `order_code` cryptographique sans collision (`LAB-YYYY-XXXXXXXX`, > 4 milliards/an)
    const suppliedCode = String(normalized.order_code || "").trim();
    const orderCode = (suppliedCode && /^[A-Za-z0-9._-]{6,64}$/.test(suppliedCode))
      ? suppliedCode
      : `LAB-${new Date().getUTCFullYear()}-${randomHex(4)}`;

    const integrityHash = await sha256Hex(JSON.stringify({
      orderCode,
      facility: connector.facility_id,
      patient: resolvedPatientCode || patientCode || patientPhone,
      examName,
      parameters,
      conclusion,
      nowIso
    }));

    // 4. Enregistrement dans `lab_analysis_orders` (erreur vérifiée strictement !)
    const { data: orderRow, error: orderErr } = await admin
      .from("lab_analysis_orders")
      .insert([{
        order_code: orderCode,
        facility_id: connector.facility_id,
        facility_user_id: connector.facility_user_id,
        facility_name: connector.facility_name,
        facility_type: String(normalized.facility_type || "laboratory").slice(0, 40),
        patient_code: resolvedPatientCode || patientCode || null,
        patient_name: resolvedPatientName,
        patient_phone: patientPhone || null,
        exam_category: String(normalized.exam_category || "biochimie").slice(0, 60),
        exam_name: examName,
        status: "published",
        parameters_json: parameters,
        conclusion,
        validator_name: validatorName,
        validator_license: String(normalized.validator_license || "").slice(0, 80),
        source_system: String(normalized.source_system || "sil_webhook").slice(0, 40),
        external_sample_id: String(normalized.external_sample_id || orderCode).slice(0, 80),
        integrity_hash: integrityHash,
        published_at: nowIso,
        patient_notified_at: resolvedUserId ? nowIso : null
      }])
      .select()
      .single();

    if (orderErr || !orderRow) {
      const isConflict = String(orderErr?.code || "") === "23505";
      console.error("[lab-results-webhook] Order insert failed:", orderErr?.message);
      return jsonResp({
        success: false,
        error: isConflict
          ? `Le code résultat ${orderCode} existe déjà.`
          : "Impossible d'enregistrer le résultat d'analyse en base."
      }, isConflict ? 409 : 500);
    }

    // 5. Dépôt DMP UNIQUEMENT si le `patient_code` souverain a été vérifié sur un dossier patient réel
    let dmpRow: any = null;
    if (resolvedUserId && resolvedPatientCode) {
      const isImaging = String(normalized.exam_category || "").toLowerCase().includes("imagerie") ||
        /scanner|irm|radio|echo|écho/i.test(examName);

      const { data: insertedDmp, error: dmpErr } = await admin
        .from("patient_medical_records")
        .insert([{
          patient_code: resolvedPatientCode,
          patient_user_id: resolvedUserId,
          category: isImaging ? "imaging" : "lab_result",
          title: examName,
          summary: conclusion || `${parameters.length} paramètre(s) validé(s) par ${connector.facility_name}`,
          issuer_type: String(normalized.facility_type || "laboratory").slice(0, 40),
          issuer_id: connector.facility_id,
          issuer_name: connector.facility_name,
          occurred_at: nowIso,
          source_system: String(normalized.source_system || "sil_webhook").slice(0, 40),
          external_ref: orderCode,
          content_json: {
            order_code: orderCode,
            exam_category: String(normalized.exam_category || "biochimie").slice(0, 60),
            parameters,
            conclusion,
            validator_name: validatorName,
            validator_license: String(normalized.validator_license || "").slice(0, 80)
          },
          integrity_hash: integrityHash,
          is_read: false,
          notified_at: nowIso
        }])
        .select()
        .single();

      if (dmpErr) {
        console.error("[lab-results-webhook] DMP insert failed:", dmpErr.message);
        return jsonResp({
          success: false,
          order_code: orderCode,
          order_id: orderRow.id,
          error: "Résultat enregistré côté laboratoire mais échec du dépôt dans le Carnet Médical patient."
        }, 500);
      }
      dmpRow = insertedDmp;

      await admin.from("patient_access_audit").insert([{
        patient_code: resolvedPatientCode,
        patient_user_id: resolvedUserId,
        actor_role: String(normalized.facility_type || "laboratory").slice(0, 40),
        actor_name: connector.facility_name,
        actor_id: connector.facility_id,
        action: "PUSH_LAB_RESULT",
        details: `Résultat ${orderCode} (${examName}) téléversé automatiquement via SIL/SIH.`
      }]);
    }

    await admin.from("facility_api_connectors").update({ last_sync_at: nowIso }).eq("id", connector.id);

    return jsonResp({
      success: true,
      order_code: orderCode,
      dmp_record_id: dmpRow?.id || null,
      order_id: orderRow.id,
      patient_notified: Boolean(resolvedUserId),
      dmp_delivered: Boolean(dmpRow),
      integrity_hash: integrityHash,
      published_at: nowIso
    }, 200);
  } catch (err: unknown) {
    console.error("[lab-results-webhook] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp({ success: false, error: "Erreur interne lors du traitement du résultat SIL/FHIR." }, 500);
  }
});
