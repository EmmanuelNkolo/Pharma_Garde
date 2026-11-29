-- ============================================================================
-- Pharma-Garde v25.0 — Durcissement Complet Espace Labos & Hôpitaux
-- ----------------------------------------------------------------------------
-- Résout intégralement les constats serveur & SQL de l'audit Labos & Hôpitaux :
--   C1/E1 : RPC transactionnelle `server_publish_lab_result` (service_role)
--           liant `lab_analysis_orders` + `patient_medical_records` +
--           `patient_access_audit` + `last_sync_at` en 1 seule transaction,
--           vérifiant `health_facilities.verification_status = 'verified'`
--           et lisant `facility_type` exclusivement depuis la base.
--   C2    : Création de `public.facility_bookings` (table manquante en prod !)
--           + RLS propriétaire/patient + RPC `patient_book_facility_service`
--           (anti-spam 5/h, date future, établissement `verified` uniquement)
--           + RPC `patient_get_facility_bookings`.
--   C3    : Suppression `facilities_public_read` (fuite PII `email`/`user_id`)
--           + `facilities_owner_select` + RPC `get_public_facilities_directory`
--           filtrée `WHERE verification_status = 'verified'` sans aucune PII.
--   E3    : RPC `facility_publish_lab_result` (authenticated) permettant à
--           l'UI web de résoudre `patient_user_id` lors du dépôt DMP et de
--           garantir la cohérence transactionnelle avec `lab_analysis_orders`.
--   • 100 % IDEMPOTENT : ré-exécutable sans erreur.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ── 1. COLONNES COMPLÉMENTAIRES ──────────────────────────────────────────────
ALTER TABLE public.health_facilities
  ADD COLUMN IF NOT EXISTS cgu_accepted_at timestamptz;

ALTER TABLE public.facility_api_connectors
  ADD COLUMN IF NOT EXISTS rotated_at timestamptz;

-- ── 2. PROTECTION PII `public.health_facilities` & ANNUAIRE PUBLIC VÉRIFIÉ (C3) ─
DROP POLICY IF EXISTS "facilities_public_read" ON public.health_facilities;
DROP POLICY IF EXISTS "facilities_owner_select" ON public.health_facilities;

CREATE POLICY "facilities_owner_select" ON public.health_facilities
  FOR SELECT TO authenticated
  USING (
    user_id = (select auth.uid())
    OR id = (select auth.uid())::text
    OR private.is_platform_admin()
  );

CREATE OR REPLACE FUNCTION public.get_public_facilities_directory()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_res jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(row_to_json(f) ORDER BY f.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      id,
      facility_type,
      name,
      license_number,
      city,
      quarter,
      address,
      lat,
      lng,
      phone,
      whatsapp,
      opening_hours,
      emergency_24_7,
      home_sampling,
      online_results,
      services,
      promotions,
      verification_status,
      created_at
    FROM public.health_facilities
    WHERE verification_status = 'verified'
    ORDER BY created_at DESC
    LIMIT 200
  ) f;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_facilities_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_facilities_directory() TO anon, authenticated;

