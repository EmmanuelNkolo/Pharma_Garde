-- ============================================================================
-- Pharma-Garde v27.0 — Lot 1 : Migration Interconnexions, Alertes, Realtime & Géo
-- ----------------------------------------------------------------------------
-- Corrige l'intégralité des anomalies SQL / CHECK / RLS / Realtime confirmées
-- en production live sur Supabase (`kcbcvdinuhckrpotngbw`) :
--   1. Contraintes CHECK alignées avec toutes les RPC live :
--      • `reservations_status_check` (+ 'collected')
--      • `sync_scheduled_guard_status()` ('De Garde' -> 'guard')
--      • `medical_consultations_status_check` (+ 'active', 'completed')
--      • `lab_analysis_orders_status_check` (+ 'draft')
--      • `medical_prescriptions.patient_session_id` (DROP NOT NULL)
--   2. Cycle téléconsultation unifié (`patient_create_consultation`,
--      `doctor_accept_consultation`, `trg_protect_consultations_financial_fn`,
--      `consult_msgs_participants_insert`, `pmr_authenticated_insert`).
--   3. Réservations labo/hôpital & DMP :
--      • `patient_book_facility_service` (support réservations du jour même UTC+1)
--      • `facility_publish_lab_result` (zéro doublon DMP sur ré-édition + `dmp_record_id`)
--      • `pmr_owner_update` aligné sur `patient_code` + RPC `pro_push_dmp_record`
--      • RPC `patient_get_appointments(p_session_id)` pour suivi patient des RDV médecins
--   4. Sécurité B2B & Modération :
--      • `wholesalers.is_verified` DEFAULT false + protection dans `protect_privileged_profile_columns`
--      • Colonnes `verified_at` / `verified_by` sur les 5 tables pro (pour `admin-auth`)
--      • Durcissement SELECT RLS sur `wholesaler_catalog`, `wholesaler_campaigns`,
--        `pharmacy_peer_exchanges` (comptes pro uniquement) + protection colonnes
--        financières sur `wholesaler_orders` côté pharmacie
--      • `get_partner_delegates_info` enrichi (`direct_messages` + `b2b_messages`)
--   5. Realtime & Rayon rural 100 km Cameroun :
--      • Ajout de `public.facility_bookings` à la publication `supabase_realtime`
--      • Propagation Realtime des annulations `requests` (`status IN ('pending','cancelled')`)
--      • Alignement exact du rayon (1..100 km + tolérance 1 km) entre
--        `patient_create_request`, `is_pharmacy_in_request_radius` et `pharmacy_get_nearby_requests`
--   • 100 % IDEMPOTENT & RÉTROCOMPATIBLE avec les données existantes.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ── 1. COLONNES AUDIT DE VÉRIFICATION SUR LES 5 TABLES PRO ──────────────────
ALTER TABLE public.pharmacies
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text;

ALTER TABLE public.doctors
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text;

ALTER TABLE public.health_facilities
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text;

ALTER TABLE public.delegates
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text;

ALTER TABLE public.wholesalers
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text;

-- ── 2. ALIGNEMENT DES CONTRAINTES CHECK & COLONNES NULLABLES ────────────────
-- 2A. Réservations : autoriser 'collected' (utilisé par pharmacy_confirm_arrival & pharmacy_get_stats)
ALTER TABLE public.reservations
  DROP CONSTRAINT IF EXISTS reservations_status_check;

ALTER TABLE public.reservations
  ADD CONSTRAINT reservations_status_check
  CHECK (status IN ('active', 'expired', 'completed', 'collected', 'cancelled'));

-- 2B. Consultations médicales : unifier statuts v12 ('active_48h','closed') et v24 ('active','completed')
ALTER TABLE public.medical_consultations
  DROP CONSTRAINT IF EXISTS medical_consultations_status_check;

ALTER TABLE public.medical_consultations
  ADD CONSTRAINT medical_consultations_status_check
  CHECK (status IN ('searching', 'active', 'active_48h', 'prescribed', 'completed', 'closed', 'cancelled'));

-- 2C. Ordonnances externes : autoriser patient_session_id NULL
ALTER TABLE public.medical_prescriptions
  ALTER COLUMN patient_session_id DROP NOT NULL;

-- 2D. Ordres d'analyses labo : autoriser 'draft' (brouillon avant validation biologiste)
ALTER TABLE public.lab_analysis_orders
  DROP CONSTRAINT IF EXISTS lab_analysis_orders_status_check;

ALTER TABLE public.lab_analysis_orders
  ADD CONSTRAINT lab_analysis_orders_status_check
  CHECK (status IN ('draft', 'registered', 'in_progress', 'validated', 'published'));

-- 2E. Garde automatique officine : corriger 'De Garde' -> 'guard' (conforme à pharmacies_status_check)
CREATE OR REPLACE FUNCTION public.sync_scheduled_guard_status()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  UPDATE public.pharmacies p
  SET status = 'guard', is_on_duty = true, is_open = true
  WHERE EXISTS (
    SELECT 1 FROM public.pharmacy_guard_schedules g
    WHERE g.pharmacy_id = p.id::text
      AND COALESCE(g.auto_switch, true) = true
      AND now() BETWEEN g.start_at AND g.end_at
  )
  AND COALESCE(p.is_on_duty, false) = false;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated;
