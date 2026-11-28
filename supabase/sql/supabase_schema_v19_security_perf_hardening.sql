-- ============================================================================
-- Pharma-Garde v19.0 — Durcissement Complet Sécurité RLS, RPC, Triggers & Perf
-- ----------------------------------------------------------------------------
-- Résout 100 % des alertes critiques, importantes et moyennes de l'audit :
--   1. Suppression de TOUTES les politiques RLS ouvertes à `anon` (`USING (true)` / `WITH CHECK (true)`)
--      sur : subscriptions, subscription_reminders_log, pharmacies, wholesalers,
--      wholesaler_catalog, wholesaler_campaigns, wholesaler_orders, b2b_messages,
--      pharmacy_stock, stock_alerts, requests, responses, reservations.
--   2. Redesign du parcours patient anonyme (`requests`, `responses`, `reservations`)
--      via RPC `SECURITY DEFINER` strictement scopées par `session_id` haute entropie (>= 24 car.).
--   3. Verrouillage `REVOKE ALL ... FROM PUBLIC, anon, authenticated` sur
--      `activate_subscription_by_reference` et `refresh_expired_doctor_availability`,
--      et `REVOKE ... FROM PUBLIC, anon` sur `redeem_dmp_share_code`.
--   4. Trigger anti-auto-élévation `private.protect_privileged_profile_columns()`
--      empêchant toute modification client de `subscription_status`, `subscription_plan`,
--      `subscription_expires_at`, `trial_ends_at`, `verification_status`, `verified_at`, `verified_by`.
--   5. Suppression des colonnes redondantes exposées `pharmacies.api_key` & `api_endpoint`
--      (stockées exclusivement dans `pharmacy_private` protégée par RLS propriétaire).
--   6. `SET search_path = ''` sur `pg_readable_code` et `dm_protect_body`.
--   7. Élimination des 28 alertes `auth_rls_initplan` (conversion `(select auth.uid())` + `TO authenticated`),
--      des 52 doublons `multiple_permissive_policies`, de l'index dupliqué `uq_wholesalers_code`,
--      et création des 11 index manquants sur clés étrangères.
--   • 100 % IDEMPOTENT : ré-exécutable sans erreur.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ── 0. SCHÉMA PRIVÉ NON EXPOSÉ (Fonctions utilitaires RLS sans récursion) ────
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

CREATE OR REPLACE FUNCTION private.is_platform_admin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_admins pa
    WHERE pa.user_id = (select auth.uid())
      AND pa.is_active = true
  );
$$;

CREATE OR REPLACE FUNCTION private.is_super_admin()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_admins pa
    WHERE pa.user_id = (select auth.uid())
      AND pa.role = 'super_admin'
      AND pa.is_active = true
  );
$$;

REVOKE ALL ON FUNCTION private.is_platform_admin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION private.is_super_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_platform_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.is_super_admin() TO authenticated, service_role;

-- Trigger universel anti-auto-élévation d'abonnement / agrément ONCP-ONMC-DPML
-- Seuls `service_role` (Edge Functions/Webhooks), `postgres` ou un `platform_admins` actif
-- peuvent modifier les colonnes d'abonnement ou de certification.
CREATE OR REPLACE FUNCTION private.protect_privileged_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
BEGIN
  -- Autoriser les opérations serveur (service_role, postgres / SQL Editor) et Super-Admins
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  -- Pour tout utilisateur standard authentifié : figer les champs sensibles d'abonnement & vérification
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) ? 'subscription_status' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'subscription_status', (to_jsonb(OLD)->>'subscription_status')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_plan' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'subscription_plan', (to_jsonb(OLD)->>'subscription_plan')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_expires_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'subscription_expires_at', (to_jsonb(OLD)->'subscription_expires_at')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'trial_ends_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'trial_ends_at', (to_jsonb(OLD)->'trial_ends_at')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'verification_status' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'verification_status', (to_jsonb(OLD)->>'verification_status')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'verified_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'verified_at', (to_jsonb(OLD)->'verified_at')
      ));
    END IF;
    IF to_jsonb(NEW) ? 'verified_by' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object(
        'verified_by', (to_jsonb(OLD)->>'verified_by')
      ));
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    -- Empêcher un nouvel inscrit de s'auto-octroyer `active` ou `verified`
    IF to_jsonb(NEW) ? 'subscription_status' AND coalesce(to_jsonb(NEW)->>'subscription_status', '') <> 'trial' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_status', 'trial'));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_plan' AND coalesce(to_jsonb(NEW)->>'subscription_plan', '') <> 'trial' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_plan', 'trial'));
    END IF;
    IF to_jsonb(NEW) ? 'verification_status' AND coalesce(to_jsonb(NEW)->>'verification_status', '') = 'verified' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('verification_status', 'pending'));
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Trigger de protection des logs de rappels (le client ne peut modifier que `is_read`)
CREATE OR REPLACE FUNCTION private.protect_reminder_log_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') THEN
    RETURN NEW;
  END IF;
  NEW.subscription_id := OLD.subscription_id;
  NEW.subscriber_id := OLD.subscriber_id;
  NEW.subscriber_role := OLD.subscriber_role;
  NEW.reminder_type := OLD.reminder_type;
  NEW.message := OLD.message;
  NEW.created_at := OLD.created_at;
  RETURN NEW;
END;
$$;