-- ── 3. TABLE `public.facility_bookings` & RPCs RÉSERVATIONS PATIENTS (C2) ────
CREATE TABLE IF NOT EXISTS public.facility_bookings (
  id                 text PRIMARY KEY,
  facility_id        text NOT NULL,
  facility_user_id   uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  facility_name      text NOT NULL,
  patient_session_id text,
  patient_user_id    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  patient_name       text NOT NULL,
  patient_phone      text,
  service_name       text NOT NULL,
  service_price      integer NOT NULL DEFAULT 0,
  home_sampling      boolean NOT NULL DEFAULT false,
  preferred_date     timestamptz,
  notes              text DEFAULT '',
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_fac_bookings_facility ON public.facility_bookings (facility_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fac_bookings_fac_uid ON public.facility_bookings (facility_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fac_bookings_patient_sid ON public.facility_bookings (patient_session_id, created_at DESC);

ALTER TABLE public.facility_bookings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "fac_bookings_participants_select" ON public.facility_bookings;
CREATE POLICY "fac_bookings_participants_select" ON public.facility_bookings
  FOR SELECT TO authenticated
  USING (
    patient_user_id = (select auth.uid())
    OR facility_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.health_facilities f
      WHERE f.id = facility_bookings.facility_id
        AND (f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
    )
    OR private.is_platform_admin()
  );

DROP POLICY IF EXISTS "fac_bookings_facility_update" ON public.facility_bookings;
CREATE POLICY "fac_bookings_facility_update" ON public.facility_bookings
  FOR UPDATE TO authenticated
  USING (
    facility_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.health_facilities f
      WHERE f.id = facility_bookings.facility_id
        AND (f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
    )
    OR private.is_platform_admin()
  )
  WITH CHECK (
    facility_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.health_facilities f
      WHERE f.id = facility_bookings.facility_id
        AND (f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
    )
    OR private.is_platform_admin()
  );

CREATE OR REPLACE FUNCTION public.patient_book_facility_service(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_fac_id text := trim(coalesce(p_payload->>'facility_id', ''));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 120);
  v_svc_name text := left(trim(coalesce(p_payload->>'service_name', '')), 160);
  v_sid text := nullif(trim(coalesce(p_payload->>'patient_session_id', '')), '');
  v_uid uuid := (select auth.uid());
  v_pref_dt timestamptz;
  v_fac public.health_facilities%ROWTYPE;
  v_recent_cnt integer := 0;
  v_row public.facility_bookings%ROWTYPE;
BEGIN
  IF v_fac_id = '' OR v_pat_name = '' OR v_svc_name = '' THEN
    RAISE EXCEPTION 'Établissement, nom du patient et service/examen requis.';
  END IF;

  SELECT * INTO v_fac
  FROM public.health_facilities
  WHERE id = v_fac_id AND verification_status = 'verified'
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Établissement agréé MINSANTE introuvable pour cette réservation.';
  END IF;

  BEGIN
    v_pref_dt := coalesce((p_payload->>'preferred_date')::timestamptz, now() + interval '24 hours');
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Date souhaitée invalide.';
  END;

  IF v_pref_dt < now() - interval '10 minutes' OR v_pref_dt > now() + interval '180 days' THEN
    RAISE EXCEPTION 'La date de réservation doit être comprise entre aujourd''hui et 6 mois.';
  END IF;

  -- Anti-spam : max 5 réservations/heure par session ou compte patient
  SELECT count(*) INTO v_recent_cnt
  FROM public.facility_bookings
  WHERE created_at > now() - interval '1 hour'
    AND (
      (v_uid IS NOT NULL AND patient_user_id = v_uid)
      OR (v_sid IS NOT NULL AND patient_session_id = v_sid)
    );

  IF v_recent_cnt >= 5 THEN
    RAISE EXCEPTION 'Trop de demandes récentes. Veuillez patienter avant de réessayer.';
  END IF;

  INSERT INTO public.facility_bookings (
    id, facility_id, facility_user_id, facility_name,
    patient_session_id, patient_user_id, patient_name, patient_phone,
    service_name, service_price, home_sampling, preferred_date, notes, status, created_at, updated_at
  ) VALUES (
    'fbk_' || floor(extract(epoch from now()) * 1000)::bigint::text || '_' || substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6),
    v_fac.id,
    v_fac.user_id,
    v_fac.name,
    v_sid,
    v_uid,
    v_pat_name,
    left(nullif(trim(coalesce(p_payload->>'patient_phone', '')), ''), 25),
    v_svc_name,
    greatest(0, coalesce((p_payload->>'service_price')::integer, 0)),
    coalesce((p_payload->>'home_sampling')::boolean, false),
    v_pref_dt,
    left(coalesce(p_payload->>'notes', ''), 500),
    'pending',
    now(),
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_book_facility_service(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_book_facility_service(jsonb) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.patient_get_facility_bookings(p_session_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_uid uuid := (select auth.uid());
  v_res jsonb;
BEGIN
  IF v_uid IS NULL AND length(v_sid) < 20 THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(b) ORDER BY b.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT *
    FROM public.facility_bookings
    WHERE (v_uid IS NOT NULL AND patient_user_id = v_uid)
       OR (length(v_sid) >= 20 AND patient_session_id = v_sid)
    ORDER BY created_at DESC
    LIMIT 50
  ) b;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.patient_get_facility_bookings(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_get_facility_bookings(text) TO anon, authenticated;

-- ── 4. RPC TRANSACTIONNELLE WEBHOOK SIL/SIH (`service_role` uniquement) (C1, E1) ─
CREATE OR REPLACE FUNCTION public.server_publish_lab_result(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_connector_id uuid := (p_payload->>'connector_id')::uuid;
  v_conn public.facility_api_connectors%ROWTYPE;
  v_fac public.health_facilities%ROWTYPE;
  v_fac_type text;
  v_order_code text := trim(coalesce(p_payload->>'order_code', ''));
  v_pat_code text := upper(trim(coalesce(p_payload->>'patient_code', '')));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', 'Patient')), 120);
  v_pat_phone text := nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 25), '');
  v_exam_cat text := left(coalesce(nullif(trim(p_payload->>'exam_category'), ''), 'biochimie'), 60);
  v_exam_name text := left(coalesce(nullif(trim(p_payload->>'exam_name'), ''), 'Résultat d''Analyse Médicale'), 200);
  v_params jsonb := coalesce(p_payload->'parameters', '[]'::jsonb);
  v_conclusion text := left(coalesce(p_payload->>'conclusion', ''), 2000);
  v_val_name text := left(coalesce(nullif(trim(p_payload->>'validator_name'), ''), 'Biologiste / Médecin Validateur'), 120);
  v_val_lic text := left(coalesce(p_payload->>'validator_license', ''), 80);
  v_src_sys text := left(coalesce(nullif(trim(p_payload->>'source_system'), ''), 'sil_webhook'), 40);
  v_ext_id text := left(coalesce(nullif(trim(p_payload->>'external_sample_id'), ''), v_order_code), 80);
  v_hash text := trim(coalesce(p_payload->>'integrity_hash', ''));
  v_now timestamptz := now();
  v_prof public.patient_profiles%ROWTYPE;
  v_resolved_uid uuid := NULL;
  v_resolved_code text := NULL;
  v_order_id uuid;
  v_dmp_id uuid := NULL;
  v_is_imaging boolean := false;
BEGIN
  SELECT * INTO v_conn
  FROM public.facility_api_connectors
  WHERE id = v_connector_id AND is_active = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CONNECTOR_INACTIVE', 'error', 'Connecteur SIL/SIH introuvable ou inactif.');
  END IF;

  SELECT * INTO v_fac
  FROM public.health_facilities
  WHERE id = v_conn.facility_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FACILITY_NOT_FOUND', 'error', 'Établissement associé introuvable.');
  END IF;

  IF v_fac.verification_status <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FACILITY_NOT_VERIFIED', 'error', 'Établissement non encore vérifié MINSANTE : publication SIL bloquée.');
  END IF;

  -- Lire `facility_type` EXCLUSIVEMENT depuis `public.health_facilities` (anti-spoofing C1)
  v_fac_type := CASE
    WHEN v_fac.facility_type IN ('laboratory', 'hospital', 'clinic', 'imaging') THEN v_fac.facility_type
    ELSE 'laboratory'
  END;

  -- Résolution patient_profiles uniquement si `auto_notify_patient = true` et code souverain fourni
  IF v_conn.auto_notify_patient AND v_pat_code <> '' THEN
    SELECT * INTO v_prof
    FROM public.patient_profiles
    WHERE patient_code = v_pat_code
    LIMIT 1;
    IF FOUND THEN
      v_resolved_uid := v_prof.user_id;
      v_resolved_code := v_prof.patient_code;
      v_pat_name := coalesce(nullif(trim(v_prof.full_name), ''), v_pat_name);
    END IF;
  END IF;

  INSERT INTO public.lab_analysis_orders (
    order_code, facility_id, facility_user_id, facility_name, facility_type,
    patient_code, patient_name, patient_phone, exam_category, exam_name,
    status, parameters_json, conclusion, validator_name, validator_license,
    source_system, external_sample_id, integrity_hash, published_at, patient_notified_at
  ) VALUES (
    v_order_code, v_fac.id, v_fac.user_id, v_fac.name, v_fac_type,
    coalesce(v_resolved_code, nullif(v_pat_code, '')), v_pat_name, v_pat_phone, v_exam_cat, v_exam_name,
    'published', v_params, v_conclusion, v_val_name, v_val_lic,
    v_src_sys, v_ext_id, v_hash, v_now,
    CASE WHEN v_resolved_uid IS NOT NULL THEN v_now ELSE NULL END
  )
  RETURNING id INTO v_order_id;

  IF v_resolved_uid IS NOT NULL AND v_resolved_code IS NOT NULL THEN
    v_is_imaging := lower(v_exam_cat) LIKE '%imagerie%' OR v_exam_name ~* '(scanner|irm|radio|echo|écho)';

    INSERT INTO public.patient_medical_records (
      patient_code, patient_user_id, category, title, summary,
      issuer_type, issuer_id, issuer_name, occurred_at,
      source_system, external_ref, content_json, integrity_hash, is_read, notified_at
    ) VALUES (
      v_resolved_code, v_resolved_uid,
      CASE WHEN v_is_imaging THEN 'imaging' ELSE 'lab_result' END,
      v_exam_name,
      coalesce(nullif(v_conclusion, ''), jsonb_array_length(v_params)::text || ' paramètre(s) validé(s) par ' || v_fac.name),
      v_fac_type, v_fac.id, v_fac.name, v_now,
      v_src_sys, v_order_code,
      jsonb_build_object(
        'order_code', v_order_code,
        'exam_category', v_exam_cat,
        'parameters', v_params,
        'conclusion', v_conclusion,
        'validator_name', v_val_name,
        'validator_license', v_val_lic
      ),
      v_hash, false, v_now
    )
    RETURNING id INTO v_dmp_id;

    INSERT INTO public.patient_access_audit (
      patient_code, patient_user_id, actor_role, actor_name, actor_id, action, details
    ) VALUES (
      v_resolved_code, v_resolved_uid, v_fac_type, v_fac.name, v_fac.id,
      'PUSH_LAB_RESULT',
      'Résultat ' || v_order_code || ' (' || v_exam_name || ') téléversé via SIL/SIH.'
    );
  END IF;

  UPDATE public.facility_api_connectors
  SET last_sync_at = v_now, updated_at = v_now
  WHERE id = v_conn.id;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'order_code', v_order_code,
    'dmp_record_id', v_dmp_id,
    'published_at', v_now
  );
EXCEPTION WHEN unique_violation THEN
  RETURN jsonb_build_object('ok', false, 'code', 'DUPLICATE_ORDER_CODE', 'error', 'Le code résultat ' || v_order_code || ' existe déjà.');
END;
$$;

REVOKE ALL ON FUNCTION public.server_publish_lab_result(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_publish_lab_result(jsonb) TO service_role;

-- ── 5. RPC AUTHENTIFIÉE UI WEB : PUBLICATION ANALYSE + RÉSOLUTION DMP (E3) ───
CREATE OR REPLACE FUNCTION public.facility_publish_lab_result(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_fac public.health_facilities%ROWTYPE;
  v_fac_type text;
  v_status text := CASE WHEN (p_payload->>'status') = 'published' THEN 'published' ELSE 'draft' END;
  v_order_code text := trim(coalesce(p_payload->>'order_code', ''));
  v_pat_code text := upper(trim(coalesce(p_payload->>'patient_code', '')));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', 'Patient')), 120);
  v_pat_phone text := nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 25), '');
  v_exam_cat text := left(coalesce(nullif(trim(p_payload->>'exam_category'), ''), 'biochimie'), 60);
  v_exam_name text := left(coalesce(nullif(trim(p_payload->>'exam_name'), ''), 'Résultat d''Analyse Médicale'), 200);
  v_params jsonb := coalesce(p_payload->'parameters', '[]'::jsonb);
  v_conclusion text := left(coalesce(p_payload->>'conclusion', ''), 2000);
  v_val_name text := left(coalesce(nullif(trim(p_payload->>'validator_name'), ''), 'Biologiste / Médecin Validateur'), 120);
  v_val_lic text := left(coalesce(p_payload->>'validator_license', ''), 80);
  v_src_sys text := left(coalesce(nullif(trim(p_payload->>'source_system'), ''), 'web_portal'), 40);
  v_hash text := trim(coalesce(p_payload->>'integrity_hash', ''));
  v_now timestamptz := now();
  v_prof public.patient_profiles%ROWTYPE;
  v_resolved_uid uuid := NULL;
  v_resolved_code text := NULL;
  v_order_id uuid;
  v_dmp_id uuid := NULL;
  v_is_imaging boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED', 'error', 'Authentification établissement requise.');
  END IF;

  SELECT * INTO v_fac
  FROM public.health_facilities
  WHERE user_id = v_uid OR id = v_uid::text
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FACILITY_NOT_FOUND', 'error', 'Profil établissement introuvable.');
  END IF;

  IF v_status = 'published' AND v_fac.verification_status <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FACILITY_NOT_VERIFIED', 'error', 'Votre agrément MINSANTE doit être vérifié avant de publier un résultat au patient.');
  END IF;

  IF v_order_code = '' THEN
    v_order_code := 'LAB-' || to_char(v_now AT TIME ZONE 'UTC', 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8));
  END IF;

  v_fac_type := CASE
    WHEN v_fac.facility_type IN ('laboratory', 'hospital', 'clinic', 'imaging') THEN v_fac.facility_type
    ELSE 'laboratory'
  END;

  IF v_status = 'published' AND v_pat_code <> '' THEN
    SELECT * INTO v_prof
    FROM public.patient_profiles
    WHERE patient_code = v_pat_code
    LIMIT 1;
    IF FOUND THEN
      v_resolved_uid := v_prof.user_id;
      v_resolved_code := v_prof.patient_code;
    END IF;
  END IF;

  INSERT INTO public.lab_analysis_orders (
    order_code, facility_id, facility_user_id, facility_name, facility_type,
    patient_code, patient_name, patient_phone, exam_category, exam_name,
    status, parameters_json, conclusion, validator_name, validator_license,
    source_system, external_sample_id, integrity_hash,
    published_at, patient_notified_at
  ) VALUES (
    v_order_code, v_fac.id, v_fac.user_id, v_fac.name, v_fac_type,
    coalesce(v_resolved_code, nullif(v_pat_code, '')), v_pat_name, v_pat_phone, v_exam_cat, v_exam_name,
    v_status, v_params, v_conclusion, v_val_name, v_val_lic,
    v_src_sys, v_order_code, v_hash,
    CASE WHEN v_status = 'published' THEN v_now ELSE NULL END,
    CASE WHEN v_resolved_uid IS NOT NULL THEN v_now ELSE NULL END
  )
  ON CONFLICT (order_code) DO UPDATE SET
    status = EXCLUDED.status,
    parameters_json = EXCLUDED.parameters_json,
    conclusion = EXCLUDED.conclusion,
    published_at = coalesce(public.lab_analysis_orders.published_at, EXCLUDED.published_at),
    patient_notified_at = coalesce(public.lab_analysis_orders.patient_notified_at, EXCLUDED.patient_notified_at)
  WHERE public.lab_analysis_orders.facility_user_id = v_uid
  RETURNING id INTO v_order_id;

  IF v_status = 'published' AND v_resolved_uid IS NOT NULL AND v_resolved_code IS NOT NULL THEN
    v_is_imaging := lower(v_exam_cat) LIKE '%imagerie%' OR v_exam_name ~* '(scanner|irm|radio|echo|écho)';

    INSERT INTO public.patient_medical_records (
      patient_code, patient_user_id, category, title, summary,
      issuer_type, issuer_id, issuer_name, occurred_at,
      source_system, external_ref, content_json, integrity_hash, is_read, notified_at
    ) VALUES (
      v_resolved_code, v_resolved_uid,
      CASE WHEN v_is_imaging THEN 'imaging' ELSE 'lab_result' END,
      v_exam_name,
      coalesce(nullif(v_conclusion, ''), jsonb_array_length(v_params)::text || ' paramètre(s) validé(s) par ' || v_fac.name),
      v_fac_type, v_fac.id, v_fac.name, v_now,
      v_src_sys, v_order_code,
      jsonb_build_object(
        'order_code', v_order_code,
        'exam_category', v_exam_cat,
        'parameters', v_params,
        'conclusion', v_conclusion,
        'validator_name', v_val_name,
        'validator_license', v_val_lic
      ),
      v_hash, false, v_now
    )
    RETURNING id INTO v_dmp_id;

    INSERT INTO public.patient_access_audit (
      patient_code, patient_user_id, actor_role, actor_name, actor_id, action, details
    ) VALUES (
      v_resolved_code, v_resolved_uid, v_fac_type, v_fac.name, v_uid::text,
      'PUSH_LAB_RESULT',
      'Résultat ' || v_order_code || ' (' || v_exam_name || ') publié depuis le portail établissement.'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'order_code', v_order_code,
    'dmp_delivered', v_dmp_id IS NOT NULL,
    'published_at', CASE WHEN v_status = 'published' THEN v_now ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.facility_publish_lab_result(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.facility_publish_lab_result(jsonb) TO authenticated;