END;
$$;

-- ── 3. CYCLE TÉLÉCONSULTATION & PRESCRIPTIONS UNIFIÉ ────────────────────────
-- 3A. patient_create_consultation : laisser 'searching' même si médecin préféré pré-sélectionné
--     afin que le médecin puisse cliquer « Accepter & Encaisser 2 500 F » et démarrer les 48h.
CREATE OR REPLACE FUNCTION public.patient_create_consultation(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_payload->>'patient_session_id', ''));
  v_id  text := trim(coalesce(p_payload->>'id', ''));
  v_pay_ref text := trim(coalesce(p_payload->>'payment_ref', ''));
  v_doc_id text := nullif(trim(coalesce(p_payload->>'doctor_id', '')), '');
  v_doc_name text;
  v_is_admin boolean := false;
  v_paid_ok boolean := false;
  v_already_used boolean := false;
  v_row public.medical_consultations%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (entropie >= 20 caractères requise).';
  END IF;

  IF v_id = '' OR length(v_id) < 8 OR length(v_id) > 80 THEN
    v_id := 'CONS-' || floor(extract(epoch from now()) * 1000)::bigint::text || '-' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8));
  END IF;

  IF EXISTS (SELECT 1 FROM public.medical_consultations WHERE id = v_id) THEN
    RAISE EXCEPTION 'Identifiant de consultation déjà utilisé.';
  END IF;

  v_is_admin := private.is_platform_admin();

  IF NOT v_is_admin THEN
    IF v_pay_ref = '' OR v_pay_ref LIKE 'ADMIN_FREE_%' THEN
      RAISE EXCEPTION 'Référence de paiement NotchPay confirmée requise (2 600 FCFA).';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.payments p
      WHERE p.reference = v_pay_ref
        AND lower(coalesce(p.status, '')) IN ('successful', 'complete', 'completed', 'paid')
        AND coalesce(p.amount, 0) >= 2600
        AND lower(coalesce(p.metadata->>'type', '')) = 'doctor_consultation'
    ) INTO v_paid_ok;

    IF NOT v_paid_ok THEN
      RAISE EXCEPTION 'Paiement téléconsultation (2 600 FCFA) introuvable ou non confirmé.';
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.medical_consultations mc
      WHERE mc.payment_ref = v_pay_ref
    ) INTO v_already_used;

    IF v_already_used THEN
      RAISE EXCEPTION 'Cette référence de paiement a déjà été consommée.';
    END IF;
  END IF;

  IF v_doc_id IS NOT NULL THEN
    SELECT trim(coalesce(d.title, 'Dr') || ' ' || coalesce(d.full_name, ''))
    INTO v_doc_name
    FROM public.doctors d
    WHERE d.id = v_doc_id
    LIMIT 1;
  END IF;
  IF v_doc_name IS NULL OR v_doc_name = '' THEN
    v_doc_name := left(coalesce(nullif(trim(p_payload->>'doctor_name'), ''), 'En recherche de médecin...'), 120);
  END IF;

  INSERT INTO public.medical_consultations (
    id, patient_session_id, patient_user_id, patient_alias, patient_phone,
    patient_age, patient_sex, specialty_requested, symptoms, allergies,
    doctor_id, doctor_name, status, total_fee, platform_fee,
    doctor_payout_amount, payment_ref, payment_method,
    doctor_payout_status, doctor_payout_ref, session_expires_at, created_at
  ) VALUES (
    v_id,
    v_sid,
    (select auth.uid()),
    left(coalesce(nullif(trim(p_payload->>'patient_alias'), ''), 'Patient'), 120),
    left(nullif(trim(coalesce(p_payload->>'patient_phone', '')), ''), 20),
    CASE
      WHEN (p_payload->>'patient_age') ~ '^\d{1,3}$' THEN least(greatest((p_payload->>'patient_age')::integer, 0), 130)
      ELSE NULL
    END,
    left(coalesce(p_payload->>'patient_sex', ''), 16),
    left(coalesce(nullif(trim(p_payload->>'specialty_requested'), ''), 'Médecine Générale'), 100),
    left(coalesce(nullif(trim(p_payload->>'symptoms'), ''), 'Consultation'), 2000),
    left(coalesce(p_payload->>'allergies', ''), 500),
    v_doc_id,
    v_doc_name,
    'searching',
    CASE WHEN v_is_admin THEN 0 ELSE 2600 END,
    CASE WHEN v_is_admin THEN 0 ELSE 100 END,
    CASE WHEN v_is_admin THEN 0 ELSE 2500 END,
    nullif(v_pay_ref, ''),
    CASE WHEN (p_payload->>'payment_method') = 'om' THEN 'om' ELSE 'momo' END,
    'pending',
    NULL,
    now() + interval '48 hours',
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

-- 3B. doctor_accept_consultation : accepter aussi les consultations héritées en 'active_48h'
CREATE OR REPLACE FUNCTION public.doctor_accept_consultation(p_consultation_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_cid text := trim(coalesce(p_consultation_id, ''));
  v_doc public.doctors%ROWTYPE;
  v_mc public.medical_consultations%ROWTYPE;
  v_doc_label text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED', 'error', 'Authentification médecin requise.');
  END IF;

  IF v_cid = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_ID', 'error', 'Identifiant de consultation manquant.');
  END IF;

  SELECT * INTO v_doc
  FROM public.doctors
  WHERE user_id = v_uid OR id = v_uid::text
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_A_DOCTOR', 'error', 'Profil médecin introuvable.');
  END IF;

  IF v_doc.verification_status <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_VERIFIED', 'error', 'Votre compte ONMC doit être vérifié par Pharma-Garde avant d''accepter des consultations payantes.');
  END IF;

  SELECT * INTO v_mc
  FROM public.medical_consultations
  WHERE id = v_cid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Consultation introuvable.');
  END IF;

  IF v_mc.status = 'active' AND v_mc.doctor_id = v_doc.id THEN
    RETURN jsonb_build_object('ok', true, 'already_accepted', true, 'consultation', to_jsonb(v_mc));
  END IF;

  IF v_mc.status NOT IN ('searching', 'active_48h') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_TAKEN', 'error', 'Cette consultation a déjà été prise en charge ou clôturée.');
  END IF;

  IF v_mc.doctor_id IS NOT NULL AND v_mc.doctor_id <> '' AND v_mc.doctor_id <> v_doc.id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ASSIGNED_OTHER', 'error', 'Cette consultation est assignée à un autre praticien.');
  END IF;

  v_doc_label := trim(coalesce(v_doc.title, 'Dr') || ' ' || coalesce(v_doc.full_name, 'Médecin'));

  UPDATE public.medical_consultations
  SET doctor_id = v_doc.id,
      doctor_name = v_doc_label,
      status = 'active',
      accepted_at = coalesce(accepted_at, now()),
      session_expires_at = greatest(coalesce(session_expires_at, now()), now() + interval '48 hours')
  WHERE id = v_mc.id
  RETURNING * INTO v_mc;

  RETURN jsonb_build_object('ok', true, 'already_accepted', false, 'consultation', to_jsonb(v_mc));
END;
$$;

-- 3C. Trigger financier consultation : autoriser active/active_48h -> completed/closed
CREATE OR REPLACE FUNCTION public.trg_protect_consultations_financial_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF current_setting('role', true) = 'service_role'
     OR coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role'
     OR current_user IN ('postgres', 'supabase_admin')
     OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  NEW.payment_ref := OLD.payment_ref;
  NEW.payment_method := OLD.payment_method;
  NEW.total_fee := OLD.total_fee;
  NEW.platform_fee := OLD.platform_fee;
  NEW.doctor_payout_amount := OLD.doctor_payout_amount;
  NEW.doctor_payout_status := OLD.doctor_payout_status;
  NEW.doctor_payout_ref := OLD.doctor_payout_ref;
  NEW.doctor_payout_at := OLD.doctor_payout_at;
  NEW.doctor_payout_attempts := OLD.doctor_payout_attempts;
  NEW.doctor_payout_last_error := OLD.doctor_payout_last_error;
  NEW.session_expires_at := OLD.session_expires_at;
  NEW.patient_session_id := OLD.patient_session_id;
  NEW.patient_user_id := OLD.patient_user_id;
  NEW.doctor_id := OLD.doctor_id;
  NEW.doctor_name := OLD.doctor_name;
  NEW.accepted_at := OLD.accepted_at;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('active', 'active_48h', 'prescribed') AND NEW.status IN ('completed', 'closed') THEN
      NEW.closed_at := coalesce(NEW.closed_at, now());
    ELSE
      NEW.status := OLD.status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 3D. Politique chat consultation : accepter 'active', 'active_48h' et 'prescribed'
DROP POLICY IF EXISTS "consult_msgs_participants_insert" ON public.consultation_messages;
CREATE POLICY "consult_msgs_participants_insert" ON public.consultation_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    length(trim(coalesce(body, ''))) >= 1
    AND length(trim(coalesce(body, ''))) <= 4000
    AND (
      private.is_platform_admin()
      OR EXISTS (
        SELECT 1 FROM public.medical_consultations mc
        WHERE mc.id = consultation_messages.consultation_id
          AND mc.status IN ('active', 'active_48h', 'prescribed')
          AND (mc.session_expires_at IS NULL OR mc.session_expires_at > now())
          AND (
            (consultation_messages.sender_role = 'patient' AND mc.patient_user_id = (select auth.uid()))
            OR (
              consultation_messages.sender_role IN ('doctor', 'system')
              AND EXISTS (
                SELECT 1 FROM public.doctors d
                WHERE d.id = mc.doctor_id
                  AND (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
                  AND d.verification_status = 'verified'
              )
            )
          )
      )
    )
  );

-- 3E. RPC suivi des RDV médicaux côté patient (anonyme ou authentifié)
CREATE OR REPLACE FUNCTION public.patient_get_appointments(p_session_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_uid uuid := (select auth.uid());
  v_res jsonb;
BEGIN
  IF v_uid IS NULL AND (v_sid IS NULL OR length(v_sid) < 20) THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(a) ORDER BY a.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      id, doctor_id, doctor_name, patient_name, patient_phone,
      mode, scheduled_at, reason, status, created_at
    FROM public.doctor_appointments
    WHERE (v_uid IS NOT NULL AND patient_user_id = v_uid)
       OR (v_sid IS NOT NULL AND patient_session_id = v_sid)
    ORDER BY created_at DESC
    LIMIT 50
  ) a;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.patient_get_appointments(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_get_appointments(text) TO anon, authenticated;

-- ── 4. ÉTABLISSEMENTS (LABOS/HÔPITAUX) & CARNET MÉDICAL (DMP) ───────────────
-- 4A. patient_book_facility_service : accepter les réservations du jour même (fuseau Africa/Douala)
CREATE OR REPLACE FUNCTION public.patient_book_facility_service(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_fac_id text := trim(coalesce(p_payload->>'facility_id', ''));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 120);
  v_svc_name text := left(trim(coalesce(p_payload->>'service_name', '')), 160);
  v_sid text := nullif(trim(coalesce(p_payload->>'patient_session_id', '')), '');
  v_uid uuid := (select auth.uid());
  v_raw_date text := trim(coalesce(p_payload->>'preferred_date', ''));
  v_is_date_only boolean := false;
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
    IF v_raw_date = '' THEN
      v_pref_dt := now() + interval '24 hours';
    ELSIF v_raw_date ~ '^\d{4}-\d{2}-\d{2}$' THEN
      v_is_date_only := true;
      v_pref_dt := (v_raw_date || 'T12:00:00+01:00')::timestamptz;
    ELSE
      v_pref_dt := v_raw_date::timestamptz;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Date souhaitée invalide.';
  END;

  IF v_is_date_only THEN
    IF (v_pref_dt AT TIME ZONE 'Africa/Douala')::date < (now() AT TIME ZONE 'Africa/Douala')::date
       OR v_pref_dt > now() + interval '180 days' THEN
      RAISE EXCEPTION 'La date de réservation doit être comprise entre aujourd''hui et 6 mois.';
    END IF;
  ELSE
    IF v_pref_dt < now() - interval '10 minutes' OR v_pref_dt > now() + interval '180 days' THEN
      RAISE EXCEPTION 'La date de réservation doit être comprise entre aujourd''hui et 6 mois.';
    END IF;
  END IF;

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

-- 4B. facility_publish_lab_result : zéro doublon DMP sur ré-édition + renvoi de dmp_record_id
CREATE OR REPLACE FUNCTION public.facility_publish_lab_result(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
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
  v_content jsonb;
  v_summary text;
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
    validator_name = EXCLUDED.validator_name,
    validator_license = EXCLUDED.validator_license,
    integrity_hash = EXCLUDED.integrity_hash,
    published_at = coalesce(public.lab_analysis_orders.published_at, EXCLUDED.published_at),
    patient_notified_at = coalesce(public.lab_analysis_orders.patient_notified_at, EXCLUDED.patient_notified_at)
  WHERE public.lab_analysis_orders.facility_user_id = v_uid
  RETURNING id INTO v_order_id;

  IF v_status = 'published' AND v_resolved_uid IS NOT NULL AND v_resolved_code IS NOT NULL THEN
    v_is_imaging := lower(v_exam_cat) LIKE '%imagerie%' OR v_exam_name ~* '(scanner|irm|radio|echo|écho)';
    v_summary := coalesce(nullif(v_conclusion, ''), jsonb_array_length(v_params)::text || ' paramètre(s) validé(s) par ' || v_fac.name);
    v_content := jsonb_build_object(
      'order_code', v_order_code,
      'exam_category', v_exam_cat,
      'parameters', v_params,
      'conclusion', v_conclusion,
      'validator_name', v_val_name,
      'validator_license', v_val_lic
    );

    -- Mettre à jour si un dossier pour ce même order_code existe déjà (zéro doublon DMP)
    SELECT id INTO v_dmp_id
    FROM public.patient_medical_records
    WHERE patient_code = v_resolved_code
      AND issuer_id = v_fac.id
      AND external_ref = v_order_code
    LIMIT 1;

    IF v_dmp_id IS NOT NULL THEN
      UPDATE public.patient_medical_records
      SET title = v_exam_name,
          summary = v_summary,
          content_json = v_content,
          integrity_hash = v_hash,
          is_read = false,
          notified_at = v_now
      WHERE id = v_dmp_id;
    ELSE
      INSERT INTO public.patient_medical_records (
        patient_code, patient_user_id, category, title, summary,
        issuer_type, issuer_id, issuer_name, occurred_at,
        source_system, external_ref, content_json, integrity_hash, is_read, notified_at
      ) VALUES (
        v_resolved_code, v_resolved_uid,
        CASE WHEN v_is_imaging THEN 'imaging' ELSE 'lab_result' END,
        v_exam_name, v_summary,
        v_fac_type, v_fac.id, v_fac.name, v_now,
        v_src_sys, v_order_code, v_content,
        v_hash, false, v_now
      )
      RETURNING id INTO v_dmp_id;
    END IF;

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
    'dmp_record_id', v_dmp_id,
    'dmp_delivered', v_dmp_id IS NOT NULL,
    'published_at', CASE WHEN v_status = 'published' THEN v_now ELSE NULL END
  );
END;
$$;

-- 4C. DMP : aligner pmr_owner_update sur patient_code + accepter tous les statuts actifs dans pmr_authenticated_insert
DROP POLICY IF EXISTS "pmr_owner_update" ON public.patient_medical_records;
CREATE POLICY "pmr_owner_update" ON public.patient_medical_records
  FOR UPDATE TO authenticated
  USING (
    (select auth.uid()) = patient_user_id
    OR EXISTS (
      SELECT 1 FROM public.patient_profiles p
      WHERE p.user_id = (select auth.uid())
        AND p.patient_code = patient_medical_records.patient_code
    )
  )
  WITH CHECK (
    (select auth.uid()) = patient_user_id
    OR EXISTS (
      SELECT 1 FROM public.patient_profiles p
      WHERE p.user_id = (select auth.uid())
        AND p.patient_code = patient_medical_records.patient_code
    )
  );

DROP POLICY IF EXISTS "pmr_authenticated_insert" ON public.patient_medical_records;
CREATE POLICY "pmr_authenticated_insert" ON public.patient_medical_records
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = patient_user_id
    OR private.is_platform_admin()
    OR (
      (
        (issuer_type = 'doctor' AND EXISTS (
          SELECT 1 FROM public.doctors d
          WHERE (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
            AND d.verification_status = 'verified'
        ))
        OR (issuer_type = 'pharmacy' AND EXISTS (
          SELECT 1 FROM public.pharmacies ph
          WHERE ph.id = (select auth.uid())
        ))
        OR (issuer_type IN ('laboratory', 'hospital', 'clinic', 'imaging') AND EXISTS (
          SELECT 1 FROM public.health_facilities f
          WHERE f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text
        ))
      )
      AND (
        EXISTS (
          SELECT 1 FROM public.patient_share_grants g
          WHERE g.patient_code = patient_medical_records.patient_code
            AND g.revoked_at IS NULL
            AND g.expires_at > now()
            AND g.allow_append = true
        )
        OR (
          issuer_type = 'doctor' AND EXISTS (
            SELECT 1
            FROM public.doctors d
            JOIN public.medical_consultations mc ON mc.doctor_id = d.id
            JOIN public.patient_profiles pp ON pp.user_id = mc.patient_user_id
            WHERE (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
              AND d.verification_status = 'verified'
              AND pp.patient_code = patient_medical_records.patient_code
              AND mc.status IN ('active', 'active_48h', 'prescribed', 'completed', 'closed')
          )
        )
      )
    )
  );

-- 4D. RPC sécurisée pro_push_dmp_record : résout patient_user_id côté serveur sans exposer patient_profiles
CREATE OR REPLACE FUNCTION public.pro_push_dmp_record(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_pat_code text := upper(trim(coalesce(p_payload->>'patient_code', '')));
  v_category text := lower(trim(coalesce(p_payload->>'category', 'note')));
  v_title text := left(trim(coalesce(p_payload->>'title', 'Document médical')), 200);
  v_summary text := left(coalesce(p_payload->>'summary', ''), 2000);
  v_issuer_type text := lower(trim(coalesce(p_payload->>'issuer_type', '')));
  v_issuer_id text;
  v_issuer_name text;
  v_prof public.patient_profiles%ROWTYPE;
  v_doc public.doctors%ROWTYPE;
  v_ph public.pharmacies%ROWTYPE;
  v_fac public.health_facilities%ROWTYPE;
  v_authorized boolean := false;
  v_row public.patient_medical_records%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED', 'error', 'Authentification requise.');
  END IF;

  IF v_pat_code = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_CODE', 'error', 'Code patient DMP (PG-PAT-XXXXXX) requis.');
  END IF;

  SELECT * INTO v_prof FROM public.patient_profiles WHERE patient_code = v_pat_code LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PATIENT_NOT_FOUND', 'error', 'Aucun dossier patient trouvé pour ce code.');
  END IF;

  IF v_prof.user_id = v_uid THEN
    v_issuer_type := coalesce(nullif(v_issuer_type, ''), 'patient');
    v_issuer_id := v_uid::text;
    v_issuer_name := coalesce(nullif(trim(p_payload->>'issuer_name'), ''), v_prof.full_name, 'Patient');
    v_authorized := true;
  ELSIF v_issuer_type = 'doctor' THEN
    SELECT * INTO v_doc FROM public.doctors WHERE (user_id = v_uid OR id = v_uid::text) AND verification_status = 'verified' LIMIT 1;
    IF FOUND THEN
      v_issuer_id := v_doc.id;
      v_issuer_name := trim(coalesce(v_doc.title, 'Dr') || ' ' || coalesce(v_doc.full_name, 'Médecin'));
      v_authorized := EXISTS (
        SELECT 1 FROM public.patient_share_grants g
        WHERE g.patient_code = v_pat_code AND g.revoked_at IS NULL AND g.expires_at > now() AND g.allow_append = true
      ) OR EXISTS (
        SELECT 1 FROM public.medical_consultations mc
        WHERE mc.doctor_id = v_doc.id AND mc.patient_user_id = v_prof.user_id
          AND mc.status IN ('active', 'active_48h', 'prescribed', 'completed', 'closed')
      );
    END IF;
  ELSIF v_issuer_type = 'pharmacy' THEN
    SELECT * INTO v_ph FROM public.pharmacies WHERE id = v_uid LIMIT 1;
    IF FOUND THEN
      v_issuer_id := v_ph.id::text;
      v_issuer_name := coalesce(v_ph.name, 'Pharmacie');
      v_authorized := EXISTS (
        SELECT 1 FROM public.patient_share_grants g
        WHERE g.patient_code = v_pat_code AND g.revoked_at IS NULL AND g.expires_at > now() AND g.allow_append = true
      );
    END IF;
  ELSIF v_issuer_type IN ('laboratory', 'hospital', 'clinic', 'imaging') THEN
    SELECT * INTO v_fac FROM public.health_facilities WHERE (user_id = v_uid OR id = v_uid::text) AND verification_status = 'verified' LIMIT 1;
    IF FOUND THEN
      v_issuer_id := v_fac.id;
      v_issuer_name := coalesce(v_fac.name, 'Établissement de santé');
      v_authorized := EXISTS (
        SELECT 1 FROM public.patient_share_grants g
        WHERE g.patient_code = v_pat_code AND g.revoked_at IS NULL AND g.expires_at > now() AND g.allow_append = true
      );
    END IF;
  END IF;

  IF NOT v_authorized AND NOT private.is_platform_admin() THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Autorisation de partage DMP ou téléconsultation active requise pour écrire dans ce dossier.');
  END IF;

  IF v_category NOT IN ('prescription', 'lab_result', 'imaging', 'consultation', 'pharmacy_dispensation', 'vaccination', 'allergy', 'note') THEN
    v_category := 'note';
  END IF;

  INSERT INTO public.patient_medical_records (
    patient_code, patient_user_id, category, title, summary,
    issuer_type, issuer_id, issuer_name, occurred_at,
    source_system, external_ref, content_json, integrity_hash, is_read, notified_at
  ) VALUES (
    v_prof.patient_code,
    v_prof.user_id,
    v_category,
    v_title,
    v_summary,
    coalesce(nullif(v_issuer_type, ''), 'doctor'),
    coalesce(v_issuer_id, v_uid::text),
    coalesce(v_issuer_name, left(coalesce(p_payload->>'issuer_name', 'Professionnel de santé'), 120)),
    now(),
    left(coalesce(nullif(trim(p_payload->>'source_system'), ''), 'web_portal'), 40),
    left(nullif(trim(coalesce(p_payload->>'external_ref', '')), ''), 120),
    coalesce(p_payload->'content_json', '{}'::jsonb),
    left(nullif(trim(coalesce(p_payload->>'integrity_hash', '')), ''), 128),
    (v_prof.user_id = v_uid),
    now()
  )
  RETURNING * INTO v_row;

  IF v_prof.user_id <> v_uid THEN
    INSERT INTO public.patient_access_audit (
      patient_code, patient_user_id, actor_role, actor_name, actor_id, action, details
    ) VALUES (
      v_prof.patient_code, v_prof.user_id, v_issuer_type, v_issuer_name, v_uid::text,
      'PUSH_RECORD',
      v_title || ' (' || v_category || ')'
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'record', to_jsonb(v_row));
END;
$$;

REVOKE ALL ON FUNCTION public.pro_push_dmp_record(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pro_push_dmp_record(jsonb) TO authenticated;

-- ── 5. SÉCURITÉ B2B, MODÉRATION DPML & PARTENAIRES DÉLÉGUÉS ─────────────────
-- 5A. Corriger wholesalers.is_verified DEFAULT false + protéger is_verified dans le trigger
ALTER TABLE public.wholesalers
  ALTER COLUMN is_verified SET DEFAULT false;

CREATE OR REPLACE FUNCTION private.protect_privileged_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) ? 'subscription_status' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_status', (to_jsonb(OLD)->>'subscription_status')));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_plan' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_plan', (to_jsonb(OLD)->>'subscription_plan')));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_expires_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_expires_at', (to_jsonb(OLD)->>'subscription_expires_at')));
    END IF;
    IF to_jsonb(NEW) ? 'trial_ends_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('trial_ends_at', (to_jsonb(OLD)->>'trial_ends_at')));
    END IF;
    IF to_jsonb(NEW) ? 'verification_status' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('verification_status', (to_jsonb(OLD)->>'verification_status')));
    END IF;
    IF to_jsonb(NEW) ? 'is_verified' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('is_verified', coalesce((to_jsonb(OLD)->>'is_verified')::boolean, false)));
    END IF;
    IF to_jsonb(NEW) ? 'verified_at' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('verified_at', (to_jsonb(OLD)->>'verified_at')));
    END IF;
    IF to_jsonb(NEW) ? 'verified_by' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('verified_by', (to_jsonb(OLD)->>'verified_by')));
    END IF;
  ELSIF TG_OP = 'INSERT' THEN
    IF to_jsonb(NEW) ? 'subscription_status' AND coalesce(to_jsonb(NEW)->>'subscription_status', '') <> 'trial' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_status', 'trial'));
    END IF;
    IF to_jsonb(NEW) ? 'subscription_plan' AND coalesce(to_jsonb(NEW)->>'subscription_plan', '') <> 'trial' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('subscription_plan', 'trial'));
    END IF;
    IF to_jsonb(NEW) ? 'verification_status' AND coalesce(to_jsonb(NEW)->>'verification_status', '') = 'verified' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('verification_status', 'pending'));
    END IF;
    IF to_jsonb(NEW) ? 'is_verified' THEN
      NEW := jsonb_populate_record(NEW, jsonb_build_object('is_verified', false));
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 5B. Helper privé : l'utilisateur authentifié est-il un professionnel B2B (officine/délégué/grossiste) ?
CREATE OR REPLACE FUNCTION private.is_b2b_pro()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT
    private.is_platform_admin()
    OR EXISTS (SELECT 1 FROM public.pharmacies WHERE id = (select auth.uid()))
    OR EXISTS (SELECT 1 FROM public.delegates WHERE id = (select auth.uid()))
    OR EXISTS (SELECT 1 FROM public.wholesalers WHERE id = (select auth.uid()));
