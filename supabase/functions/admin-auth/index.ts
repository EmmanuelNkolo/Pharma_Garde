// ============================================================================
// Pharma-Garde v16.0 — Edge Function : Authentification Super-Admin Serveur
// ────────────────────────────────────────────────────────────────────────────
// Déplace 100 % de la vérification Super-Admin, de la gestion `platform_admins`
// et du journal `admin_audit_logs` côté serveur (zéro hash/mot de passe dans le JS client).
//
// Variables secrètes recommandées (Supabase Secrets) :
//   ADMIN_MASTER_CODE_HASH (optionnel : SHA-256 salé avec PG_CM_SUPERADMIN_V10::)
//   ADMIN_TOKEN_SECRET     (optionnel : secret HMAC, repli sur SUPABASE_SERVICE_ROLE_KEY)
// ============================================================================

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SALT = "PG_CM_SUPERADMIN_V10::";
const SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 heures
// v19.0 : Zéro hash bootstrap en dur dans le code source !
// Le code maître provient exclusivement des Secrets Supabase (`ADMIN_MASTER_CODE_HASH` ou `ADMIN_MASTER_CODE`)
// ou de la table sécurisée `public.platform_admins`.

// Rate-limiter anti-bruteforce côté serveur (par IP/email : 5 échecs → verrouillage 60s)
const loginAttempts = new Map<string, { fails: number; lockedUntil: number }>();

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

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(SALT + String(text || "").trim());
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signToken(payloadObj: Record<string, unknown>, secret: string): Promise<string> {
  const payloadB64 = btoa(JSON.stringify(payloadObj));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigHex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `PGADM.${payloadB64}.${sigHex}`;
}

