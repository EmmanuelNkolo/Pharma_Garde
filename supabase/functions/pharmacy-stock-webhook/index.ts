/**
 * Pharma-Garde v33.0 — Supabase Edge Function : Webhook PUSH Stock Officine
 * ─────────────────────────────────────────────────────────────────────────
 * Permet au connecteur local d'officine (`pharmagarde-connector-daemon.js`) ou
 * à un logiciel de gestion (WinPharma, LGPI, Pharmagest, SmartPharma) de
 * pousser directement le stock en HTTPS toutes les 5 à 15 minutes vers
 * `public.pharmacy_stock`, SANS qu'un onglet navigateur reste ouvert.
 *
 * Sécurité :
 *   • Authentification par clé d'officine `X-Pharmacy-Key` (ou Bearer) hachée
 *     en SHA-256 (`PG_PHARM_KEY_V33::`) et vérifiée dans `pharmacy_private`.
 *   • Rate-limiting persistant IP anti-bruteforce + quota par officine (60/h).
 *   • Taille maximale du corps bornée à 512 Ko, 1 à 500 articles par lot.
 *   • Enregistrement transactionnel via `server_push_pharmacy_stock` (service_role).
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
  const extra = (Deno.env.get("ALLOWED_ORIGINS") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  const isPreview = /^https:\/\/pharma-garde-[a-z0-9-]+\.vercel\.app$/i.test(origin);
  const allowOrigin = (origin && (allowed.has(origin) || isLocal || isPreview)) ? origin : DEFAULT_ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-pharmacy-key",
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

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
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
    const sbUrl = Deno.env.get("SUPABASE_URL") || "";
    const sbKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!sbUrl || !sbKey) {
      return jsonResp(req, { success: false, error: "Configuration serveur Supabase incomplète." }, 500);
    }
    const admin = createClient(sbUrl, sbKey);

    // 1. Rate-limit anti-bruteforce IP (fail-closed)
    const clientIp = getClientIp(req);
    const ipRateKey = `pharm_stock_ip:${clientIp}`;
    const { data: rlCheck, error: rlErr } = await admin.rpc("server_check_rate_limit", {
      p_key: ipRateKey,
      p_max: 20,
      p_window_seconds: 300,
      p_mode: "check",
    });
    if (rlErr) {
      return jsonResp(req, { success: false, error: "Service de contrôle temporairement indisponible." }, 503);
    }
    if (rlCheck?.blocked) {
      return jsonResp(req, {
        success: false,
        error: `Trop de tentatives invalides. Réessayez dans ${rlCheck.wait_seconds || 60}s.`,
      }, 429);
    }

    // 2. Authentification de l'officine via X-Pharmacy-Key (SHA-256)
    const rawKey = (req.headers.get("x-pharmacy-key") ||
      (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "")).trim();
    if (!rawKey || rawKey.length < 16) {
      await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp(req, { success: false, error: "Clé connecteur officine manquante ou trop courte (X-Pharmacy-Key)." }, 401);
    }

    const keyHash = await sha256Hex("PG_PHARM_KEY_V33::" + rawKey);
    const { data: privRow, error: privErr } = await admin
      .from("pharmacy_private")
      .select("pharmacy_id, is_active")
      .eq("connector_key_hash", keyHash)
      .eq("is_active", true)
      .maybeSingle();

    if (privErr || !privRow?.pharmacy_id) {
      await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_max: 20, p_window_seconds: 300, p_mode: "fail" });
      return jsonResp(req, { success: false, error: "Clé connecteur officine invalide ou révoquée." }, 403);
    }

    await admin.rpc("server_check_rate_limit", { p_key: ipRateKey, p_mode: "reset" });

    // 3. Quota par officine (max 60 envois / heure)
    const { data: phRl } = await admin.rpc("server_check_rate_limit", {
      p_key: `pharm_stock_push:${privRow.pharmacy_id}`,
      p_max: 60,
      p_window_seconds: 3600,
      p_mode: "fail",
    });
    if (phRl?.blocked) {
      return jsonResp(req, { success: false, error: "Quota de synchronisation dépassé (max 60 envois/heure)." }, 429);
    }

    // 4. Lecture bornée à 512 Ko & validation JSON
    const contentLen = Number(req.headers.get("content-length") || 0);
    if (contentLen > MAX_BODY_BYTES) {
      return jsonResp(req, { success: false, error: "Corps de requête trop volumineux (limite 512 Ko)." }, 413);
    }
    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return jsonResp(req, { success: false, error: "Corps de requête trop volumineux (limite 512 Ko)." }, 413);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResp(req, { success: false, error: "Corps JSON invalide." }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonResp(req, { success: false, error: "Objet JSON { items: [...] } requis." }, 400);
    }

    const payload = parsed as Record<string, unknown>;
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (items.length === 0 || items.length > 500) {
      return jsonResp(req, { success: false, error: "Fournissez entre 1 et 500 articles dans `items`." }, 400);
    }

    const source = String(payload.source || "daemon_push").trim().slice(0, 40) || "daemon_push";

    // 5. Enregistrement transactionnel dans `pharmacy_stock` + horodatage `pharmacy_private`
    const { data: pushRes, error: pushErr } = await admin.rpc("server_push_pharmacy_stock", {
      p_pharmacy_id: privRow.pharmacy_id,
      p_items: items,
      p_source: source,
    });
    if (pushErr || !pushRes?.ok) {
      console.error("[pharmacy-stock-webhook] RPC error:", pushErr?.message || pushRes?.error);
      return jsonResp(req, { success: false, error: pushRes?.error || "Échec de l'enregistrement du stock." }, 500);
    }

    return jsonResp(req, {
      success: true,
      synced: Number(pushRes.synced || 0),
      ruptures: Number(pushRes.ruptures || 0),
      synced_at: pushRes.synced_at || new Date().toISOString(),
    }, 200);
  } catch (err: unknown) {
    console.error("[pharmacy-stock-webhook] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp(req, { success: false, error: "Erreur interne du connecteur stock." }, 500);
  }
});