$$;

-- Restreindre la lecture B2B (prix HT grossistes, campagnes B2B, entraide officinale) aux comptes pro
DROP POLICY IF EXISTS "wcat_read_all" ON public.wholesaler_catalog;
CREATE POLICY "wcat_read_all" ON public.wholesaler_catalog
  FOR SELECT TO authenticated
  USING (private.is_b2b_pro());

DROP POLICY IF EXISTS "wcamp_read_all" ON public.wholesaler_campaigns;
CREATE POLICY "wcamp_read_all" ON public.wholesaler_campaigns
  FOR SELECT TO authenticated
  USING (private.is_b2b_pro());

DROP POLICY IF EXISTS "peer_exch_read" ON public.pharmacy_peer_exchanges;
CREATE POLICY "peer_exch_read" ON public.pharmacy_peer_exchanges
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.pharmacies WHERE id = (select auth.uid()))
    OR private.is_platform_admin()
  );

-- 5C. Empêcher une officine de falsifier montant / articles / statut livré sur wholesaler_orders
CREATE OR REPLACE FUNCTION public.trg_protect_wholesaler_orders_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  -- Si l'appelant est la pharmacie acheteuse (et non le grossiste vendeur), figer les champs commerciaux
  IF v_uid IS NOT NULL AND v_uid = OLD.pharmacy_id AND v_uid <> OLD.wholesaler_id THEN
    NEW.wholesaler_id := OLD.wholesaler_id;
    NEW.pharmacy_id := OLD.pharmacy_id;
    NEW.items := OLD.items;
    NEW.total_amount := OLD.total_amount;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (OLD.status = 'pending' AND NEW.status = 'cancelled') THEN
        NEW.status := OLD.status;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_wholesaler_orders ON public.wholesaler_orders;
