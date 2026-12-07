-- ============================================================================
-- Pharma-Garde v33.0 — Durcissement Audit 7 Décembre & Connecteur Stock PUSH
-- ────────────────────────────────────────────────────────────────────────────
-- Corrige les constats SQL / Sécurité du Chapitre 1 bis :
--   1. Point 1  : Restriction colonnes sensibles de `public.pharmacies` pour
--                 `authenticated` (`email`, `license_number`, `manager_name`,
--                 `subscription_*`, `insurance_conventions`) + RPC propriétaires
--                 `pharmacy_get_my_profile()` & `pharmacy_update_my_conventions()`
--   2. Point 6  : Connecteur officine PUSH HTTPS (`pharmacy_private` hash +
--                 RPC `pharmacy_save_connector_key`, `pharmacy_get_connector_status`,
--                 `server_push_pharmacy_stock` réservée à `service_role`)
--   3. Point 9  : Plafonds anti-abus étendus dans `patient_create_request`
--                 (session_id: 20/h, téléphone: 25/h, référence Pass 24h: 30/24h)
--   4. Point 12 : `REVOKE ALL` sur toutes les fonctions déclencheurs (`RETURNS
--                 trigger`) du schéma `public` pour `PUBLIC, anon, authenticated`
--
-- 100 % IDEMPOTENT & RÉTRO-COMPATIBLE.
-- ============================================================================

-- ── 1. CONFIDENTIALITÉ COLONNES PRIVÉES `public.pharmacies` (POINT 1) ───────
-- Aucun compte `authenticated` tiers (délégué, grossiste, autre officine) ne
-- doit pouvoir lire email, license_number, manager_name, subscription_* ou
-- insurance_conventions des autres officines.
REVOKE SELECT ON public.pharmacies FROM anon, authenticated;

GRANT SELECT (
  id, name, address, city, quarter, phone, whatsapp,
  lat, lng, status, hours, services, is_open, is_on_duty,
  rating, landmark, verification_status, created_at
) ON public.pharmacies TO anon, authenticated;

-- Lecture complète strictement limitée à son propre profil officine
CREATE OR REPLACE FUNCTION public.pharmacy_get_my_profile()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.pharmacies%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_row
  FROM public.pharmacies
  WHERE id = v_uid;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_my_profile() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_my_profile() TO authenticated;