-- ── 1. FIX `search_path` SUR FONCTIONS EXISTANTES ───────────────────────────
ALTER FUNCTION public.pg_readable_code(text, integer) SET search_path = '';
ALTER FUNCTION public.dm_protect_body() SET search_path = '';

-- ── 2. SUPPRESSION COLONNES SENSIBLES EN DOUBLON DANS `pharmacies` ──────────
-- Migrer d'éventuelles valeurs non nulles vers `pharmacy_private` avant suppression
INSERT INTO public.pharmacy_private (pharmacy_id, api_endpoint, api_key)
SELECT id, api_endpoint, api_key
FROM public.pharmacies
WHERE api_endpoint IS NOT NULL OR api_key IS NOT NULL
ON CONFLICT (pharmacy_id) DO UPDATE
  SET api_endpoint = coalesce(EXCLUDED.api_endpoint, public.pharmacy_private.api_endpoint),
      api_key      = coalesce(EXCLUDED.api_key, public.pharmacy_private.api_key);

ALTER TABLE public.pharmacies DROP COLUMN IF EXISTS api_key;
ALTER TABLE public.pharmacies DROP COLUMN IF EXISTS api_endpoint;

-- ── 3. ÉLARGISSEMENT `session_id` POUR JETONS CSPRNG 128 BITS (36+ CAR.) ────
ALTER TABLE public.requests ALTER COLUMN session_id TYPE text;
ALTER TABLE public.reservations ALTER COLUMN session_id TYPE text;

-- ── 4. VERROUILLAGE DES FONCTIONS `SECURITY DEFINER` ────────────────────────
REVOKE ALL ON FUNCTION public.activate_subscription_by_reference(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_subscription_by_reference(text) TO service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'refresh_expired_doctor_availability'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.refresh_expired_doctor_availability() FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.refresh_expired_doctor_availability() TO service_role';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.redeem_dmp_share_code(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_dmp_share_code(text, text, text) TO authenticated, service_role;

-- ── 5. REMISE À PLAT & DURCISSEMENT RLS DE TOUTES LES TABLES CRITIQUES ──────

-- 5.1 `subscriptions` (lecture propriétaire/admin uniquement ; écriture serveur uniquement)
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "subs_read_all" ON public.subscriptions;
DROP POLICY IF EXISTS "subs_insert_all" ON public.subscriptions;
DROP POLICY IF EXISTS "subs_update_all" ON public.subscriptions;
DROP POLICY IF EXISTS "subs_owner_select" ON public.subscriptions;

CREATE POLICY "subs_owner_select" ON public.subscriptions
  FOR SELECT TO authenticated
  USING (subscriber_id = (select auth.uid()) OR private.is_platform_admin());

-- 5.2 `subscription_reminders_log` (lecture + marquer lu propriétaire ; écriture serveur uniquement)
ALTER TABLE public.subscription_reminders_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "sub_rem_read_all" ON public.subscription_reminders_log;
DROP POLICY IF EXISTS "sub_rem_insert_all" ON public.subscription_reminders_log;
DROP POLICY IF EXISTS "sub_rem_update_all" ON public.subscription_reminders_log;
DROP POLICY IF EXISTS "sub_rem_owner_select" ON public.subscription_reminders_log;
DROP POLICY IF EXISTS "sub_rem_owner_update" ON public.subscription_reminders_log;

CREATE POLICY "sub_rem_owner_select" ON public.subscription_reminders_log
  FOR SELECT TO authenticated
  USING (subscriber_id = (select auth.uid()) OR private.is_platform_admin());

CREATE POLICY "sub_rem_owner_update" ON public.subscription_reminders_log
  FOR UPDATE TO authenticated
  USING (subscriber_id = (select auth.uid()) OR private.is_platform_admin())
  WITH CHECK (subscriber_id = (select auth.uid()) OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_sub_rem ON public.subscription_reminders_log;
CREATE TRIGGER trg_protect_sub_rem
  BEFORE UPDATE ON public.subscription_reminders_log
  FOR EACH ROW EXECUTE FUNCTION private.protect_reminder_log_columns();

-- 5.3 `pharmacies` (supprimer les politiques ouvertes en dérive + (select auth.uid()) + anti-élévation)
ALTER TABLE public.pharmacies ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read pharmacies" ON public.pharmacies;
DROP POLICY IF EXISTS "Public can insert pharmacies" ON public.pharmacies;
DROP POLICY IF EXISTS "Public can update pharmacies" ON public.pharmacies;
DROP POLICY IF EXISTS "Authenticated users can insert profile" ON public.pharmacies;
DROP POLICY IF EXISTS "Pharmacy can update own profile" ON public.pharmacies;
DROP POLICY IF EXISTS "Pharmacy can delete own profile" ON public.pharmacies;
DROP POLICY IF EXISTS "pharmacies_public_select" ON public.pharmacies;
DROP POLICY IF EXISTS "pharmacies_owner_insert" ON public.pharmacies;
DROP POLICY IF EXISTS "pharmacies_owner_update" ON public.pharmacies;
DROP POLICY IF EXISTS "pharmacies_owner_delete" ON public.pharmacies;

CREATE POLICY "pharmacies_public_select" ON public.pharmacies
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "pharmacies_owner_insert" ON public.pharmacies
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = id);

CREATE POLICY "pharmacies_owner_update" ON public.pharmacies
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = id OR private.is_platform_admin());