CREATE TRIGGER trg_protect_wholesaler_orders
  BEFORE UPDATE ON public.wholesaler_orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_wholesaler_orders_fn();

-- 5D. Enrichir get_partner_delegates_info pour inclure direct_messages et b2b_messages
CREATE OR REPLACE FUNCTION public.get_partner_delegates_info(p_delegate_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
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
          SELECT 1 FROM public.direct_messages dm
          WHERE dm.delegate_id = del.id AND dm.pharmacy_id = v_uid
        )
        OR EXISTS (
          SELECT 1 FROM public.wholesaler_orders wo
          WHERE wo.delegate_id = del.id AND (wo.wholesaler_id = v_uid OR wo.pharmacy_id = v_uid)
        )
        OR EXISTS (
          SELECT 1 FROM public.b2b_messages bm
          WHERE bm.partner_id = del.id AND bm.wholesaler_id = v_uid
        )
      )
    LIMIT 100
  ) d;

  RETURN v_res;
END;
$$;

-- ── 6. REALTIME PUBLICATION & RAYON RURAL 100 KM CAMEROUN ───────────────────
-- 6A. Ajouter facility_bookings à supabase_realtime (idempotent)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'facility_bookings'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.facility_bookings;
  END IF;
END $$;

-- 6B. Relever le plafond de rayon à 100 km (zones rurales Cameroun) et unifier tolérance +1 km
CREATE OR REPLACE FUNCTION private.is_pharmacy_in_request_radius(
  p_user_lat double precision,
  p_user_lng double precision,
  p_radius_km integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.pharmacies ph
    WHERE ph.id = (select auth.uid())
      AND p_user_lat IS NOT NULL
      AND p_user_lng IS NOT NULL
      AND ph.lat IS NOT NULL
      AND ph.lng IS NOT NULL
      AND abs(ph.lat - p_user_lat) <= ((least(greatest(coalesce(p_radius_km, 10), 1), 100) + 1.0) / 111.0)
      AND abs(ph.lng - p_user_lng) <= ((least(greatest(coalesce(p_radius_km, 10), 1), 100) + 1.0) / greatest(111.0 * cos(radians(p_user_lat)), 10.0))
      AND (
        6371.0 * 2.0 * asin(
          least(1.0, sqrt(
            power(sin(radians(ph.lat - p_user_lat) / 2.0), 2)
            + cos(radians(p_user_lat)) * cos(radians(ph.lat))
            * power(sin(radians(ph.lng - p_user_lng) / 2.0), 2)
          ))
        )
      ) <= (least(greatest(coalesce(p_radius_km, 10), 1), 100) + 1.0)
  );
