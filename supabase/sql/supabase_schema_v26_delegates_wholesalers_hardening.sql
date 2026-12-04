-- ============================================================================
-- Pharma-Garde v26.0 — Lot 1 : Durcissement RLS Délégués, Grossistes & B2B
-- ----------------------------------------------------------------------------
-- Résout intégralement les constats SQL/RLS de l'audit Délégués & Grossistes :
--   C2 : Suppression `delegates_read_authenticated` (fuite CNI/email/phone)
--        et `wholesalers_read_all` (accès `anon` SELECT *), remplacés par
--        des politiques `owner + platform_admin` + RPC annuaires sécurisées
--        sans PII (`get_public_wholesalers_directory`,
--        `get_verified_delegates_directory`, `get_partner_delegates_info`).
--   C2 : Suppression de `delegate_id IS NULL` sur `delegate_samples`.
--   C4 : Contrainte CHECK `https?://` sur `delegate_promotions.document_url`
--        (anti-XSS `javascript:` / `data:`).
--   E4 : Colonnes `cgu_accepted_at` sur `delegates` & `wholesalers`.
--   Perf: Index sur `wholesaler_orders`, `wholesaler_catalog`,
--         `delegate_promotions`, `visit_requests`.
--   • 100 % IDEMPOTENT & RÉTROCOMPATIBLE avec les comptes délégués existants.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ── 1. COLONNES CGU & INDEX PERFORMANCE ──────────────────────────────────────
ALTER TABLE public.delegates
  ADD COLUMN IF NOT EXISTS cgu_accepted_at timestamptz;

ALTER TABLE public.wholesalers
  ADD COLUMN IF NOT EXISTS cgu_accepted_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_ws_orders_ws_created
  ON public.wholesaler_orders (wholesaler_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ws_orders_pharm_created
  ON public.wholesaler_orders (pharmacy_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ws_catalog_ws_name
  ON public.wholesaler_catalog (wholesaler_id, product_name);

CREATE INDEX IF NOT EXISTS idx_del_promos_del_created
  ON public.delegate_promotions (delegate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_visit_req_del_created
  ON public.visit_requests (delegate_id, created_at DESC);

-- ── 2. VALIDATION `document_url` SUR `delegate_promotions` (C4) ──────────────
UPDATE public.delegate_promotions
SET document_url = NULL
WHERE document_url IS NOT NULL
  AND trim(document_url) <> ''
  AND document_url !~* '^https?://';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_delegate_promotions_doc_url'
      AND conrelid = 'public.delegate_promotions'::regclass
  ) THEN
    ALTER TABLE public.delegate_promotions
      ADD CONSTRAINT chk_delegate_promotions_doc_url
      CHECK (document_url IS NULL OR trim(document_url) = '' OR document_url ~* '^https?://');
  END IF;
END $$;

-- ── 3. PROTECTION PII `public.delegates` (C2) ────────────────────────────────
DROP POLICY IF EXISTS "delegates_read_authenticated" ON public.delegates;
DROP POLICY IF EXISTS "delegates_owner_select" ON public.delegates;

CREATE POLICY "delegates_owner_select" ON public.delegates
  FOR SELECT TO authenticated
  USING (
    (select auth.uid()) = id
    OR private.is_platform_admin()
  );

-- RPC annuaire délégués vérifiés (sans CNI, sans email, sans téléphone personnel)
CREATE OR REPLACE FUNCTION public.get_verified_delegates_directory()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(d) ORDER BY d.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      del.id,
      del.delegate_code,
      del.first_name,
      del.last_name,
      del.city,
      del.avatar_url,
      del.is_verified,
      del.verification_status,
      del.created_at,
      coalesce((
        SELECT jsonb_agg(dl.lab_name ORDER BY dl.lab_name)
        FROM public.delegate_labs dl
        WHERE dl.delegate_id = del.id
      ), '[]'::jsonb) AS labs
    FROM public.delegates del
    WHERE del.verification_status = 'verified' OR del.is_verified = true
    ORDER BY del.created_at DESC
    LIMIT 200
  ) d;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_verified_delegates_directory() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_verified_delegates_directory() TO authenticated;

-- RPC ciblée pour officines / grossistes ayant une interaction réelle avec ces délégués (zéro `cni_number`, zéro `email`)
CREATE OR REPLACE FUNCTION public.get_partner_delegates_info(p_delegate_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_res jsonb;
BEGIN
  IF v_uid IS NULL OR p_delegate_ids IS NULL OR array_length(p_delegate_ids, 1) IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(d)), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      del.id,
      del.delegate_code,
      del.first_name,
      del.last_name,
      del.phone,
      del.whatsapp,
      del.avatar_url,
      del.pro_card_number,
      del.city,
      del.is_verified,
      del.verification_status
    FROM public.delegates del
    WHERE del.id = ANY(p_delegate_ids)
      AND (
        del.id = v_uid
        OR private.is_platform_admin()
        OR EXISTS (
          SELECT 1 FROM public.visit_requests vr
          WHERE vr.delegate_id = del.id AND vr.pharmacy_id = v_uid
        )
        OR EXISTS (
          SELECT 1 FROM public.promotion_targets pt
          JOIN public.delegate_promotions dp ON dp.id = pt.promotion_id
          WHERE dp.delegate_id = del.id AND pt.pharmacy_id = v_uid
        )
        OR EXISTS (
          SELECT 1 FROM public.wholesaler_orders wo
          WHERE wo.delegate_id = del.id AND (wo.wholesaler_id = v_uid OR wo.pharmacy_id = v_uid)
        )
      )
    LIMIT 100
  ) d;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_partner_delegates_info(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_partner_delegates_info(uuid[]) TO authenticated;

-- ── 4. PROTECTION PII `public.wholesalers` & ANNUAIRE B2B SÉCURISÉ (C2) ──────
DROP POLICY IF EXISTS "wholesalers_read_all" ON public.wholesalers;
DROP POLICY IF EXISTS "wholesalers_owner_select" ON public.wholesalers;

CREATE POLICY "wholesalers_owner_select" ON public.wholesalers
  FOR SELECT TO authenticated
  USING (
    (select auth.uid()) = id
    OR private.is_platform_admin()
  );

-- RPC annuaire grossistes B2B (accessible aux comptes pro authentifiés uniquement, zéro email/rccm/tax_id privés)
CREATE OR REPLACE FUNCTION public.get_public_wholesalers_directory()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(w) ORDER BY w.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      id,
      wholesaler_code,
      company_name,
      license_number,
      phone,
      whatsapp,
      city,
      quarter,
      address,
      lat,
      lng,
      delivery_zones,
      min_order_amount,
      delivery_delay_hours,
      opening_hours,
      status,
      avatar_url,
      is_verified,
      verification_status,
      created_at
    FROM public.wholesalers
    WHERE verification_status = 'verified' OR is_verified = true
    ORDER BY created_at DESC
    LIMIT 100
  ) w;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_wholesalers_directory() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_public_wholesalers_directory() TO authenticated;

-- ── 5. DURCISSEMENT `public.delegate_samples` (C2 : suppression `IS NULL`) ───
DROP POLICY IF EXISTS "del_samples_rw" ON public.delegate_samples;
DROP POLICY IF EXISTS "del_samples_owner_all" ON public.delegate_samples;

CREATE POLICY "del_samples_owner_all" ON public.delegate_samples
  FOR ALL TO authenticated
  USING (
    delegate_id = (select auth.uid())::text
    OR private.is_platform_admin()
  )
  WITH CHECK (
    delegate_id = (select auth.uid())::text
    OR private.is_platform_admin()
  );