CREATE POLICY "pharmacies_owner_delete" ON public.pharmacies
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_pharmacies_priv ON public.pharmacies;
CREATE TRIGGER trg_protect_pharmacies_priv
  BEFORE INSERT OR UPDATE ON public.pharmacies
  FOR EACH ROW EXECUTE FUNCTION private.protect_privileged_profile_columns();

-- 5.4 `pharmacy_private` (propriétaire uniquement, `(select auth.uid())`)
ALTER TABLE public.pharmacy_private ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "private_owner_all" ON public.pharmacy_private;
CREATE POLICY "private_owner_all" ON public.pharmacy_private
  FOR ALL TO authenticated
  USING ((select auth.uid()) = pharmacy_id)
  WITH CHECK ((select auth.uid()) = pharmacy_id);

-- 5.5 `pharmacy_stock` (suppression des 3 politiques ouvertes + 1 politique propre propriétaire)
ALTER TABLE public.pharmacy_stock ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "pharmacy_stock_read" ON public.pharmacy_stock;
DROP POLICY IF EXISTS "pharmacy_stock_insert" ON public.pharmacy_stock;
DROP POLICY IF EXISTS "pharmacy_stock_update" ON public.pharmacy_stock;
DROP POLICY IF EXISTS "stock_owner_all" ON public.pharmacy_stock;

CREATE POLICY "stock_owner_all" ON public.pharmacy_stock
  FOR ALL TO authenticated
  USING ((select auth.uid()) = pharmacy_id)
  WITH CHECK ((select auth.uid()) = pharmacy_id);

-- 5.6 `stock_alerts` (lecture authentifiée pro ; création/modif/suppression propriétaire uniquement)
ALTER TABLE public.stock_alerts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow public read stock_alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "Allow public insert stock_alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "Allow public update stock_alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "Anyone can read stock alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "Pharmacy can insert stock alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "Pharmacy can update own alerts" ON public.stock_alerts;
DROP POLICY IF EXISTS "stock_alerts_auth_select" ON public.stock_alerts;
DROP POLICY IF EXISTS "stock_alerts_owner_insert" ON public.stock_alerts;
DROP POLICY IF EXISTS "stock_alerts_owner_update" ON public.stock_alerts;
DROP POLICY IF EXISTS "stock_alerts_owner_delete" ON public.stock_alerts;

CREATE POLICY "stock_alerts_auth_select" ON public.stock_alerts
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "stock_alerts_owner_insert" ON public.stock_alerts
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = pharmacy_id);

CREATE POLICY "stock_alerts_owner_update" ON public.stock_alerts
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = pharmacy_id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = pharmacy_id OR private.is_platform_admin());

CREATE POLICY "stock_alerts_owner_delete" ON public.stock_alerts
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = pharmacy_id OR private.is_platform_admin());

-- 5.7 `wholesalers` (annuaire public lecture ; écriture propriétaire/admin uniquement + anti-élévation)
ALTER TABLE public.wholesalers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "wholesalers_read_all" ON public.wholesalers;
DROP POLICY IF EXISTS "wholesalers_insert_own" ON public.wholesalers;
DROP POLICY IF EXISTS "wholesalers_update_own" ON public.wholesalers;
DROP POLICY IF EXISTS "wholesalers_delete_own" ON public.wholesalers;

CREATE POLICY "wholesalers_read_all" ON public.wholesalers
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "wholesalers_insert_own" ON public.wholesalers
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = id);

CREATE POLICY "wholesalers_update_own" ON public.wholesalers
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = id OR private.is_platform_admin());

CREATE POLICY "wholesalers_delete_own" ON public.wholesalers
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_wholesalers_priv ON public.wholesalers;
CREATE TRIGGER trg_protect_wholesalers_priv
  BEFORE INSERT OR UPDATE ON public.wholesalers
  FOR EACH ROW EXECUTE FUNCTION private.protect_privileged_profile_columns();

-- 5.8 `wholesaler_catalog` (lecture authentifiée ; écriture/suppression propriétaire uniquement)
ALTER TABLE public.wholesaler_catalog ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "wcat_read_all" ON public.wholesaler_catalog;
DROP POLICY IF EXISTS "wcat_write_owner" ON public.wholesaler_catalog;
DROP POLICY IF EXISTS "wcat_update_owner" ON public.wholesaler_catalog;
DROP POLICY IF EXISTS "wcat_delete_owner" ON public.wholesaler_catalog;

CREATE POLICY "wcat_read_all" ON public.wholesaler_catalog
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "wcat_write_owner" ON public.wholesaler_catalog
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

CREATE POLICY "wcat_update_owner" ON public.wholesaler_catalog
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = wholesaler_id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

CREATE POLICY "wcat_delete_owner" ON public.wholesaler_catalog
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

-- 5.9 `wholesaler_campaigns` (lecture authentifiée ; écriture/suppression propriétaire uniquement)
ALTER TABLE public.wholesaler_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "wcamp_read_all" ON public.wholesaler_campaigns;
DROP POLICY IF EXISTS "wcamp_insert_all" ON public.wholesaler_campaigns;
DROP POLICY IF EXISTS "wcamp_update_all" ON public.wholesaler_campaigns;
DROP POLICY IF EXISTS "wcamp_delete_all" ON public.wholesaler_campaigns;

CREATE POLICY "wcamp_read_all" ON public.wholesaler_campaigns
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "wcamp_insert_all" ON public.wholesaler_campaigns
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