$$;

-- Propager aussi les annulations patient (`status = 'cancelled'`) via Realtime aux pharmacies du rayon
DROP POLICY IF EXISTS "requests_pharmacy_select" ON public.requests;
CREATE POLICY "requests_pharmacy_select" ON public.requests
  FOR SELECT TO authenticated
  USING (
    (
      status IN ('pending', 'cancelled')
      AND (expires_at IS NULL OR expires_at > now())
      AND private.is_pharmacy_in_request_radius(user_lat, user_lng, radius)
    )
    OR pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.responses r
      WHERE r.request_id = requests.id
        AND r.pharmacy_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  );

-- Aligner patient_create_request sur le plafond 100 km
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
  v_is_admin boolean := false;
  v_pass_ref text;
  v_pass_meta jsonb;
  v_recent_cnt integer := 0;
  v_meds_clean text[];
  v_row public.requests%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (entropie >= 20 caractères requise).';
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
      AND lower(coalesce(p.metadata->>'type', 'client_pass_24h')) = 'client_pass_24h'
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
  END IF;

  SELECT count(*) INTO v_recent_cnt
  FROM public.requests
  WHERE session_id = v_sid
    AND created_at > now() - interval '1 hour';

  IF v_recent_cnt >= 20 THEN
    RAISE EXCEPTION 'Trop de requêtes envoyées récemment. Veuillez patienter quelques minutes.';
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
    left(nullif(trim(coalesce(p_user_phone, '')), ''), 20),
    left(nullif(trim(coalesce(p_insurance_name, '')), ''), 100),
    now() + interval '2 hours',
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

