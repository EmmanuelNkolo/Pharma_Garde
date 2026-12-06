// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Authentification Super-Admin Serveur
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • Identifiant email + code obligatoires (zéro connexion par code seul)
//   • PBKDF2-SHA256 (100 000 itérations + sel aléatoire par secret) avec migration
//     transparente depuis les anciens hashes SHA-256
//   • Rate-limiting persistant Postgres indexé UNIQUEMENT sur l'IP (impossible à
//     contourner en variant l'email ou entre cold starts)
//   • Encodage UTF-8 Base64URL sûr (zéro plantage `btoa` hors Latin-1)
//   • Sessions réellement révocables (`jti` + `action: "logout"` + `min_token_iat`)
//   • `change_master_code` révoque le code d'environnement ET toutes les sessions
//   • Email d'audit canonique (issu de la base / fondateur, jamais falsifiable)
//   • `revenue_analytics` via agrégation SQL exacte `server_get_revenue_analytics`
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

let activeCorsHeaders: Record<string, string> = getCorsHeaders();

const LEGACY_SALT = "PG_CM_SUPERADMIN_V10::";
const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 heures
const PBKDF2_ITERATIONS = 100_000;

function jsonResp(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...activeCorsHeaders, "Content-Type": "application/json" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const s1 = String(a || "");
  const s2 = String(b || "");
  if (s1.length !== s2.length || s1.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) {
    diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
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

async function legacySha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(LEGACY_SALT + String(text || "").trim());
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(buf));
}

async function hashCodePBKDF2(code: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(code || "").trim()),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    baseKey,
    256
  );
  return `pbkdf2_v1$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(derived))}`;
}

async function verifyStoredHash(code: string, storedHash: string): Promise<{ ok: boolean; needsUpgrade: boolean }> {
  const cleanStored = String(storedHash || "").trim();
  if (!cleanStored) return { ok: false, needsUpgrade: false };

  if (cleanStored.startsWith("pbkdf2_v1$")) {
    const parts = cleanStored.split("$");
    if (parts.length !== 3 || parts[1].length !== 32 || parts[2].length !== 64) {
      return { ok: false, needsUpgrade: false };
    }
    const salt = hexToBytes(parts[1]);
    const baseKey = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(String(code || "").trim()),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );
    const derived = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
      baseKey,
      256
    );
    const computedHex = bytesToHex(new Uint8Array(derived));
    return { ok: timingSafeEqual(computedHex, parts[2]), needsUpgrade: false };
  }

  // Rétrocompatibilité temporaire avec anciens hashes SHA-256 → déclenche migration PBKDF2 immédiate
  const legacy = await legacySha256Hex(code);
  return { ok: timingSafeEqual(legacy, cleanStored), needsUpgrade: true };
}

async function signToken(payloadObj: Record<string, unknown>, secret: string): Promise<string> {
  const payloadB64 = utf8ToBase64Url(JSON.stringify(payloadObj));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigHex = bytesToHex(new Uint8Array(sigBuf));
  return `PGADM.${payloadB64}.${sigHex}`;
}