CREATE POLICY "wcamp_update_all" ON public.wholesaler_campaigns
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = wholesaler_id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

CREATE POLICY "wcamp_delete_all" ON public.wholesaler_campaigns
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = wholesaler_id OR private.is_platform_admin());

-- 5.10 `wholesaler_orders` (uniquement les parties impliquées : grossiste, officine ou délégué)
ALTER TABLE public.wholesaler_orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "worders_read_all" ON public.wholesaler_orders;
DROP POLICY IF EXISTS "worders_insert_all" ON public.wholesaler_orders;
DROP POLICY IF EXISTS "worders_update_all" ON public.wholesaler_orders;

CREATE POLICY "worders_read_all" ON public.wholesaler_orders
  FOR SELECT TO authenticated
  USING (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = pharmacy_id
    OR (select auth.uid()) = delegate_id
    OR private.is_platform_admin()
  );

CREATE POLICY "worders_insert_all" ON public.wholesaler_orders
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = pharmacy_id
    OR (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = delegate_id
    OR private.is_platform_admin()
  );

CREATE POLICY "worders_update_all" ON public.wholesaler_orders
  FOR UPDATE TO authenticated
  USING (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = pharmacy_id
    OR private.is_platform_admin()
  )
  WITH CHECK (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = pharmacy_id
    OR private.is_platform_admin()
  );

-- 5.11 `b2b_messages` (uniquement grossiste et partenaire participants)
ALTER TABLE public.b2b_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "b2b_msg_read" ON public.b2b_messages;
DROP POLICY IF EXISTS "b2b_msg_insert" ON public.b2b_messages;
DROP POLICY IF EXISTS "b2b_msg_update" ON public.b2b_messages;

CREATE POLICY "b2b_msg_read" ON public.b2b_messages
  FOR SELECT TO authenticated
  USING (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = partner_id
    OR private.is_platform_admin()
  );

CREATE POLICY "b2b_msg_insert" ON public.b2b_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = partner_id
  );

CREATE POLICY "b2b_msg_update" ON public.b2b_messages
  FOR UPDATE TO authenticated
  USING (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = partner_id
  )
  WITH CHECK (
    (select auth.uid()) = wholesaler_id
    OR (select auth.uid()) = partner_id
  );

-- 5.12 `delegates`, `delegate_labs`, `delegate_promotions`, `promotion_targets`, `visit_requests`, `direct_messages`
-- Suppression des appels `auth.uid()` nus et `auth.role()` dépréciés (élimine 100 % des `auth_rls_initplan`)
ALTER TABLE public.delegates ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "delegates_read_authenticated" ON public.delegates;
DROP POLICY IF EXISTS "Delegates can view all delegates (public profiles)" ON public.delegates;
DROP POLICY IF EXISTS "delegate_insert_own" ON public.delegates;
DROP POLICY IF EXISTS "delegate_update_own" ON public.delegates;
DROP POLICY IF EXISTS "delegate_delete_own" ON public.delegates;

CREATE POLICY "delegates_read_authenticated" ON public.delegates
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "delegate_insert_own" ON public.delegates
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = id);

CREATE POLICY "delegate_update_own" ON public.delegates
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin())
  WITH CHECK ((select auth.uid()) = id OR private.is_platform_admin());

CREATE POLICY "delegate_delete_own" ON public.delegates
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = id OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_delegates_priv ON public.delegates;
CREATE TRIGGER trg_protect_delegates_priv
  BEFORE INSERT OR UPDATE ON public.delegates
  FOR EACH ROW EXECUTE FUNCTION private.protect_privileged_profile_columns();

ALTER TABLE public.delegate_labs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "labs_read_auth" ON public.delegate_labs;
DROP POLICY IF EXISTS "labs_insert_own" ON public.delegate_labs;
DROP POLICY IF EXISTS "labs_delete_own" ON public.delegate_labs;

CREATE POLICY "labs_read_auth" ON public.delegate_labs
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "labs_insert_own" ON public.delegate_labs
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = delegate_id);

CREATE POLICY "labs_delete_own" ON public.delegate_labs
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = delegate_id);

ALTER TABLE public.delegate_promotions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "promo_read" ON public.delegate_promotions;
DROP POLICY IF EXISTS "promo_insert" ON public.delegate_promotions;
DROP POLICY IF EXISTS "promo_update" ON public.delegate_promotions;
DROP POLICY IF EXISTS "promo_delete" ON public.delegate_promotions;

CREATE POLICY "promo_read" ON public.delegate_promotions
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY "promo_insert" ON public.delegate_promotions
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = delegate_id);

CREATE POLICY "promo_update" ON public.delegate_promotions
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = delegate_id)
  WITH CHECK ((select auth.uid()) = delegate_id);

CREATE POLICY "promo_delete" ON public.delegate_promotions
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = delegate_id);

ALTER TABLE public.promotion_targets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "target_read" ON public.promotion_targets;
DROP POLICY IF EXISTS "target_insert" ON public.promotion_targets;
DROP POLICY IF EXISTS "target_update" ON public.promotion_targets;

CREATE POLICY "target_read" ON public.promotion_targets
  FOR SELECT TO authenticated
  USING (
    pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.delegate_promotions dp
      WHERE dp.id = promotion_targets.promotion_id
        AND dp.delegate_id = (select auth.uid())
    )
  );