-- Aligner pharmacy_get_nearby_requests sur la tolérance +1.0 km et plafond 100 km
CREATE OR REPLACE FUNCTION public.pharmacy_get_nearby_requests(p_limit integer DEFAULT 50)
RETURNS TABLE(
  id uuid,
  medicines text[],
  radius integer,
  status text,
  insurance_name text,
  created_at timestamp with time zone,
  expires_at timestamp with time zone,
  distance_km numeric,
  safe_code text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'private', 'pg_temp'
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_lat double precision;
  v_lng double precision;
  v_lim integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
BEGIN
  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  SELECT ph.lat, ph.lng INTO v_lat, v_lng
  FROM public.pharmacies ph
  WHERE ph.id = v_uid
  LIMIT 1;

  IF v_lat IS NULL OR v_lng IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH nearby AS (
    SELECT
      r.id,
      r.medicines,
      r.radius,
      r.status,
      r.insurance_name,
      r.created_at,
      COALESCE(r.expires_at, r.created_at + interval '2 hours') AS eff_expires_at,
      ROUND((
        6371.0 * 2.0 * asin(least(1.0, sqrt(
          power(sin(radians(r.user_lat - v_lat) / 2.0), 2) +
          cos(radians(v_lat)) * cos(radians(r.user_lat)) *
          power(sin(radians(r.user_lng - v_lng) / 2.0), 2)
        )))
      )::numeric, 1) AS dist_km
    FROM public.requests r
    WHERE r.status = 'pending'
      AND (r.expires_at IS NULL OR r.expires_at > now())
      AND r.user_lat IS NOT NULL
      AND r.user_lng IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.responses resp
        WHERE resp.request_id = r.id
          AND resp.pharmacy_id = v_uid
      )
  )
  SELECT
    n.id,
    n.medicines,
    n.radius,
    n.status,
    n.insurance_name,
    n.created_at,
    n.eff_expires_at AS expires_at,
    n.dist_km AS distance_km,
    'PG-' || upper(substr(replace(n.id::text, '-', ''), 1, 4)) AS safe_code
  FROM nearby n
  WHERE n.dist_km <= (LEAST(GREATEST(COALESCE(n.radius, 5), 1), 100) + 1.0)
  ORDER BY n.created_at DESC, n.dist_km ASC
  LIMIT v_lim;
END;
$$;
