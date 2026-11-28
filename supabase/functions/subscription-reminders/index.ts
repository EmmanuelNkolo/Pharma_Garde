// ============================================================================
// Pharma-Garde v20.0 — Edge Function : Cron Rappels Abonnements (Fail-Closed)
// ────────────────────────────────────────────────────────────────────────────
// Durcissement critique v20.0 :
//   • Fail-closed strict : même si `CRON_SECRET` est absent, exige impérativement
//     `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` (HTTP 401 sinon).
//   • Rejet strict de tout rôle inconnu (jamais de fallback silencieux sur `delegates`).
//   • Zéro interpolation `.or(...)` sur `subscriber_id`.
//   • Notifications actives : journalisation `subscription_reminders_log` +
//     Broadcast Realtime `pg_sub_alerts_<subscriber_id>` + email Resend optionnel
//     si `RESEND_API_KEY` est configuré dans Supabase Secrets.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeEq(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function sendOptionalEmail(resendKey: string, fromAddr: string, toEmail: string, subject: string, textBody: string): Promise<boolean> {
  if (!resendKey || !toEmail || !toEmail.includes("@")) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${resendKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromAddr,
        to: [toEmail],
        subject,
        text: textBody,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 405,
    });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const cronSecret = (Deno.env.get("CRON_SECRET") ?? "").replace(/^["']|["']$/g, "").trim();
    const resendKey = (Deno.env.get("RESEND_API_KEY") ?? "").replace(/^["']|["']$/g, "").trim();
    const emailFrom = (Deno.env.get("REMINDER_EMAIL_FROM") ?? "Pharma-Garde <noreply@pharmagarde.cm>").trim();

    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(JSON.stringify({ success: false, error: "Configuration serveur incomplète." }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 500,
      });
    }

    // Fail-closed strict : TOUJOURS exiger `service_role` ou `CRON_SECRET` valide
    const authHeader = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const cronHeader = (req.headers.get("x-cron-secret") || "").trim();
    const isServiceRole = safeEq(authHeader, supabaseServiceKey);
    const isValidCronSecret = Boolean(cronSecret) && (
      safeEq(authHeader, cronSecret) || safeEq(cronHeader, cronSecret)
    );

    if (!isServiceRole && !isValidCronSecret) {
      return new Response(JSON.stringify({ success: false, error: "Unauthorized cron trigger" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 401,
      });
    }

    const supabase = createClient(supabaseUrl, supabaseServiceKey);
    const now = new Date();
    const stats = {
      checked: 0,
      j7_sent: 0,
      j3_sent: 0,
      j1_sent: 0,
      expired_marked: 0,
      emails_sent: 0,
      skipped_invalid_role: 0,
    };

    const roleMap: Record<string, string> = {
      wholesaler: "wholesalers",
      pharmacy: "pharmacies",
      delegate: "delegates",
      doctor: "doctors",
      facility: "health_facilities",
    };

    const { data: activeSubs, error } = await supabase
      .from("subscriptions")
      .select("*")
      .in("status", ["active", "trial", "grace"]);

    if (error) throw error;

    const notifySubscriber = async (sub: any, reminderType: string, message: string) => {
      await supabase.from("subscription_reminders_log").insert({
        subscription_id: sub.id,
        subscriber_id: sub.subscriber_id,
        subscriber_role: sub.subscriber_role,
        reminder_type: reminderType,
        message,
      });

      // Notification Realtime directe vers la session active du professionnel (affiche Push/Toast)
      try {
        await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
          method: "POST",
          headers: {
            "apikey": supabaseServiceKey,
            "Authorization": `Bearer ${supabaseServiceKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messages: [{
              topic: `pg_sub_alerts_${sub.subscriber_id}`,
              event: "subscription_reminder",
              payload: {
                reminder_type: reminderType,
                role: sub.subscriber_role,
                message,
                expires_at: sub.expires_at,
                sent_at: now.toISOString(),
              }
            }]
          })
        });
      } catch { /* non bloquant */ }

      // Envoi email automatique si RESEND_API_KEY est configuré
      if (resendKey && sub.subscriber_email) {
        const subject = reminderType === "EXPIRED"
          ? "Pharma-Garde Pro : Votre abonnement est expiré"
          : `Pharma-Garde Pro : Rappel d'échéance (${reminderType})`;
        const sent = await sendOptionalEmail(resendKey, emailFrom, String(sub.subscriber_email), subject, message);
        if (sent) stats.emails_sent++;
      }
    };

    for (const sub of (activeSubs || [])) {
      stats.checked++;
      const roleKey = String(sub.subscriber_role || "");
      const roleTable = roleMap[roleKey];
      if (!roleTable) {
        stats.skipped_invalid_role++;
        console.error(`[subscription-reminders] Unknown subscriber_role skipped: ${roleKey}`);
        continue;
      }

      const exp = new Date(sub.expires_at);
      const diffMs = exp.getTime() - now.getTime();
      const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

      // 1. Abonnement expiré
      if (diffMs <= 0) {
        await supabase
          .from("subscriptions")
          .update({
            status: "expired",
            reminder_expired_sent: true,
            updated_at: now.toISOString(),
          })
          .eq("id", sub.id);

        const subIdStr = String(sub.subscriber_id || "");
        if (roleTable === "doctors" || roleTable === "health_facilities") {
          await supabase.from(roleTable).update({ subscription_status: "expired" }).eq("id", subIdStr);
          if (UUID_RE.test(subIdStr)) {
            await supabase.from(roleTable).update({ subscription_status: "expired" }).eq("user_id", subIdStr);
          }
        } else {
          await supabase.from(roleTable).update({ subscription_status: "expired" }).eq("id", sub.subscriber_id);
        }

        if (!sub.reminder_expired_sent) {
          await notifySubscriber(
            sub,
            "EXPIRED",
            `Votre abonnement Pharma-Garde Pro (${sub.plan_label || sub.plan_id}) est arrivé à expiration. Renouvelez-le en 1 clic par Mobile Money pour conserver tous vos accès.`
          );
        }
        stats.expired_marked++;
        continue;
      }

      // 2. Rappel J-1 (<= 1 jour restant)
      if (diffDays <= 1 && !sub.reminder_j1_sent) {
        await supabase
          .from("subscriptions")
          .update({ reminder_j1_sent: true, updated_at: now.toISOString() })
          .eq("id", sub.id);
        await notifySubscriber(
          sub,
          "J-1",
          `⚠️ Dernier jour : Votre abonnement Pharma-Garde Pro expire dans moins de 24h (${exp.toLocaleDateString("fr-FR")}). Pensez à le renouveler sans perte de jours.`
        );
        stats.j1_sent++;
      }
      // 3. Rappel J-3 (<= 3 jours restants)
      else if (diffDays <= 3 && !sub.reminder_j3_sent) {
        await supabase
          .from("subscriptions")
          .update({ reminder_j3_sent: true, updated_at: now.toISOString() })
          .eq("id", sub.id);
        await notifySubscriber(
          sub,
          "J-3",
          `⏳ Votre abonnement Pharma-Garde Pro expire dans ${diffDays} jours (${exp.toLocaleDateString("fr-FR")}).`
        );
        stats.j3_sent++;
      }
      // 4. Rappel J-7 (<= 7 jours restants)
      else if (diffDays <= 7 && !sub.reminder_j7_sent) {
        await supabase
          .from("subscriptions")
          .update({ reminder_j7_sent: true, updated_at: now.toISOString() })
          .eq("id", sub.id);
        await notifySubscriber(
          sub,
          "J-7",
          `📅 Rappel : Votre abonnement Pharma-Garde Pro arrive à échéance dans ${diffDays} jours.`
        );
        stats.j7_sent++;
      }
    }

    return new Response(JSON.stringify({
      success: true,
      timestamp: now.toISOString(),
      stats
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });
  } catch (error: unknown) {
    console.error("[subscription-reminders] Error:", error instanceof Error ? error.message : String(error));
    return new Response(JSON.stringify({
      success: false,
      error: "Internal Server Error"
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