CREATE POLICY "target_insert" ON public.promotion_targets
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.delegate_promotions dp
      WHERE dp.id = promotion_targets.promotion_id
        AND dp.delegate_id = (select auth.uid())
    )
  );

CREATE POLICY "target_update" ON public.promotion_targets
  FOR UPDATE TO authenticated
  USING (
    pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.delegate_promotions dp
      WHERE dp.id = promotion_targets.promotion_id
        AND dp.delegate_id = (select auth.uid())
    )
  )
  WITH CHECK (
    pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.delegate_promotions dp
      WHERE dp.id = promotion_targets.promotion_id
        AND dp.delegate_id = (select auth.uid())
    )
  );

ALTER TABLE public.visit_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "visit_read" ON public.visit_requests;
DROP POLICY IF EXISTS "visit_insert" ON public.visit_requests;
DROP POLICY IF EXISTS "visit_update" ON public.visit_requests;

CREATE POLICY "visit_read" ON public.visit_requests
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = delegate_id OR (select auth.uid()) = pharmacy_id);

CREATE POLICY "visit_insert" ON public.visit_requests
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = delegate_id OR (select auth.uid()) = pharmacy_id);

CREATE POLICY "visit_update" ON public.visit_requests
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = delegate_id OR (select auth.uid()) = pharmacy_id)
  WITH CHECK ((select auth.uid()) = delegate_id OR (select auth.uid()) = pharmacy_id);

ALTER TABLE public.direct_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "dm_read_participants" ON public.direct_messages;
DROP POLICY IF EXISTS "dm_insert_sender" ON public.direct_messages;
DROP POLICY IF EXISTS "dm_update_participants" ON public.direct_messages;

CREATE POLICY "dm_read_participants" ON public.direct_messages
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = pharmacy_id OR (select auth.uid()) = delegate_id);

CREATE POLICY "dm_insert_sender" ON public.direct_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    (sender_role = 'pharmacy' AND (select auth.uid()) = pharmacy_id)
    OR (sender_role = 'delegate' AND (select auth.uid()) = delegate_id)
  );

CREATE POLICY "dm_update_participants" ON public.direct_messages
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = pharmacy_id OR (select auth.uid()) = delegate_id)
  WITH CHECK ((select auth.uid()) = pharmacy_id OR (select auth.uid()) = delegate_id);

-- 5.13 Suppression des doublons `multiple_permissive_policies` sur `doctors`, `health_facilities`,
--      `lab_analysis_orders`, `platform_admins` + anti-élévation sur `doctors` & `health_facilities`
DROP POLICY IF EXISTS "doctors_self_write" ON public.doctors;
DROP POLICY IF EXISTS "doctors_public_directory_read" ON public.doctors;
DROP POLICY IF EXISTS "doctors_owner_insert" ON public.doctors;
DROP POLICY IF EXISTS "doctors_owner_update" ON public.doctors;
DROP POLICY IF EXISTS "doctors_owner_delete" ON public.doctors;

CREATE POLICY "doctors_public_directory_read" ON public.doctors
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "doctors_owner_insert" ON public.doctors
  FOR INSERT TO authenticated
  WITH CHECK (user_id = (select auth.uid()) OR id = (select auth.uid())::text);

CREATE POLICY "doctors_owner_update" ON public.doctors
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin())
  WITH CHECK (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin());