-- Mise à jour atomique et vérifiée des conventions d'assurance du titulaire
CREATE OR REPLACE FUNCTION public.pharmacy_update_my_conventions(p_conventions jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clean jsonb := COALESCE(p_conventions, '{}'::jsonb);
  v_updated uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Session officine authentifiée requise.';
  END IF;
  IF jsonb_typeof(v_clean) <> 'object' THEN
    RAISE EXCEPTION 'Format des conventions invalide (objet JSON requis).';
  END IF;

  UPDATE public.pharmacies
  SET insurance_conventions = v_clean
  WHERE id = v_uid
  RETURNING id INTO v_updated;

  IF v_updated IS NULL THEN
    RAISE EXCEPTION 'Profil officine introuvable pour ce compte.';
  END IF;

  RETURN jsonb_build_object('ok', true, 'pharmacy_id', v_updated, 'insurance_conventions', v_clean);
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_update_my_conventions(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_update_my_conventions(jsonb) TO authenticated;


-- ── 2. CONNECTEUR OFFICINE EN MODE PUSH HTTPS (POINT 6) ─────────────────────
ALTER TABLE public.pharmacy_private
  ADD COLUMN IF NOT EXISTS connector_key_hash text,
  ADD COLUMN IF NOT EXISTS connector_key_prefix text,
  ADD COLUMN IF NOT EXISTS last_sync_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sync_count integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_sync_source text DEFAULT 'local_daemon',
  ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pharmacy_private_key_hash
  ON public.pharmacy_private (connector_key_hash)
  WHERE connector_key_hash IS NOT NULL;

-- Durcir la politique RLS `pharmacy_private` avec `(select auth.uid())` et `TO authenticated`
ALTER TABLE public.pharmacy_private ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "private_owner_all" ON public.pharmacy_private;
CREATE POLICY "private_owner_all" ON public.pharmacy_private
  FOR ALL TO authenticated
  USING ((SELECT auth.uid()) = pharmacy_id)
  WITH CHECK ((SELECT auth.uid()) = pharmacy_id);

-- Enregistre uniquement le hash SHA-256 + préfixe masqué de la clé connecteur (jamais la clé en clair)
CREATE OR REPLACE FUNCTION public.pharmacy_save_connector_key(
  p_key_hash text,
  p_key_prefix text DEFAULT NULL,
  p_source text DEFAULT 'daemon_push'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_hash text := lower(trim(coalesce(p_key_hash, '')));
  v_prefix text := left(trim(coalesce(p_key_prefix, 'PG-PH-...')), 24);
  v_source text := left(trim(coalesce(p_source, 'daemon_push')), 40);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Session officine authentifiée requise.';
  END IF;
  IF v_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'Empreinte SHA-256 de clé connecteur invalide.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pharmacies WHERE id = v_uid) THEN
    RAISE EXCEPTION 'Compte non rattaché à une officine.';
  END IF;

  INSERT INTO public.pharmacy_private (
    pharmacy_id, connector_key_hash, connector_key_prefix,
    last_sync_source, is_active, updated_at
  ) VALUES (
    v_uid, v_hash, v_prefix, v_source, true, now()
  )
  ON CONFLICT (pharmacy_id) DO UPDATE SET
    connector_key_hash = EXCLUDED.connector_key_hash,
    connector_key_prefix = EXCLUDED.connector_key_prefix,
    last_sync_source = EXCLUDED.last_sync_source,
    is_active = true,
    updated_at = now();

  RETURN jsonb_build_object(
    'ok', true,
    'key_prefix', v_prefix,
    'is_active', true,
    'updated_at', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_save_connector_key(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_save_connector_key(text, text, text) TO authenticated;

-- Statut du connecteur (supervision : date dernière synchro, nombre d'articles, état actif)
CREATE OR REPLACE FUNCTION public.pharmacy_get_connector_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.pharmacy_private%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('has_key', false, 'is_active', false);
  END IF;

  SELECT * INTO v_row
  FROM public.pharmacy_private
  WHERE pharmacy_id = v_uid;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'has_key', false,
      'key_prefix', null,
      'last_sync_at', null,
      'last_sync_count', 0,
      'last_sync_source', null,
      'is_active', false
    );
  END IF;

  RETURN jsonb_build_object(
    'has_key', (v_row.connector_key_hash IS NOT NULL),
    'key_prefix', v_row.connector_key_prefix,
    'last_sync_at', v_row.last_sync_at,
    'last_sync_count', coalesce(v_row.last_sync_count, 0),
    'last_sync_source', v_row.last_sync_source,
    'is_active', coalesce(v_row.is_active, true)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_connector_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_connector_status() TO authenticated;

-- Ingestion transactionnelle du stock poussé par l'Edge Function `pharmacy-stock-webhook` (service_role uniquement)
CREATE OR REPLACE FUNCTION public.server_push_pharmacy_stock(
  p_pharmacy_id uuid,
  p_items jsonb,
  p_source text DEFAULT 'daemon_push'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_item jsonb;
  v_name text;
  v_key text;
  v_qty integer;
  v_price integer;
  v_in_stock boolean;
  v_insured boolean;
  v_cat text;
  v_synced integer := 0;
  v_ruptures integer := 0;
  v_now timestamptz := now();
BEGIN
  IF p_pharmacy_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Identifiant officine manquant.');
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Tableau items JSON requis.');
  END IF;
  IF jsonb_array_length(p_items) = 0 OR jsonb_array_length(p_items) > 500 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Lot invalide : entre 1 et 500 articles par envoi.');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.pharmacies WHERE id = p_pharmacy_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Officine introuvable.');
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_name := left(trim(coalesce(v_item->>'name', v_item->>'product_name', '')), 140);
    IF v_name = '' THEN
      CONTINUE;
    END IF;
    v_key := lower(regexp_replace(v_name, '\s+', ' ', 'g'));
    v_qty := CASE
      WHEN (v_item->>'quantity') ~ '^-?\d+$' THEN greatest(0, (v_item->>'quantity')::integer)
      WHEN (v_item->>'stock') ~ '^-?\d+$' THEN greatest(0, (v_item->>'stock')::integer)
      ELSE NULL
    END;
    v_price := CASE
      WHEN (v_item->>'price') ~ '^\d+(\.\d+)?$' THEN greatest(0, round((v_item->>'price')::numeric)::integer)
      WHEN (v_item->>'unit_price') ~ '^\d+(\.\d+)?$' THEN greatest(0, round((v_item->>'unit_price')::numeric)::integer)
      ELSE 0
    END;
    v_in_stock := CASE
      WHEN v_qty IS NOT NULL THEN v_qty > 0
      WHEN lower(coalesce(v_item->>'status', '')) IN ('rupture', 'out_of_stock', 'false') THEN false
      WHEN (v_item ? 'in_stock') THEN coalesce((v_item->>'in_stock')::boolean, true)
      ELSE true
    END;
    v_insured := coalesce((v_item->>'insured')::boolean, true);
    v_cat := left(nullif(trim(coalesce(v_item->>'category', '')), ''), 60);

    INSERT INTO public.pharmacy_stock (
      pharmacy_id, product_name, product_key, in_stock, insured,
      category, unit_price, quantity, updated_at
    ) VALUES (
      p_pharmacy_id, v_name, v_key, v_in_stock, v_insured,
      v_cat, v_price, coalesce(v_qty, CASE WHEN v_in_stock THEN 1 ELSE 0 END), v_now
    )
    ON CONFLICT (pharmacy_id, product_key) DO UPDATE SET
      product_name = EXCLUDED.product_name,
      in_stock = EXCLUDED.in_stock,
      insured = EXCLUDED.insured,
      category = COALESCE(EXCLUDED.category, public.pharmacy_stock.category),
      unit_price = CASE WHEN EXCLUDED.unit_price > 0 THEN EXCLUDED.unit_price ELSE public.pharmacy_stock.unit_price END,
      quantity = EXCLUDED.quantity,
      updated_at = v_now;

    v_synced := v_synced + 1;
    IF NOT v_in_stock THEN
      v_ruptures := v_ruptures + 1;
    END IF;
  END LOOP;

  UPDATE public.pharmacy_private
  SET last_sync_at = v_now,
      last_sync_count = v_synced,
      last_sync_source = left(coalesce(p_source, 'daemon_push'), 40),
      updated_at = v_now
  WHERE pharmacy_id = p_pharmacy_id;

  RETURN jsonb_build_object(
    'ok', true,
    'synced', v_synced,
    'ruptures', v_ruptures,
    'synced_at', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.server_push_pharmacy_stock(uuid, jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_push_pharmacy_stock(uuid, jsonb, text) TO service_role;


-- ── 3. ANTI-ABUS RENFORCÉ `patient_create_request` (POINT 9) ────────────────
-- Plafonds cumulés :
--   • 20 requêtes / 1 heure par session_id
--   • 25 requêtes / 1 heure par numéro de téléphone normalisé
--   • 30 requêtes / 24 heures par référence de Pass 24h payé (anti-partage de Pass)
CREATE OR REPLACE FUNCTION public.patient_create_request(
  p_session_id text,
  p_medicines text[],
  p_user_lat double precision DEFAULT NULL::double precision,
  p_user_lng double precision DEFAULT NULL::double precision,
  p_radius integer DEFAULT 5,
  p_user_phone text DEFAULT NULL::text,
  p_insurance_name text DEFAULT NULL::text,
  p_payment_ref text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_pay_ref text := trim(coalesce(p_payment_ref, ''));
  v_phone_clean text := left(nullif(trim(coalesce(p_user_phone, '')), ''), 20);
  v_phone_norm text := regexp_replace(coalesce(p_user_phone, ''), '\D', '', 'g');
  v_is_admin boolean := false;
  v_pass_ref text;
  v_pass_meta jsonb;
  v_recent_sid integer := 0;
  v_recent_phone integer := 0;
  v_pass_rl jsonb;
  v_meds_clean text[];
  v_row public.requests%ROWTYPE;
BEGIN
  IF v_sid !~ '^[A-Za-z0-9_\-]{20,80}$' THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (format alphanumérique 20–80 caractères requis).';
  END IF;

  IF length(v_phone_norm) > 9 AND left(v_phone_norm, 3) = '237' THEN
    v_phone_norm := substr(v_phone_norm, 4);
  ELSIF length(v_phone_norm) > 9 AND left(v_phone_norm, 5) = '00237' THEN
    v_phone_norm := substr(v_phone_norm, 6);
  END IF;

  SELECT array_agg(m_clean ORDER BY first_ord)
  INTO v_meds_clean
  FROM (
    SELECT min(ord) AS first_ord,
           (array_agg(left(trim(val), 80) ORDER BY ord))[1] AS m_clean
    FROM unnest(coalesce(p_medicines, '{}'::text[])) WITH ORDINALITY AS t(val, ord)
    WHERE trim(coalesce(val, '')) <> ''
    GROUP BY lower(trim(val))
  ) sub;

  IF v_meds_clean IS NULL OR array_length(v_meds_clean, 1) IS NULL OR array_length(v_meds_clean, 1) > 30 THEN
    RAISE EXCEPTION 'Liste de médicaments invalide (1 à 30 médicaments, max 80 caractères chacun).';
  END IF;

  v_is_admin := private.is_platform_admin();

  IF NOT v_is_admin THEN
    SELECT p.reference, p.metadata
    INTO v_pass_ref, v_pass_meta
    FROM public.payments p
    WHERE lower(coalesce(p.status, '')) IN ('successful', 'complete', 'completed', 'paid')
      AND coalesce(p.amount, 0) >= 100
      AND lower(coalesce(p.metadata->>'type', '')) = 'client_pass_24h'
      AND coalesce(
        CASE
          WHEN (p.metadata->>'confirmed_at') ~ '^\d{4}-\d{2}-\d{2}T'
            THEN (p.metadata->>'confirmed_at')::timestamptz
          ELSE NULL
        END,
        p.updated_at,
        p.created_at
      ) > now() - interval '24 hours'
      AND (
        p.metadata->>'session_id' = v_sid
        OR (
          v_pay_ref <> ''
          AND p.reference = v_pay_ref
          AND (
            p.metadata->>'session_id' IS NULL
            OR p.metadata->>'session_id' = ''
            OR p.metadata->>'session_id' = v_sid
          )
        )
      )
    ORDER BY p.updated_at DESC NULLS LAST, p.created_at DESC
    LIMIT 1;

    IF v_pass_ref IS NULL THEN
      RAISE EXCEPTION 'Pass 24h actif (100 FCFA) requis pour envoyer votre recherche aux pharmacies.';
    END IF;

    IF coalesce(v_pass_meta->>'session_id', '') = '' THEN
      UPDATE public.payments
      SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('session_id', v_sid)
      WHERE reference = v_pass_ref
        AND coalesce(metadata->>'session_id', '') = '';
    END IF;

    -- Plafond anti-partage : max 30 requêtes / 24h par référence de Pass payé
    v_pass_rl := public.server_check_rate_limit('req_pass:' || v_pass_ref, 30, 86400, 'fail');
    IF coalesce((v_pass_rl->>'blocked')::boolean, false) THEN
      RAISE EXCEPTION 'Limite quotidienne atteinte pour ce Pass 24h (30 recherches par 24 heures).';
    END IF;
  END IF;

  -- Plafond par jeton de session (20 / heure)
  SELECT count(*) INTO v_recent_sid
  FROM public.requests
  WHERE session_id = v_sid
    AND created_at > now() - interval '1 hour';

  IF v_recent_sid >= 20 THEN
    RAISE EXCEPTION 'Trop de requêtes envoyées récemment. Veuillez patienter quelques minutes.';
  END IF;

  -- Plafond par numéro de téléphone normalisé (25 / heure)
  IF length(v_phone_norm) >= 8 THEN
    SELECT count(*) INTO v_recent_phone
    FROM public.requests
    WHERE right(regexp_replace(coalesce(user_phone, ''), '\D', '', 'g'), 9) = right(v_phone_norm, 9)
      AND created_at > now() - interval '1 hour';

    IF v_recent_phone >= 25 THEN
      RAISE EXCEPTION 'Trop de requêtes associées à ce numéro sur la dernière heure. Patientez quelques minutes.';
    END IF;
  END IF;

  INSERT INTO public.requests (
    medicines, user_lat, user_lng, radius, status,
    session_id, user_phone, insurance_name, expires_at, created_at
  ) VALUES (
    v_meds_clean,
    p_user_lat,
    p_user_lng,
    least(greatest(coalesce(p_radius, 5), 1), 100),
    'pending',
    v_sid,
    v_phone_clean,
    left(nullif(trim(coalesce(p_insurance_name, '')), ''), 100),
    now() + interval '2 hours',
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text, text) TO anon, authenticated;


-- ── 4. VERROUILLAGE DE TOUTES LES FONCTIONS DÉCLENCHEURS (POINT 12) ─────────
-- Retire le droit EXECUTE à PUBLIC, anon et authenticated sur toutes les
-- fonctions `RETURNS trigger` du schéma `public` (inutile via PostgREST).
DO $$
DECLARE
  v_fn record;
BEGIN
  FOR v_fn IN
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prorettype = 'pg_catalog.trigger'::regtype
  LOOP
    EXECUTE format(
      'REVOKE ALL ON FUNCTION %I.%I(%s) FROM PUBLIC, anon, authenticated;',
      v_fn.nspname, v_fn.proname, v_fn.args
    );
  END LOOP;
END;
$$;