async function verifyToken(token: string, secret: string, sb: any): Promise<Record<string, unknown> | null> {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || parts[0] !== "PGADM") return null;
    const [, payloadB64, sigHex] = parts;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const expectedBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
    const expectedHex = bytesToHex(new Uint8Array(expectedBuf));
    if (!timingSafeEqual(expectedHex, sigHex)) return null;
    const payload = JSON.parse(base64UrlToUtf8(payloadB64));
    if (!payload || Number(payload.expiresAt || 0) < Date.now()) return null;

    // Vérifier révocation individuelle (`jti`) et révocation globale (`min_token_iat`)
    if (sb) {
      const { data: state } = await sb.rpc("server_admin_security_state", {
        p_action: "get_state",
        p_jti: String(payload.jti || "")
      });
      if (state?.jti_revoked) return null;
      const minIat = Number(state?.min_token_iat || 0);
      const tokenIat = Number(payload.startedAt || payload.iat || 0);
      if (minIat > 0 && tokenIat < minIat) return null;
    }

    return payload;
  } catch {
    return null;
  }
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
    const body = await req.json();
    const action = String(body?.action || "login");

    const sbUrl = Deno.env.get("SUPABASE_URL") || "";
    const sbServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const tokenSecret = (Deno.env.get("ADMIN_TOKEN_SECRET") || sbServiceKey || "").trim();
    if (!tokenSecret || !sbUrl || !sbServiceKey) {
      return jsonResp({ success: false, error: "Configuration serveur admin incomplète." }, 500);
    }

    const sb = createClient(sbUrl, sbServiceKey);
    const founderEmail = (Deno.env.get("ADMIN_FOUNDER_EMAIL") || "admin@pharmagarde.cm").replace(/^["']|["']$/g, "").trim().toLowerCase();
    const envHash = (Deno.env.get("ADMIN_MASTER_CODE_HASH") || "").replace(/^["']|["']$/g, "").trim();
    const envPlain = (Deno.env.get("ADMIN_MASTER_CODE") || "").replace(/^["']|["']$/g, "").trim();

    if (action === "login") {
      const code = String(body?.code || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const space = String(body?.space || "client").slice(0, 40);
      const clientIp = (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for") || "unknown").split(",")[0].trim();
      const rateKey = `admin_ip:${clientIp}`;

      // 1. Rate-limiting persistant Postgres indexé UNIQUEMENT sur l'IP (impossible à contourner en changeant d'email)
      const { data: rlCheck } = await sb.rpc("server_check_rate_limit", {
        p_key: rateKey,
        p_max: 5,
        p_window_seconds: 300,
        p_mode: "check"
      });
      if (rlCheck?.blocked) {
        return jsonResp({
          success: false,
          error: `Trop de tentatives depuis cette adresse. Réessayez dans ${rlCheck.wait_seconds || 60}s.`
        }, 429);
      }

      // 2. Identifiant email ET code obligatoires
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !code) {
        return jsonResp({ success: false, error: "Email administrateur valide et code d'accès requis." }, 400);
      }

      let matched: { id: string; full_name: string; email: string; role: string } | null = null;

      // 3. Recherche exacte dans `platform_admins` par email canonique
      const { data: adminRow } = await sb
        .from("platform_admins")
        .select("id, user_id, email, full_name, role, is_active, access_code_hash")
        .eq("email", email)
        .eq("is_active", true)
        .maybeSingle();

      if (adminRow && adminRow.access_code_hash) {
        const res = await verifyStoredHash(code, String(adminRow.access_code_hash));
        if (res.ok) {
          matched = {
            id: String(adminRow.id),
            full_name: String(adminRow.full_name || "Super Administrateur"),
            email: String(adminRow.email).toLowerCase(),
            role: String(adminRow.role || "super_admin"),
          };
          if (res.needsUpgrade) {
            const upgraded = await hashCodePBKDF2(code);
            await sb.from("platform_admins").update({ access_code_hash: upgraded }).eq("id", adminRow.id);
          }
        }
      }

      // 4. Vérification du compte fondateur (code tourné en DB ou secret env si non révoqué)
      if (!matched && email === founderEmail) {
        const { data: secState } = await sb.rpc("server_admin_security_state", { p_action: "get_state" });
        const envRevoked = Boolean(secState?.override_env_master);

        if (secState?.master_code_hash) {
          const checkDb = await verifyStoredHash(code, String(secState.master_code_hash));
          if (checkDb.ok) {
            matched = {
              id: "adm_founder",
              full_name: "Administrateur Principal (Fondateur)",
              email: founderEmail,
              role: "super_admin",
            };
          }
        } else if (!envRevoked) {
          let envOk = false;
          if (envHash) {
            envOk = (await verifyStoredHash(code, envHash)).ok;
          } else if (envPlain) {
            envOk = timingSafeEqual(code, envPlain);
          }
          if (envOk) {
            matched = {
              id: "adm_founder",
              full_name: "Administrateur Principal (Fondateur)",
              email: founderEmail,
              role: "super_admin",
            };
          }
        }
      }

      if (!matched) {
        await sb.rpc("server_check_rate_limit", {
          p_key: rateKey,
          p_max: 5,
          p_window_seconds: 300,
          p_mode: "fail"
        });
        await sb.from("admin_audit_logs").insert([{
          admin_email: "unauthenticated",
          space,
          action: "ADMIN_LOGIN_FAILED",
          details: `Tentative refusée depuis IP ${clientIp}`,
        }]);
        return jsonResp({ success: false, error: "Identifiant ou code Administrateur invalide." }, 401);
      }

      await sb.rpc("server_check_rate_limit", { p_key: rateKey, p_mode: "reset" });

      const now = Date.now();
      const sessionPayload = {
        jti: crypto.randomUUID(),
        id: matched.id,
        full_name: matched.full_name,
        email: matched.email,
        role: matched.role,
        iat: now,
        startedAt: now,
        expiresAt: now + SESSION_TTL_MS,
      };
      const token = await signToken(sessionPayload, tokenSecret);

      await sb.from("admin_audit_logs").insert([{
        admin_email: sessionPayload.email,
        space,
        action: "ADMIN_LOGIN_SERVER",
        details: `Authentification serveur vérifiée (${sessionPayload.role})`,
      }]);

      return jsonResp({
        success: true,
        token,
        admin: sessionPayload,
      }, 200);
    }

    if (action === "verify_token") {
      const payload = await verifyToken(String(body?.token || ""), tokenSecret, sb);
      return jsonResp({
        success: Boolean(payload),
        valid: Boolean(payload),
        admin: payload,
      }, 200);
    }

    if (action === "logout") {
      const payload = await verifyToken(String(body?.token || ""), tokenSecret, sb);
      if (payload && payload.jti) {
        await sb.rpc("server_admin_security_state", {
          p_action: "revoke_jti",
          p_jti: String(payload.jti),
          p_expires_at: new Date(Number(payload.expiresAt || Date.now() + SESSION_TTL_MS)).toISOString()
        });
        await sb.from("admin_audit_logs").insert([{
          admin_email: String(payload.email || "admin"),
          space: String(body?.space || "admin").slice(0, 40),
          action: "ADMIN_LOGOUT_REVOKED",
          details: "Session révoquée côté serveur",
        }]);
      }
      return jsonResp({ success: true }, 200);
    }

    // Actions protégées par token signé Administrateur vérifié & non révoqué
    const caller = await verifyToken(String(body?.token || ""), tokenSecret, sb);
    if (!caller || (caller.role !== "super_admin" && caller.role !== "moderator")) {
      return jsonResp({ success: false, error: "Session Administrateur valide requise." }, 401);
    }

    const isSuperAdmin = caller.role === "super_admin";

    // ── Actions d'administration & modération serveur (v27.0) ────────────────
    if (action === "overview_kpis") {
      const countOf = async (table: string, filterCol?: string, filterVal?: unknown) => {
        let q = sb.from(table).select("id", { count: "exact", head: true });
        if (filterCol !== undefined) q = q.eq(filterCol, filterVal);
        const { count, error } = await q;
        return error ? 0 : (count ?? 0);
      };
      const [
        pharmacies,
        pharmacies_guard,
        requests,
        responses,
        reservations,
        doctors,
        facilities,
        delegates,
        wholesalers,
        wholesaler_orders,
        facility_bookings,
        active_stock_alerts,
        admins_active,
      ] = await Promise.all([
        countOf("pharmacies"),
        countOf("pharmacies", "is_on_duty", true),
        countOf("requests"),
        countOf("responses"),
        countOf("reservations"),
        countOf("doctors"),
        countOf("health_facilities"),
        countOf("delegates"),
        countOf("wholesalers"),
        countOf("wholesaler_orders"),
        countOf("facility_bookings"),
        countOf("stock_alerts", "is_resolved", false),
        countOf("platform_admins", "is_active", true),
      ]);
      return jsonResp({
        success: true,
        kpis: {
          pharmacies,
          pharmacies_guard,
          requests,
          responses,
          reservations,
          doctors,
          facilities,
          delegates,
          wholesalers,
          wholesaler_orders,
          facility_bookings,
          active_stock_alerts,
          admins_active,
        },
      }, 200);
    }

    if (action === "list_actors") {
      const [ph, doc, fac, del, ws] = await Promise.all([
        sb.from("pharmacies")
          .select("id, name, city, quarter, license_number, phone, status, is_open, is_on_duty, lat, lng, verification_status, subscription_status, subscription_expires_at, created_at")
          .order("created_at", { ascending: false })
          .limit(100),
        sb.from("doctors")
          .select("id, title, full_name, specialty, onmc_number, city, phone, verification_status, subscription_status, subscription_expires_at, created_at")
          .order("created_at", { ascending: false })
          .limit(100),
        sb.from("health_facilities")
          .select("id, name, facility_type, license_number, city, quarter, phone, verification_status, subscription_status, subscription_expires_at, created_at")
          .order("created_at", { ascending: false })
          .limit(100),
        sb.from("delegates")
          .select("id, first_name, last_name, pro_card_number, city, phone, is_verified, verification_status, subscription_status, subscription_expires_at, created_at")
          .order("created_at", { ascending: false })
          .limit(100),
        sb.from("wholesalers")
          .select("id, company_name, city, quarter, license_number, phone, is_verified, verification_status, subscription_status, subscription_expires_at, created_at")
          .order("created_at", { ascending: false })
          .limit(100),
      ]);
      return jsonResp({
        success: true,
        actors: {
          pharmacies: ph.data || [],
          doctors: doc.data || [],
          facilities: fac.data || [],
          delegates: del.data || [],
          wholesalers: ws.data || [],
        },
      }, 200);
    }

    if (action === "verify_actor") {
      const role = String(body?.role || "").trim().toLowerCase();
      const actorId = String(body?.id || "").trim();
      const newStatus = String(body?.status || "").trim().toLowerCase();
      const actorName = String(body?.name || actorId).slice(0, 120);
      const tableMap: Record<string, string> = {
        pharmacy: "pharmacies",
        doctor: "doctors",
        facility: "health_facilities",
        delegate: "delegates",
        wholesaler: "wholesalers",
      };
      if (!tableMap[role] || !actorId || !["verified", "pending", "rejected"].includes(newStatus)) {
        return jsonResp({ success: false, error: "Paramètres de vérification invalides." }, 400);
      }
      const patch: Record<string, unknown> = {
        verification_status: newStatus,
        verified_at: newStatus === "verified" ? new Date().toISOString() : null,
        verified_by: String(caller.email),
      };
      if (role === "delegate" || role === "wholesaler") {
        patch.is_verified = newStatus === "verified";
      }
      const { data: updated, error } = await sb
        .from(tableMap[role])
        .update(patch)
        .eq("id", actorId)
        .select("id, verification_status")
        .maybeSingle();
      if (error) {
        return jsonResp({ success: false, error: "Mise à jour vérification refusée : " + error.message }, 500);
      }
      if (!updated) {
        return jsonResp({ success: false, error: "Acteur introuvable en base." }, 404);
      }
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ONCP_ONMC_VERIFICATION",
        details: `${role} ${actorName} (${actorId}) -> ${newStatus}`,
      }]);
      return jsonResp({ success: true, actor: updated }, 200);
    }

    if (action === "moderate_pharmacy") {
      const pid = String(body?.pharmacy_id || "").trim();
      const st = String(body?.status || "").trim().toLowerCase();
      if (!pid || !["open", "guard", "closed"].includes(st)) {
        return jsonResp({ success: false, error: "Identifiant officine ou statut invalide (open/guard/closed)." }, 400);
      }
      const { data: updated, error } = await sb
        .from("pharmacies")
        .update({ status: st, is_open: st !== "closed", is_on_duty: st === "guard" })
        .eq("id", pid)
        .select("id, name, status, is_open, is_on_duty")
        .maybeSingle();
      if (error) {
        return jsonResp({ success: false, error: "Erreur mise à jour officine : " + error.message }, 500);
      }
      if (!updated) {
        return jsonResp({ success: false, error: "Officine introuvable." }, 404);
      }
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_PHARMACY_STATUS",
        details: `${updated.name || pid} (${pid}) -> ${st}`,
      }]);
      return jsonResp({ success: true, pharmacy: updated }, 200);
    }

    if (action === "list_audit_logs") {
      const limit = Math.min(Math.max(Number(body?.limit) || 100, 10), 200);
      const { data, error } = await sb
        .from("admin_audit_logs")
        .select("id, admin_email, space, action, details, created_at")
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) {
        return jsonResp({ success: false, error: "Impossible de charger le journal d'audit." }, 500);
      }
      return jsonResp({ success: true, logs: data || [] }, 200);
    }

    if (action === "list_support_tickets") {
      const limit = Math.min(Math.max(Number(body?.limit) || 80, 10), 200);
      const { data, error } = await sb
        .from("support_tickets")
        .select("id, ticket_code, actor_role, actor_name, contact_info, category, subject, description, status, admin_reply, replied_by, resolved_at, created_at, updated_at")
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) {
        return jsonResp({ success: false, error: "Impossible de charger les tickets support : " + error.message }, 500);
      }
      return jsonResp({ success: true, tickets: data || [] }, 200);
    }

    if (action === "reply_support_ticket") {
      const ticketId = String(body?.ticket_id || "").trim();
      const reply = String(body?.admin_reply || "").trim().slice(0, 2000);
      const status = String(body?.status || "resolved").trim().toLowerCase();
      if (!ticketId || !["open", "in_progress", "resolved", "closed"].includes(status)) {
        return jsonResp({ success: false, error: "Identifiant de ticket ou statut invalide." }, 400);
      }
      const patch: Record<string, unknown> = {
        status,
        replied_by: String(caller.email),
        updated_at: new Date().toISOString(),
      };
      if (reply) patch.admin_reply = reply;
      if (status === "resolved" || status === "closed") patch.resolved_at = new Date().toISOString();
      const { data: updated, error } = await sb
        .from("support_tickets")
        .update(patch)
        .eq("id", ticketId)
        .select("id, ticket_code, status, admin_reply, resolved_at")
        .maybeSingle();
      if (error || !updated) {
        return jsonResp({ success: false, error: "Échec mise à jour du ticket : " + (error?.message || "introuvable") }, 500);
      }
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_SUPPORT_TICKET",
        details: `${updated.ticket_code} -> ${status}`,
      }]);
      return jsonResp({ success: true, ticket: updated }, 200);
    }

    // Actions réservées strictement au rôle `super_admin`
    if (!isSuperAdmin) {
      return jsonResp({ success: false, error: "Privilège Super-Administrateur requis pour cette action." }, 403);
    }

    if (action === "grant_subscription") {
      const role = String(body?.role || "").trim().toLowerCase();
      const actorId = String(body?.actor_id || "").trim();
      const days = Math.min(Math.max(Number(body?.days) || 365, 1), 730);
      const plan = days >= 300 ? "annual" : (days >= 80 ? "quarterly" : "monthly");
      const tableMap: Record<string, string> = {
        pharmacy: "pharmacies",
        doctor: "doctors",
        facility: "health_facilities",
        delegate: "delegates",
        wholesaler: "wholesalers",
      };
      if (!tableMap[role] || !actorId) {
        return jsonResp({ success: false, error: "Rôle et identifiant du compte cible requis." }, 400);
      }
      const expiresIso = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
      const { data: updated, error } = await sb
        .from(tableMap[role])
        .update({
          subscription_status: "active",
          subscription_plan: plan,
          subscription_expires_at: expiresIso,
        })
        .eq("id", actorId)
        .select("id, subscription_status, subscription_plan, subscription_expires_at")
        .maybeSingle();
      if (error) {
        return jsonResp({ success: false, error: "Erreur attribution licence : " + error.message }, 500);
      }
      if (!updated) {
        return jsonResp({ success: false, error: "Compte cible introuvable." }, 404);
      }
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_GRANT_SUBSCRIPTION",
        details: `${role} ${actorId} -> ${plan} (+${days}j jusqu'au ${expiresIso.slice(0, 10)})`,
      }]);
      return jsonResp({ success: true, subscription: updated }, 200);
    }

    if (action === "list_admins") {
      const { data } = await sb
        .from("platform_admins")
        .select("id, full_name, email, role, is_active, created_at, added_by")
        .order("created_at", { ascending: true });
      return jsonResp({ success: true, admins: data || [] }, 200);
    }

    if (action === "add_admin") {
      const fullName = String(body?.full_name || "").trim().slice(0, 120);
      const email = String(body?.email || "").trim().toLowerCase();
      const role = body?.role === "moderator" ? "moderator" : "super_admin";
      const accessCode = String(body?.access_code || "").trim();
      if (!fullName || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || accessCode.length < 10) {
        return jsonResp({ success: false, error: "Nom, email valide et code d'accès (10+ car.) requis." }, 400);
      }
      const hash = await hashCodePBKDF2(accessCode);
      const { data, error } = await sb.from("platform_admins").upsert([{
        full_name: fullName,
        email,
        role,
        is_active: true,
        access_code_hash: hash,
        added_by: String(caller.email),
      }], { onConflict: "email" }).select("id, full_name, email, role, is_active, created_at").single();
      if (error) throw error;

      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_ADDED_SERVER",
        details: `${fullName} <${email}> (${role})`,
      }]);

      return jsonResp({ success: true, admin: data }, 200);
    }

    if (action === "remove_admin") {
      const targetEmail = String(body?.email || "").trim().toLowerCase();
      if (!targetEmail || targetEmail === founderEmail) {
        return jsonResp({ success: false, error: "Email cible invalide ou protégé." }, 400);
      }
      await sb.from("platform_admins").delete().eq("email", targetEmail);
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_REMOVED_SERVER",
        details: `Révocation de ${targetEmail}`,
      }]);

      return jsonResp({ success: true }, 200);
    }

    if (action === "change_master_code") {
      const newCode = String(body?.new_code || "").trim();
      if (newCode.length < 10) {
        return jsonResp({ success: false, error: "Minimum 10 caractères requis pour le nouveau code maître." }, 400);
      }
      const newHash = await hashCodePBKDF2(newCode);

      // Révoquer définitivement le code d'environnement ET toutes les anciennes sessions
      await sb.rpc("server_admin_security_state", {
        p_action: "rotate_master",
        p_hash: newHash
      });

      await sb.from("platform_admins").upsert([{
        email: String(caller.email),
        full_name: String(caller.full_name || "Administrateur Principal"),
        role: "super_admin",
        is_active: true,
        access_code_hash: newHash,
        added_by: String(caller.email),
      }], { onConflict: "email" });

      // Émettre un nouveau token valide post-rotation pour la session en cours
      const now = Date.now() + 10;
      const rotatedPayload = {
        jti: crypto.randomUUID(),
        id: String(caller.id),
        full_name: String(caller.full_name),
        email: String(caller.email),
        role: String(caller.role),
        iat: now,
        startedAt: now,
        expiresAt: now + SESSION_TTL_MS,
      };
      const rotatedToken = await signToken(rotatedPayload, tokenSecret);

      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "ADMIN_CODE_ROTATED_PBKDF2",
        details: "Code maître migré en PBKDF2, secret env désactivé et anciennes sessions révoquées",
      }]);

      return jsonResp({ success: true, token: rotatedToken, admin: rotatedPayload }, 200);
    }

    // Agrégations SQL exactes (zéro troncature 600/400, classification stricte sans amount=2600)
    if (action === "revenue_analytics") {
      const { data, error } = await sb.rpc("server_get_revenue_analytics");
      if (error || !data) {
        console.error("[admin-auth] revenue_analytics RPC error:", error?.message);
        return jsonResp({ success: false, error: "Impossible de calculer les statistiques financières." }, 500);
      }
      return jsonResp(data as Record<string, unknown>, 200);
    }

    if (action === "run_subscription_reminders") {
      const cronSecret = (Deno.env.get("CRON_SECRET") || "").replace(/^["']|["']$/g, "").trim();
      const headers: Record<string, string> = {
        "Authorization": `Bearer ${sbServiceKey}`,
        "Content-Type": "application/json",
      };
      if (cronSecret) headers["x-cron-secret"] = cronSecret;

      const res = await fetch(`${sbUrl}/functions/v1/subscription-reminders`, {
        method: "POST",
        headers,
        body: JSON.stringify({ trigger: "super_admin_manual", actor: caller.email }),
      });
      const data = await res.json().catch(() => ({ success: false, error: "Invalid response" }));

      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin").slice(0, 40),
        action: "RUN_SUBSCRIPTION_REMINDERS",
        details: JSON.stringify(data?.stats || data),
      }]);

      return jsonResp({
        success: Boolean(data?.success),
        result: data,
      }, res.ok ? 200 : 502);
    }

    return jsonResp({ success: false, error: "Action non reconnue." }, 400);
  } catch (err: unknown) {
    console.error("[admin-auth] Unhandled error:", err instanceof Error ? err.message : String(err));
    return jsonResp({ success: false, error: "Erreur interne du service administrateur." }, 500);
  }
});