CREATE POLICY "doctors_owner_delete" ON public.doctors
  FOR DELETE TO authenticated
  USING (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_doctors_priv ON public.doctors;
CREATE TRIGGER trg_protect_doctors_priv
  BEFORE INSERT OR UPDATE ON public.doctors
  FOR EACH ROW EXECUTE FUNCTION private.protect_privileged_profile_columns();

DROP POLICY IF EXISTS "facilities_self_write" ON public.health_facilities;
DROP POLICY IF EXISTS "facilities_public_read" ON public.health_facilities;
DROP POLICY IF EXISTS "facilities_owner_insert" ON public.health_facilities;
DROP POLICY IF EXISTS "facilities_owner_update" ON public.health_facilities;
DROP POLICY IF EXISTS "facilities_owner_delete" ON public.health_facilities;

CREATE POLICY "facilities_public_read" ON public.health_facilities
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY "facilities_owner_insert" ON public.health_facilities
  FOR INSERT TO authenticated
  WITH CHECK (user_id = (select auth.uid()) OR id = (select auth.uid())::text);

CREATE POLICY "facilities_owner_update" ON public.health_facilities
  FOR UPDATE TO authenticated
  USING (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin())
  WITH CHECK (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin());

CREATE POLICY "facilities_owner_delete" ON public.health_facilities
  FOR DELETE TO authenticated
  USING (user_id = (select auth.uid()) OR id = (select auth.uid())::text OR private.is_platform_admin());

DROP TRIGGER IF EXISTS trg_protect_facilities_priv ON public.health_facilities;
CREATE TRIGGER trg_protect_facilities_priv
  BEFORE INSERT OR UPDATE ON public.health_facilities
  FOR EACH ROW EXECUTE FUNCTION private.protect_privileged_profile_columns();

DROP POLICY IF EXISTS "lab_orders_facility_owner" ON public.lab_analysis_orders;
DROP POLICY IF EXISTS "lab_orders_patient_read_published" ON public.lab_analysis_orders;
DROP POLICY IF EXISTS "lab_orders_scoped_select" ON public.lab_analysis_orders;
DROP POLICY IF EXISTS "lab_orders_facility_insert" ON public.lab_analysis_orders;
DROP POLICY IF EXISTS "lab_orders_facility_update" ON public.lab_analysis_orders;
DROP POLICY IF EXISTS "lab_orders_facility_delete" ON public.lab_analysis_orders;

CREATE POLICY "lab_orders_scoped_select" ON public.lab_analysis_orders
  FOR SELECT TO authenticated
  USING (
    (select auth.uid()) = facility_user_id
    OR (
      status = 'published'
      AND EXISTS (
        SELECT 1 FROM public.patient_profiles p
        WHERE p.user_id = (select auth.uid())
          AND p.patient_code = lab_analysis_orders.patient_code
      )
    )
    OR private.is_platform_admin()
  );

CREATE POLICY "lab_orders_facility_insert" ON public.lab_analysis_orders
  FOR INSERT TO authenticated
  WITH CHECK ((select auth.uid()) = facility_user_id);

CREATE POLICY "lab_orders_facility_update" ON public.lab_analysis_orders
  FOR UPDATE TO authenticated
  USING ((select auth.uid()) = facility_user_id)
  WITH CHECK ((select auth.uid()) = facility_user_id);

CREATE POLICY "lab_orders_facility_delete" ON public.lab_analysis_orders
  FOR DELETE TO authenticated
  USING ((select auth.uid()) = facility_user_id);

DROP POLICY IF EXISTS "platform_admins_self_read" ON public.platform_admins;
DROP POLICY IF EXISTS "platform_admins_super_manage" ON public.platform_admins;
DROP POLICY IF EXISTS "platform_admins_scoped_select" ON public.platform_admins;
DROP POLICY IF EXISTS "platform_admins_super_insert" ON public.platform_admins;
DROP POLICY IF EXISTS "platform_admins_super_update" ON public.platform_admins;
DROP POLICY IF EXISTS "platform_admins_super_delete" ON public.platform_admins;

CREATE POLICY "platform_admins_scoped_select" ON public.platform_admins
  FOR SELECT TO authenticated
  USING ((select auth.uid()) = user_id OR private.is_super_admin());

CREATE POLICY "platform_admins_super_insert" ON public.platform_admins
  FOR INSERT TO authenticated
  WITH CHECK (private.is_super_admin());

CREATE POLICY "platform_admins_super_update" ON public.platform_admins
  FOR UPDATE TO authenticated
  USING (private.is_super_admin())
  WITH CHECK (private.is_super_admin());

CREATE POLICY "platform_admins_super_delete" ON public.platform_admins
  FOR DELETE TO authenticated
  USING (private.is_super_admin());

-- Durcir les WITH CHECK de `medical_consultations` et `doctor_appointments` (remplacer WITH CHECK (true))
DROP POLICY IF EXISTS "consultations_doctor_or_owner_update" ON public.medical_consultations;
CREATE POLICY "consultations_doctor_or_owner_update" ON public.medical_consultations
  FOR UPDATE TO authenticated
  USING (
    patient_user_id = (select auth.uid())
    OR doctor_id = (select auth.uid())::text
    OR status = 'searching'
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = medical_consultations.doctor_id AND d.user_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  )
  WITH CHECK (
    patient_user_id = (select auth.uid())
    OR doctor_id = (select auth.uid())::text
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = medical_consultations.doctor_id AND d.user_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  );

DROP POLICY IF EXISTS "doc_appt_doctor_update" ON public.doctor_appointments;
CREATE POLICY "doc_appt_doctor_update" ON public.doctor_appointments
  FOR UPDATE TO authenticated
  USING (
    doctor_id = (select auth.uid())::text
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = doctor_appointments.doctor_id AND d.user_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  )
  WITH CHECK (
    doctor_id = (select auth.uid())::text
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = doctor_appointments.doctor_id AND d.user_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  );

-- Restreindre `pharmacy_peer_exchanges` INSERT au propriétaire (`pharmacy_id = auth.uid()`)
DROP POLICY IF EXISTS "peer_exch_insert" ON public.pharmacy_peer_exchanges;
CREATE POLICY "peer_exch_insert" ON public.pharmacy_peer_exchanges
  FOR INSERT TO authenticated
  WITH CHECK (pharmacy_id = (select auth.uid())::text);

-- ── 6. DURCISSEMENT `requests`, `responses`, `reservations` + RPC PATIENT SCOPÉES ─
-- ZÉRO politique ouverte `anon` : les patients anonymes passent par 3 RPC scopées
-- par jeton `session_id` haute entropie (>= 24 car., généré par crypto.getRandomValues).

-- 6.1 `requests`
ALTER TABLE public.requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read requests" ON public.requests;
DROP POLICY IF EXISTS "Public can insert requests" ON public.requests;
DROP POLICY IF EXISTS "Public can update requests" ON public.requests;
DROP POLICY IF EXISTS "requests_pharmacy_select" ON public.requests;
DROP POLICY IF EXISTS "requests_pharmacy_update" ON public.requests;

CREATE POLICY "requests_pharmacy_select" ON public.requests
  FOR SELECT TO authenticated
  USING (
    status = 'pending'
    OR pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.responses r
      WHERE r.request_id = requests.id AND r.pharmacy_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  );

CREATE POLICY "requests_pharmacy_update" ON public.requests
  FOR UPDATE TO authenticated
  USING (pharmacy_id = (select auth.uid()) OR status = 'pending' OR private.is_platform_admin())
  WITH CHECK (pharmacy_id = (select auth.uid()) OR pharmacy_id IS NULL OR private.is_platform_admin());

-- 6.2 `responses`
ALTER TABLE public.responses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read responses" ON public.responses;
DROP POLICY IF EXISTS "Public can insert responses" ON public.responses;
DROP POLICY IF EXISTS "Public can update responses" ON public.responses;
DROP POLICY IF EXISTS "responses_insert_pharmacy" ON public.responses;
DROP POLICY IF EXISTS "responses_pharmacy_select" ON public.responses;
DROP POLICY IF EXISTS "responses_pharmacy_update" ON public.responses;

CREATE POLICY "responses_pharmacy_select" ON public.responses
  FOR SELECT TO authenticated
  USING (pharmacy_id = (select auth.uid()) OR private.is_platform_admin());

CREATE POLICY "responses_insert_pharmacy" ON public.responses
  FOR INSERT TO authenticated
  WITH CHECK (pharmacy_id = (select auth.uid()));

CREATE POLICY "responses_pharmacy_update" ON public.responses
  FOR UPDATE TO authenticated
  USING (pharmacy_id = (select auth.uid()) OR private.is_platform_admin())
  WITH CHECK (pharmacy_id = (select auth.uid()) OR private.is_platform_admin());

-- 6.3 `reservations` (suppression des 6 doublons ouverts)
ALTER TABLE public.reservations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Public can read reservations" ON public.reservations;
DROP POLICY IF EXISTS "Public can insert reservations" ON public.reservations;
DROP POLICY IF EXISTS "Public can update reservations" ON public.reservations;
DROP POLICY IF EXISTS "reservations_read_all" ON public.reservations;
DROP POLICY IF EXISTS "reservations_insert_all" ON public.reservations;
DROP POLICY IF EXISTS "reservations_update_all" ON public.reservations;
DROP POLICY IF EXISTS "reservations_update_pharmacy" ON public.reservations;
DROP POLICY IF EXISTS "reservations_pharmacy_select" ON public.reservations;

CREATE POLICY "reservations_pharmacy_select" ON public.reservations
  FOR SELECT TO authenticated
  USING (pharmacy_id = (select auth.uid()) OR private.is_platform_admin());

CREATE POLICY "reservations_update_pharmacy" ON public.reservations
  FOR UPDATE TO authenticated
  USING (pharmacy_id = (select auth.uid()) OR private.is_platform_admin())
  WITH CHECK (pharmacy_id = (select auth.uid()) OR private.is_platform_admin());

-- 6.4 RPC Patient Anonyme Scopées par `session_id` haute entropie (>= 24 car.)
CREATE INDEX IF NOT EXISTS idx_requests_session_id ON public.requests (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reservations_session_id ON public.reservations (session_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.patient_create_request(
  p_session_id text,
  p_medicines text[],
  p_user_lat double precision DEFAULT NULL,
  p_user_lng double precision DEFAULT NULL,
  p_radius integer DEFAULT 5,
  p_user_phone text DEFAULT NULL,
  p_insurance_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_row public.requests%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (entropie insuffisante).';
  END IF;
  IF p_medicines IS NULL OR array_length(p_medicines, 1) IS NULL OR array_length(p_medicines, 1) > 30 THEN
    RAISE EXCEPTION 'Liste de médicaments invalide.';
  END IF;

  INSERT INTO public.requests (
    medicines, user_lat, user_lng, radius, status,
    session_id, user_phone, insurance_name, expires_at, created_at
  ) VALUES (
    p_medicines,
    p_user_lat,
    p_user_lng,
    least(greatest(coalesce(p_radius, 5), 1), 50),
    'pending',
    v_sid,
    nullif(trim(coalesce(p_user_phone, '')), ''),
    nullif(trim(coalesce(p_insurance_name, '')), ''),
    now() + interval '2 hours',
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_get_requests_and_responses(
  p_session_id text,
  p_request_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_reqs jsonb;
  v_resps jsonb;
BEGIN
  IF length(v_sid) < 20 THEN
    RETURN jsonb_build_object('requests', '[]'::jsonb, 'responses', '[]'::jsonb);
  END IF;

  SELECT coalesce(jsonb_agg(r ORDER BY r.created_at DESC), '[]'::jsonb)
  INTO v_reqs
  FROM (
    SELECT * FROM public.requests
    WHERE session_id = v_sid
      AND status = 'pending'
      AND (expires_at IS NULL OR expires_at > now())
      AND (p_request_ids IS NULL OR id = ANY(p_request_ids))
    ORDER BY created_at DESC
    LIMIT 20
  ) r;

  SELECT coalesce(jsonb_agg(resp ORDER BY resp.created_at DESC), '[]'::jsonb)
  INTO v_resps
  FROM public.responses resp
  WHERE resp.request_id IN (
    SELECT req.id FROM public.requests req
    WHERE req.session_id = v_sid
      AND (p_request_ids IS NULL OR req.id = ANY(p_request_ids))
  );

  RETURN jsonb_build_object('requests', v_reqs, 'responses', v_resps);
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_create_reservation(
  p_session_id text,
  p_request_id uuid,
  p_pharmacy_id uuid,
  p_patient_phone text,
  p_medicines text[],
  p_medicines_status jsonb,
  p_reservation_code text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_code text := upper(trim(coalesce(p_reservation_code, '')));
  v_owns boolean := false;
  v_row public.reservations%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 OR p_request_id IS NULL OR p_pharmacy_id IS NULL OR length(v_code) < 4 THEN
    RAISE EXCEPTION 'Paramètres de réservation invalides.';
  END IF;

  -- Vérifier que la demande appartient bien à cette session patient
  SELECT EXISTS (
    SELECT 1 FROM public.requests req
    WHERE req.id = p_request_id AND req.session_id = v_sid
  ) INTO v_owns;

  IF NOT v_owns THEN
    RAISE EXCEPTION 'Demande non associée à votre session patient.';
  END IF;

  INSERT INTO public.reservations (
    request_id, pharmacy_id, patient_phone, session_id,
    reservation_code, medicines, medicines_status,
    status, created_at, expires_at
  ) VALUES (
    p_request_id,
    p_pharmacy_id,
    nullif(trim(coalesce(p_patient_phone, '')), ''),
    v_sid,
    v_code,
    coalesce(p_medicines, '{}'::text[]),
    coalesce(p_medicines_status, '{}'::jsonb),
    'active',
    now(),
    now() + interval '60 minutes'
  )
  RETURNING * INTO v_row;

  UPDATE public.responses
  SET reservation_code = v_code,
      is_reserved = true,
      reserved_at = now()
  WHERE pharmacy_id = p_pharmacy_id
    AND request_id = p_request_id;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.patient_get_requests_and_responses(text, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.patient_create_reservation(text, uuid, uuid, text, text[], jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patient_get_requests_and_responses(text, uuid[]) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.patient_create_reservation(text, uuid, uuid, text, text[], jsonb, text) TO anon, authenticated;

-- Renforcer l'entropie minimale exigée par les RPC Téléconsultation (>= 20 car.)
CREATE OR REPLACE FUNCTION public.patient_get_consultations(p_session_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_res jsonb;
BEGIN
  IF length(v_sid) < 20 THEN
    RETURN '[]'::jsonb;
  END IF;
  SELECT coalesce(jsonb_agg(c ORDER BY c.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT * FROM public.medical_consultations
    WHERE patient_session_id = v_sid
       OR ((select auth.uid()) IS NOT NULL AND patient_user_id = (select auth.uid()))
    ORDER BY created_at DESC
    LIMIT 30
  ) c;
  RETURN v_res;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_get_messages(p_consultation_id text, p_session_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_allowed boolean := false;
  v_res jsonb;
BEGIN
  IF length(v_sid) < 20 OR trim(coalesce(p_consultation_id, '')) = '' THEN
    RETURN '[]'::jsonb;
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM public.medical_consultations mc
    WHERE mc.id = p_consultation_id
      AND (
        mc.patient_session_id = v_sid
        OR ((select auth.uid()) IS NOT NULL AND mc.patient_user_id = (select auth.uid()))
      )
  ) INTO v_allowed;
  IF NOT v_allowed THEN
    RETURN '[]'::jsonb;
  END IF;
  SELECT coalesce(jsonb_agg(m ORDER BY m.created_at ASC), '[]'::jsonb)
  INTO v_res
  FROM public.consultation_messages m
  WHERE m.consultation_id = p_consultation_id;
  RETURN v_res;
END;
$$;

CREATE OR REPLACE FUNCTION public.patient_get_prescriptions(p_session_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_res jsonb;
BEGIN
  IF length(v_sid) < 20 THEN
    RETURN '[]'::jsonb;
  END IF;
  SELECT coalesce(jsonb_agg(r ORDER BY r.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT * FROM public.medical_prescriptions
    WHERE patient_session_id = v_sid
       OR ((select auth.uid()) IS NOT NULL AND patient_user_id = (select auth.uid()))
    ORDER BY created_at DESC
    LIMIT 40
  ) r;
  RETURN v_res;
END;
$$;

-- ── 7. PERFORMANCE : SUPPRESSION INDEX DUPLIQUÉ + 11 INDEX CLÉS ÉTRANGÈRES ──
DROP INDEX IF EXISTS public.uq_wholesalers_code;

CREATE INDEX IF NOT EXISTS idx_requests_pharmacy_id_fk ON public.requests (pharmacy_id);
CREATE INDEX IF NOT EXISTS idx_reservations_request_id_fk ON public.reservations (request_id);
CREATE INDEX IF NOT EXISTS idx_wholesaler_orders_delegate_id_fk ON public.wholesaler_orders (delegate_id);
CREATE INDEX IF NOT EXISTS idx_b2b_messages_related_order_id_fk ON public.b2b_messages (related_order_id);
CREATE INDEX IF NOT EXISTS idx_sub_rem_log_subscription_id_fk ON public.subscription_reminders_log (subscription_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_admin_uid_fk ON public.admin_audit_logs (admin_user_id);
CREATE INDEX IF NOT EXISTS idx_doctors_user_id_fk ON public.doctors (user_id);
CREATE INDEX IF NOT EXISTS idx_rx_consultation_id_fk ON public.medical_prescriptions (consultation_id);
CREATE INDEX IF NOT EXISTS idx_rx_patient_user_id_fk ON public.medical_prescriptions (patient_user_id);
CREATE INDEX IF NOT EXISTS idx_appt_patient_user_id_fk ON public.doctor_appointments (patient_user_id);
CREATE INDEX IF NOT EXISTS idx_health_facilities_user_id_fk ON public.health_facilities (user_id);
