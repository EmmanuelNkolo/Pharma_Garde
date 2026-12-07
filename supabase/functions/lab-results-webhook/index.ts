/**
 * Pharma-Garde v25.0 — Supabase Edge Function : Webhook Universel SIL / SIH / HL7 / FHIR
 * ──────────────────────────────────────────────────────────────────────────────────────
 * Durcissement critique v25.0 (C1, C8, E1, M1) :
 *   1. Transaction SQL atomique (`server_publish_lab_result`) : `lab_analysis_orders` +
 *      `patient_medical_records` + `patient_access_audit` + `last_sync_at` en 1 transaction
 *   2. Vérification `health_facilities.verification_status = 'verified'` & lecture
 *      exclusive de `facility_type` en base (anti-spoofing rôle DMP)
 *   3. Suppression de l'oracle d'énumération `patient_code` + rate-limit authentifié par clé
 *   4. Calcul clinique sécurisé : valeurs qualitatives positives/réactives -> `high`/`critical`,
 *      jamais de faux négatif `"normal"` sur `NaN` (`"uninterpreted"`)
 *   5. Support complet FHIR R4 `Bundle` + `DiagnosticReport` + `valueCodeableConcept`
 *   6. Plafond body 512 Ko, JSON invalide -> HTTP 400, CORS restreint (`Vary: Origin`)
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const MAX_BODY_BYTES = 524_288; // 512 Ko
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
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-facility-key",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function jsonResp(req: Request, payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...getCorsHeaders(req), "Content-Type": "application/json" }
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

// C8 : Calcul sécurisé des drapeaux cliniques (quantitatif + qualitatif, zéro faux `"normal"` sur NaN)
function computeClinicalFlag(
  rawValue: unknown,
  refRangeText: string,
  rawInterpretation?: unknown,
  lowBound?: number | null,
  highBound?: number | null
): "normal" | "low" | "high" | "critical" | "uninterpreted" {
  // 1. Interprétation explicite HL7 / FHIR
  const interp = String(rawInterpretation || "").trim().toUpperCase();
  if (interp) {
    if (["LL", "HH", "AA", "CRIT", "CRITICAL", "PANIC"].includes(interp)) return "critical";
    if (["H", "HU", "HIGH", "POS", "POSITIVE", "ABNORMAL", "A", "R", "RR"].includes(interp)) return "high";
    if (["L", "LU", "LOW"].includes(interp)) return "low";
    if (["N", "NORMAL", "NEG", "NEGATIVE"].includes(interp)) return "normal";
  }

  const textVal = String(rawValue ?? "").trim();
  const lowerVal = textVal.toLowerCase().replace(/\s+/g, " ");

  // 2. Négations de normalité / anomalies explicites AVANT toute détection "normal" (sécurité clinique v33.0)
  //    Ex. "pas normal", "non normal", "non négatif", "hors norme", "anormal" ne doivent JAMAIS devenir "normal"
  if (/\b(pas\s+normal|non[\s-]+normal|non[\s-]+n[ée]gatif|pas\s+n[ée]gatif|hors[\s-]+norme|hors[\s-]+r[ée]f[ée]rence|anormal|abnormal|pathologique)\b/i.test(lowerVal)) {
    return "high";
  }
  if (/\b(douteux|douteuse|limite|ind[ée]termin[ée]e?|ininterpr[ée]table|[àa]\s+contr[ôo]ler)\b/i.test(lowerVal)) {
    return "uninterpreted";
  }

  // 3. Valeurs qualitatives négatives/normales UNIQUEMENT sur correspondance exacte ancrée
  //    (zéro correspondance en sous-chaîne sur une phrase libre ambiguë)
  if (/^(n[ée]gatif|n[ée]gative|negative|neg|non[\s-]+r[ée]actif|non[\s-]+r[ée]active|non[\s-]+d[ée]tect[ée]e?|non[\s-]+positif|absent|absente|absence|ind[ée]tectable|normal|normale|normaux|normales|ras|r\.a\.s\.?|sinusal|sinusal\s+r[ée]gulier)$/i.test(lowerVal)) {
    return "normal";
  }

  // 4. Valeurs qualitatives positives / réactives (cliniquement critiques si +++ ou fortement positif)
  if (/\b(fortement\s+positif|tr[èe]s\s+positif|critique|panique)\b/i.test(lowerVal) || /^\+{3,}$/.test(textVal)) {
    return "critical";
  }
  if (/\b(positif|positive|r[ée]actif|reactive|d[ée]tect[ée]|detected|pr[ée]sent|present)\b/i.test(lowerVal) || /^\+{1,2}$/.test(textVal)) {
    return "high";
  }

  // 4. Valeurs composites (ex: tension 122/78) : ne pas extraire un seul chiffre trompeur
  if (/^\d+(?:[.,]\d+)?\s*\/\s*\d+(?:[.,]\d+)?$/.test(textVal)) {
    return "uninterpreted";
  }

  // 5. Comparaison numérique stricte
  const numMatch = textVal.replace(",", ".").match(/-?\d+(?:\.\d+)?/);
  const numVal = numMatch ? Number(numMatch[0]) : NaN;
  if (Number.isNaN(numVal)) return "uninterpreted";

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

  if (lo === null && hi === null) return "uninterpreted";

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
      patientPhone = (seg[13] || "").replace(/\D/g, "").replace(/^(00)?237/, "");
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

function extractFhirObservation(obs: Record<string, unknown>) {
  const code = obs.code as Record<string, unknown> | undefined;
  const vq = obs.valueQuantity as Record<string, unknown> | undefined;
  const vcc = obs.valueCodeableConcept as Record<string, unknown> | undefined;
  const rr = Array.isArray(obs.referenceRange) ? obs.referenceRange[0] as Record<string, unknown> : null;
  const lowObj = rr?.low as Record<string, unknown> | undefined;
  const highObj = rr?.high as Record<string, unknown> | undefined;
  const lowBound = lowObj && lowObj.value !== undefined ? Number(lowObj.value) : null;
  const highBound = highObj && highObj.value !== undefined ? Number(highObj.value) : null;

  let interpCode = "";
  if (Array.isArray(obs.interpretation) && obs.interpretation.length > 0) {
    const firstInterp = obs.interpretation[0] as Record<string, unknown>;
    const coding = Array.isArray(firstInterp?.coding) ? firstInterp.coding[0] as Record<string, unknown> : null;
    interpCode = String(coding?.code || firstInterp?.text || "");
  }

  let vccText = "";
  if (vcc) {
    const vccCoding = Array.isArray(vcc.coding) ? vcc.coding[0] as Record<string, unknown> : null;
    vccText = String(vcc.text || vccCoding?.display || vccCoding?.code || "");
  }

  const rawValue = vq?.value ?? obs.valueString ?? vccText ?? (typeof obs.valueBoolean === "boolean" ? (obs.valueBoolean ? "Positif" : "Négatif") : "");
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
}

// C8 : Parseur FHIR R4 complet (`DiagnosticReport` ET `Bundle`)
function parseFhirReport(body: Record<string, unknown>) {
  let report: Record<string, unknown> = body;
  const observations: Array<Record<string, unknown>> = [];

  if (body.resourceType === "Bundle" && Array.isArray(body.entry)) {
    for (const entry of body.entry as Array<Record<string, unknown>>) {
      const res = entry?.resource as Record<string, unknown> | undefined;
      if (!res) continue;
      if (res.resourceType === "DiagnosticReport") report = res;
      else if (res.resourceType === "Observation") observations.push(res);
    }
  }

  if (Array.isArray(report.contained)) {
    for (const r of report.contained as Array<Record<string, unknown>>) {
      if (r && r.resourceType === "Observation") observations.push(r);
    }
  }

  const params = observations.map(extractFhirObservation);
  const subj = report.subject as Record<string, unknown> | undefined;
  const subjIdent = subj?.identifier as Record<string, unknown> | string | undefined;
  const rawPatientCode = typeof subjIdent === "object" && subjIdent !== null
    ? String(subjIdent.value || "")
    : String(subjIdent || subj?.reference || "");
  const code = report.code as Record<string, unknown> | undefined;

  return {
    patient_code: rawPatientCode.replace(/^Patient\//, "").trim(),
    patient_name: String(subj?.display || "Patient"),
    patient_phone: "",
    exam_name: String(code?.text || "Compte-Rendu FHIR"),
    exam_category: "biochimie",
    conclusion: String(report.conclusion || ""),
    external_sample_id: String(report.id || ("FHIR-" + Date.now() + "-" + randomHex(3))),
    parameters: params,
    source_system: "hl7_fhir"
  };
}

function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || req.headers.get("cf-connecting-ip") || "unknown";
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
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResp(req, { success: false, error: "Configuration serveur Supabase manquante." }, 500);
    }
    const admin = createClient(supabaseUrl, serviceRoleKey);

    // 0. Rate-limiting persistant IP anti-bruteforce (fail-closed)
    const clientIp = getClientIp(req);
    const ipRateKey = `lab_ip:${clientIp}`;
    const { data: rlCheck, error: rlErr } = await admin.rpc("server_check_rate_limit", {
      p_key: ipRateKey,
      p_max: 20,
      p_window_seconds: 300,
      p_mode: "check"
    });
    if (rlErr) {
      return jsonResp(req, { success: false, error: "Service de contrôle temporairement indisponible." }, 503);
    }
    if (rlCheck?.blocked) {
      return jsonResp(req, {
        success: false,
        error: `Trop de tentatives d'authentification invalides. Réessayez dans ${rlCheck.wait_seconds || 60}s.`
      }, 429);
    }

    // 1. Vérification de la clé API de l'établissement (SIL / SIH)
    const rawKey = (req.headers.get("x-facility-key") ||
      (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")).trim();
    if (!rawKey || rawKey.length < 16) {
      await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp(req, { success: false, error: "Clé API établissement manquante ou trop courte (X-Facility-Key)." }, 401);
    }

    const keyHash = await sha256Hex("PG_SIL_KEY_V13::" + rawKey);
    const { data: connector, error: connErr } = await admin
      .from("facility_api_connectors")
      .select("id, facility_id, facility_user_id, facility_name, auto_notify_patient, is_active")
      .eq("api_key_hash", keyHash)
      .eq("is_active", true)
      .maybeSingle();

    if (connErr || !connector) {
      await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp(req, { success: false, error: "Clé API établissement invalide ou révoquée." }, 403);
    }

    await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_mode: "reset" });

    // C1 : Rate-limit authentifié par établissement (max 120 résultats / 5 min)
    const { data: facRl } = await admin.rpc("server_check_rate_limit", {
      p_key: `lab_fac:${connector.facility_id}`,
      p_max: 120,
      p_window_seconds: 300,
      p_mode: "fail"
    });
    if (facRl?.blocked) {
      return jsonResp(req, { success: false, error: "Quota d'envoi SIL dépassé (max 120/5min). Réessayez dans un instant." }, 429);
    }

    // 2. Lecture bornée à 512 Ko & normalisation (JSON natif, FHIR R4 Bundle/DiagnosticReport ou HL7 v2)
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResp(req, { success: false, error: "Payload trop volumineux (limite 512 Ko)." }, 413);
    }
    const rawBodyText = await req.text();
    if (new TextEncoder().encode(rawBodyText).length > MAX_BODY_BYTES) {
      return jsonResp(req, { success: false, error: "Payload trop volumineux (limite 512 Ko)." }, 413);
    }

    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    let normalized: Record<string, unknown>;

    if (contentType.includes("text/plain") || contentType.includes("hl7")) {
      normalized = parseHL7Oru(rawBodyText);
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBodyText);
      } catch (_e) {
        return jsonResp(req, { success: false, error: "JSON invalide dans le corps de la requête." }, 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResp(req, { success: false, error: "Un objet JSON valide est requis." }, 400);
      }
      const json = parsed as Record<string, unknown>;
      if (json.resourceType === "DiagnosticReport" || json.resourceType === "Bundle") {
        normalized = parseFhirReport(json);
      } else if (typeof json.hl7_message === "string") {
        normalized = parseHL7Oru(json.hl7_message);
      } else {
        normalized = json;
      }
    }

    const patientCode = String(normalized.patient_code || "").trim().toUpperCase();
    const patientPhone = String(normalized.patient_phone || "").replace(/\D/g, "").replace(/^(00)?237/, "");

    if (!patientCode && patientPhone.length < 9) {
      return jsonResp(req, {
        success: false,
        error: "Identifiant patient obligatoire : fournissez `patient_code` (PG-PAT-...) ou `patient_phone` (9 chiffres)."
      }, 400);
    }

    const examName = String(normalized.exam_name || "Résultat d'Analyse Médicale").trim().slice(0, 200);
    const rawParams = Array.isArray(normalized.parameters) ? normalized.parameters : [];
    const parameters = rawParams.slice(0, 100).map((p: Record<string, unknown>) => ({
      name: String(p?.name || "Paramètre").trim().slice(0, 120),
      value: String(p?.value ?? "").trim().slice(0, 80),
      unit: String(p?.unit || "").trim().slice(0, 40),
      ref_range: String(p?.ref_range || "").trim().slice(0, 80),
      flag: computeClinicalFlag(p?.value, String(p?.ref_range || ""), p?.flag)
    }));

    const conclusion = String(normalized.conclusion || "").trim().slice(0, 2000);
    const validatorName = String(normalized.validator_name || "Biologiste / Médecin Validateur").trim().slice(0, 120);
    const nowIso = new Date().toISOString();

    const suppliedCode = String(normalized.order_code || "").trim();
    const orderCode = (suppliedCode && /^[A-Za-z0-9._-]{6,64}$/.test(suppliedCode))
      ? suppliedCode
      : `LAB-${new Date().getUTCFullYear()}-${randomHex(4)}`;

    const integrityHash = await sha256Hex(JSON.stringify({
      orderCode,
      facility: connector.facility_id,
      patient: patientCode || patientPhone,
      examName,
      parameters,
      conclusion,
      nowIso
    }));

    // 3. Publication TRANSACTIONNELLE unique via Postgres RPC (vérifie MINSANTE verified + facility_type DB)
    const { data: pubRes, error: pubErr } = await admin.rpc("server_publish_lab_result", {
      p_payload: {
        connector_id: connector.id,
        order_code: orderCode,
        patient_code: patientCode,
        patient_name: String(normalized.patient_name || "Patient").trim().slice(0, 120),
        patient_phone: patientPhone,
        exam_category: String(normalized.exam_category || "biochimie").slice(0, 60),
        exam_name: examName,
        parameters,
        conclusion,
        validator_name: validatorName,
        validator_license: String(normalized.validator_license || "").slice(0, 80),
        source_system: String(normalized.source_system || "sil_webhook").slice(0, 40),
        external_sample_id: String(normalized.external_sample_id || orderCode).slice(0, 80),
        integrity_hash: integrityHash
      }
    });

    if (pubErr) {
      console.error("[lab-results-webhook] RPC error:", pubErr.message);
      return jsonResp(req, { success: false, error: "Erreur lors de l'enregistrement transactionnel du résultat." }, 500);
    }

    if (!pubRes || !pubRes.ok) {
      const code = String(pubRes?.code || "ERROR");
      const status = code === "DUPLICATE_ORDER_CODE" ? 409 : (code === "FACILITY_NOT_VERIFIED" || code === "CONNECTOR_INACTIVE" ? 403 : 400);
      return jsonResp(req, { success: false, code, error: pubRes?.error || "Publication refusée." }, status);
    }

    // Réponse neutre sans oracle d'existence `patient_code` (C1)
    return jsonResp(req, {
      success: true,
      order_code: pubRes.order_code || orderCode,
      order_id: pubRes.order_id || null,
      integrity_hash: integrityHash,
      published_at: pubRes.published_at || nowIso
    }, 200);
  } catch (err: unknown) {
    console.error("[lab-results-webhook] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp(req, { success: false, error: "Erreur interne lors du traitement du résultat SIL/FHIR." }, 500);
  }
});