async function verifyToken(token: string, secret: string): Promise<Record<string, unknown> | null> {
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
    const expectedHex = Array.from(new Uint8Array(expectedBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (!timingSafeEqual(expectedHex, sigHex)) return null;
    const payload = JSON.parse(atob(payloadB64));
    if (!payload || Number(payload.expiresAt || 0) < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const action = String(body?.action || "login");

    const sbUrl = Deno.env.get("SUPABASE_URL") || "";
    const sbServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const tokenSecret = (Deno.env.get("ADMIN_TOKEN_SECRET") || sbServiceKey || "").trim();
    if (!tokenSecret) {
      return new Response(JSON.stringify({ success: false, error: "Configuration serveur admin incomplète." }), {
        status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }
    const envHash = (Deno.env.get("ADMIN_MASTER_CODE_HASH") || "").replace(/^["']|["']$/g, "").trim();
    const envPlain = (Deno.env.get("ADMIN_MASTER_CODE") || "").replace(/^["']|["']$/g, "").trim();
    const masterHash = envHash || (envPlain ? await sha256Hex(envPlain) : "");

    const sb = (sbUrl && sbServiceKey) ? createClient(sbUrl, sbServiceKey) : null;

    if (action === "login") {
      const code = String(body?.code || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const space = String(body?.space || "client");
      const clientIp = (req.headers.get("x-forwarded-for") || req.headers.get("cf-connecting-ip") || "unknown").split(",")[0].trim();
      const rateKey = `${clientIp}::${email || "default"}`;
      const state = loginAttempts.get(rateKey);
      if (state && state.lockedUntil > Date.now()) {
        const waitSec = Math.ceil((state.lockedUntil - Date.now()) / 1000);
        return new Response(JSON.stringify({ success: false, error: `Trop de tentatives. Réessayez dans ${waitSec}s.` }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      if (!code) {
        return new Response(JSON.stringify({ success: false, error: "Code d'accès administrateur requis." }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const computedHash = await sha256Hex(code);
      let matched: Record<string, unknown> | null = null;

      // 1. Vérifier dans la table PostgreSQL `platform_admins`
      if (sb) {
        const { data: rows } = await sb
          .from("platform_admins")
          .select("id, user_id, email, full_name, role, is_active, access_code_hash")
          .eq("is_active", true);

        if (rows && rows.length > 0) {
          const byHash = rows.find((r: any) =>
            r.access_code_hash &&
            timingSafeEqual(String(r.access_code_hash), computedHash) &&
            (!email || String(r.email || "").toLowerCase() === email)
          );
          if (byHash) matched = byHash;
        }
      }

      // 2. Vérifier contre le secret Supabase `ADMIN_MASTER_CODE_HASH` / `ADMIN_MASTER_CODE` (jamais de hash en dur)
      if (!matched && masterHash && timingSafeEqual(computedHash, masterHash)) {
        matched = {
          id: "adm_founder",
          full_name: "Administrateur Principal (Fondateur)",
          email: email || "admin@pharmagarde.cm",
          role: "super_admin",
        };
      }

      if (!matched) {
        const nextFails = (state?.fails || 0) + 1;
        loginAttempts.set(rateKey, {
          fails: nextFails >= 5 ? 0 : nextFails,
          lockedUntil: nextFails >= 5 ? Date.now() + 60_000 : 0,
        });
        if (sb) {
          await sb.from("admin_audit_logs").insert([{
            admin_email: email || "unknown",
            space,
            action: "ADMIN_LOGIN_FAILED",
            details: `Tentative refusée depuis ${clientIp}`,
          }]).catch(() => {});
        }
        return new Response(JSON.stringify({ success: false, error: "Code ou identifiant Administrateur invalide." }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      loginAttempts.delete(rateKey);

      const now = Date.now();
      const sessionPayload = {
        id: String(matched.id || "adm_session"),
        full_name: String(matched.full_name || "Super Administrateur"),
        email: String(email || matched.email || "admin@pharmagarde.cm"),
        role: String(matched.role || "super_admin"),
        startedAt: now,
        expiresAt: now + SESSION_TTL_MS,
      };
      const token = await signToken(sessionPayload, tokenSecret);

      if (sb) {
        await sb.from("admin_audit_logs").insert([{
          admin_email: sessionPayload.email,
          space,
          action: "ADMIN_LOGIN_SERVER",
          details: `Authentification serveur vérifiée (${sessionPayload.role})`,
        }]).catch(() => {});
      }

      return new Response(JSON.stringify({
        success: true,
        token,
        admin: sessionPayload,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "verify_token") {
      const payload = await verifyToken(String(body?.token || ""), tokenSecret);
      return new Response(JSON.stringify({
        success: Boolean(payload),
        valid: Boolean(payload),
        admin: payload,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // Actions protégées par token signé Super-Admin
    const caller = await verifyToken(String(body?.token || ""), tokenSecret);
    if (!caller || caller.role !== "super_admin") {
      return new Response(JSON.stringify({ success: false, error: "Session Super-Administrateur requise." }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "list_admins" && sb) {
      const { data } = await sb
        .from("platform_admins")
        .select("id, full_name, email, role, is_active, created_at, added_by")
        .order("created_at", { ascending: true });
      return new Response(JSON.stringify({ success: true, admins: data || [] }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "add_admin" && sb) {
      const fullName = String(body?.full_name || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const role = body?.role === "moderator" ? "moderator" : "super_admin";
      const accessCode = String(body?.access_code || "").trim();
      if (!fullName || !email.includes("@") || accessCode.length < 8) {
        return new Response(JSON.stringify({ success: false, error: "Nom, email valide et code d'accès (8+ car.) requis." }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      const hash = await sha256Hex(accessCode);
      const { data, error } = await sb.from("platform_admins").upsert([{
        full_name: fullName,
        email,
        role,
        is_active: true,
        access_code_hash: hash,
        added_by: String(caller.email || "super_admin"),
      }], { onConflict: "email" }).select("id, full_name, email, role, is_active, created_at").single();
      if (error) throw error;

      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin"),
        action: "ADMIN_ADDED_SERVER",
        details: `${fullName} <${email}> (${role})`,
      }]).catch(() => {});

      return new Response(JSON.stringify({ success: true, admin: data }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "remove_admin" && sb) {
      const targetEmail = String(body?.email || "").trim().toLowerCase();
      if (!targetEmail) {
        return new Response(JSON.stringify({ success: false, error: "Email cible requis." }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      await sb.from("platform_admins").delete().eq("email", targetEmail);
      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin"),
        action: "ADMIN_REMOVED_SERVER",
        details: `Révocation de ${targetEmail}`,
      }]).catch(() => {});

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (action === "change_master_code" && sb) {
      const newCode = String(body?.new_code || "").trim();
      if (newCode.length < 8) {
        return new Response(JSON.stringify({ success: false, error: "Minimum 8 caractères requis." }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      const newHash = await sha256Hex(newCode);
      await sb.from("platform_admins").upsert([{
        email: String(caller.email || "admin@pharmagarde.cm"),
        full_name: String(caller.full_name || "Administrateur Principal"),
        role: "super_admin",
        is_active: true,
        access_code_hash: newHash,
        added_by: String(caller.email || "super_admin"),
      }], { onConflict: "email" });

      await sb.from("admin_audit_logs").insert([{
        admin_email: String(caller.email),
        space: String(body?.space || "admin"),
        action: "ADMIN_CODE_ROTATED_SERVER",
        details: "Empreinte SHA-256 mise à jour en base sécurisée",
      }]).catch(() => {});

      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // v17.0 — Tableau de Bord Revenus & KPIs NotchPay (lecture service_role sécurisée)
    if (action === "revenue_analytics" && sb) {
      const now = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;
      const startToday = new Date();
      startToday.setUTCHours(0, 0, 0, 0);
      const startTodayMs = startToday.getTime();
      const d7Ms = now - 7 * dayMs;
      const d30Ms = now - 30 * dayMs;
      const d30Iso = new Date(d30Ms).toISOString();

      const [payRes, subRes, reqRes, respRes, resvRes, remRes] = await Promise.all([
        sb.from("payments").select("reference, status, amount, operator, created_at, updated_at, metadata").order("created_at", { ascending: false }).limit(600),
        sb.from("subscriptions").select("id, subscriber_role, plan_id, plan_label, amount_fcfa, status, expires_at, created_at").order("created_at", { ascending: false }).limit(400),
        sb.from("requests").select("id, created_at, status").gte("created_at", d30Iso).limit(1000),
        sb.from("responses").select("id, request_id, created_at").gte("created_at", d30Iso).limit(1000),
        sb.from("reservations").select("id, status, created_at").gte("created_at", d30Iso).limit(500),
        sb.from("subscription_reminders_log").select("id, subscriber_role, reminder_type, message, created_at").order("created_at", { ascending: false }).limit(12),
      ]);

      const payments = payRes.data || [];
      const subs = subRes.data || [];
      const reqs = reqRes.data || [];
      const resps = respRes.data || [];
      const resvs = resvRes.data || [];
      const reminders = remRes.data || [];

      const isPaid = (st: unknown) => {
        const s = String(st || "").toLowerCase();
        return s === "successful" || s === "complete" || s === "completed" || s === "paid";
      };
      const isFailed = (st: unknown) => {
        const s = String(st || "").toLowerCase();
        return s === "failed" || s === "canceled" || s === "cancelled" || s === "expired";
      };
      const classifyPayment = (p: any): "subscription" | "doctor_consultation" | "client_pass_24h" => {
        const ref = String(p?.reference || "").toLowerCase();
        const meta = p?.metadata || {};
        const mRef = String(meta.merchant_reference || "").toLowerCase();
        const t = String(meta.type || "").toLowerCase();
        if (t === "subscription" || ref.startsWith("sub_") || mRef.startsWith("sub_")) return "subscription";
        if (
          t === "doctor_consultation" ||
          ref.startsWith("pg_doc_") ||
          mRef.startsWith("pg_doc_") ||
          ref.startsWith("consult_") ||
          mRef.startsWith("consult_") ||
          Number(p?.amount) === 2600
        ) {
          return "doctor_consultation";
        }
        return "client_pass_24h";
      };

      // Préparer les 14 jours glissants
      const dailyMap = new Map<string, { date: string; label: string; total: number; count: number }>();
      for (let i = 13; i >= 0; i--) {
        const dt = new Date(now - i * dayMs);
        const key = dt.toISOString().slice(0, 10);
        const label = `${String(dt.getUTCDate()).padStart(2, "0")}/${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
        dailyMap.set(key, { date: key, label, total: 0, count: 0 });
      }

      let totalAll = 0, total30d = 0, total7d = 0, totalToday = 0;
      let confirmedCount = 0, pendingCount = 0, failedCount = 0;
      const breakdown = {
        client_pass_24h: { amount: 0, count: 0 },
        doctor_consultation: { amount: 0, count: 0, platform_fee_est: 0 },
        subscription: { amount: 0, count: 0 },
      };

      for (const p of payments) {
        const amt = Math.max(0, Number(p.amount) || 0);
        const ts = new Date(p.created_at || p.updated_at || now).getTime();
        const kind = classifyPayment(p);

        if (isPaid(p.status)) {
          confirmedCount++;
          totalAll += amt;
          if (ts >= d30Ms) total30d += amt;
          if (ts >= d7Ms) total7d += amt;
          if (ts >= startTodayMs) totalToday += amt;

          breakdown[kind].amount += amt;
          breakdown[kind].count += 1;
          if (kind === "doctor_consultation") {
            breakdown.doctor_consultation.platform_fee_est += Number(p?.metadata?.platform_fee) || Math.min(amt, 100);
          }

          const dayKey = new Date(ts).toISOString().slice(0, 10);
          const bucket = dailyMap.get(dayKey);
          if (bucket) {
            bucket.total += amt;
            bucket.count += 1;
          }
        } else if (isFailed(p.status)) {
          failedCount++;
        } else {
          pendingCount++;
        }
      }

      const activeSubsByRole: Record<string, number> = {
        pharmacy: 0, doctor: 0, facility: 0, delegate: 0, wholesaler: 0, total_active: 0, expiring_7d: 0,
      };
      const in7d = now + 7 * dayMs;
      for (const s of subs) {
        const st = String(s.status || "").toLowerCase();
        const expMs = new Date(s.expires_at || 0).getTime();
        if ((st === "active" || st === "trial") && expMs > now) {
          const r = String(s.subscriber_role || "other");
          if (r in activeSubsByRole) activeSubsByRole[r]++;
          activeSubsByRole.total_active++;
          if (expMs <= in7d) activeSubsByRole.expiring_7d++;
        }
      }

      const answeredReqIds = new Set(resps.map((r: any) => r.request_id).filter(Boolean));
      const responseRatePct = reqs.length > 0 ? Math.round((answeredReqIds.size / reqs.length) * 100) : 0;

      const recentTransactions = payments.slice(0, 25).map((p: any) => {
        const meta = p.metadata || {};
        return {
          reference: p.reference,
          type: classifyPayment(p),
          amount: Number(p.amount) || 0,
          operator: p.operator || meta.channel || "XAF",
          phone: meta.phone || meta.customer?.phone || "—",
          status: p.status || "PENDING",
          created_at: p.created_at || p.updated_at,
        };
      });

      return new Response(JSON.stringify({
        success: true,
        generated_at: new Date().toISOString(),
        totals: {
          all_time: totalAll,
          last_30d: total30d,
          last_7d: total7d,
          today: totalToday,
          confirmed_count: confirmedCount,
          pending_count: pendingCount,
          failed_count: failedCount,
        },
        breakdown,
        daily_14d: Array.from(dailyMap.values()),
        active_subscriptions_by_role: activeSubsByRole,
        operations_30d: {
          requests_count: reqs.length,
          responses_count: resps.length,
          answered_requests_count: answeredReqIds.size,
          response_rate_pct: responseRatePct,
          reservations_count: resvs.length,
        },
        recent_transactions: recentTransactions,
        recent_reminders: reminders,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // v17.0 — Exécution manuelle du Cron Rappels Abonnements (J-7 / J-3 / J-1 / Expirations)
    if (action === "run_subscription_reminders" && sbUrl && sbServiceKey) {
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

      if (sb) {
        await sb.from("admin_audit_logs").insert([{
          admin_email: String(caller.email),
          space: String(body?.space || "admin"),
          action: "RUN_SUBSCRIPTION_REMINDERS",
          details: JSON.stringify(data?.stats || data),
        }]).catch(() => {});
      }

      return new Response(JSON.stringify({
        success: Boolean(data?.success),
        result: data,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ success: false, error: "Action non reconnue." }), {
      status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err: any) {
    return new Response(JSON.stringify({ success: false, error: err?.message || String(err) }), {
      status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
