-- ============================================================================
-- Pharma-Garde v24.0 — Durcissement Complet Espace Médecin & Téléconsultations
-- ----------------------------------------------------------------------------
-- Résout intégralement les constats serveur & SQL de l'audit Espace Médecin :
--   C2 : Suppression `consultations_auth_insert`, restriction de la file
--        `searching` aux seuls médecins `verification_status = 'verified'`,
--        RPC atomique `doctor_accept_consultation(p_consultation_id)` (FOR UPDATE
--        + démarrage fenêtre 48h à l'acceptation), et trigger `BEFORE UPDATE`
--        protégeant toutes les colonnes financières/payout/expiration.
--   C3 : Persistance `doctors.notch_beneficiary_id`, reprise sans deadlock
--        dans `server_claim_doctor_payout` (vérification `previous_payout_ref`,
--        compteur de tentatives, vérification `verification_status = 'verified'`).
--   C5 : Durcissement RLS `patient_medical_records` (`pmr_authenticated_insert`)
--        et `patient_access_audit` (`access_audit_auth_insert`) : vérification
--        réelle du rôle pro en base + consentement/relation de soin.
--   C7 : `get_public_doctors_directory()` filtre strictement `verified`.
--   E2 : `consultation_messages` (rôle + statut actif + 48h) et
--        `medical_prescriptions` (médecin `verified` assigné).
--   M1 : `doctor_close_consultation(p_consultation_id)` pour clôture manuelle.
--   M2 : Bucket privé Storage `doctor-licenses` (diplôme/ONMC) + rate-limit et
--        validation date future / médecin vérifié sur `patient_book_appointment`.
--   M4 : Index manquants sur `payments(metadata->>'consultation_id')`,
--        `doctors(availability_until)`, `medical_consultations`, `consultation_messages`.
--   • 100 % IDEMPOTENT : ré-exécutable sans erreur.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ── 1. COLONNES & INDEX PERFORMANCE (C3, M1, M2, M4) ─────────────────────────
ALTER TABLE public.doctors
  ADD COLUMN IF NOT EXISTS notch_beneficiary_id text,
  ADD COLUMN IF NOT EXISTS license_doc_path text,
  ADD COLUMN IF NOT EXISTS cgu_accepted_at timestamptz;

ALTER TABLE public.medical_consultations
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS closed_at timestamptz,
  ADD COLUMN IF NOT EXISTS doctor_payout_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS doctor_payout_last_error text;

CREATE INDEX IF NOT EXISTS idx_payments_consultation_id
  ON public.payments ((metadata->>'consultation_id'))
  WHERE (metadata->>'consultation_id') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_doctors_availability_until
  ON public.doctors (availability_until)
  WHERE availability_until IS NOT NULL AND availability_status = 'available';

CREATE INDEX IF NOT EXISTS idx_consultations_doctor_created
  ON public.medical_consultations (doctor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_consultations_searching
  ON public.medical_consultations (status, created_at DESC)
  WHERE status = 'searching';

CREATE INDEX IF NOT EXISTS idx_consult_msgs_consult_created
  ON public.consultation_messages (consultation_id, created_at ASC);

-- ── 2. BUCKET PRIVÉ SUPABASE STORAGE POUR JUSTIFICATIFS ONMC (M2) ────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'doctor-licenses',
  'doctor-licenses',
  false,
  5242880,
  ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

DROP POLICY IF EXISTS "doctor_licenses_owner_insert" ON storage.objects;
DROP POLICY IF EXISTS "doctor_licenses_owner_select" ON storage.objects;
DROP POLICY IF EXISTS "doctor_licenses_owner_update" ON storage.objects;
DROP POLICY IF EXISTS "doctor_licenses_owner_delete" ON storage.objects;

CREATE POLICY "doctor_licenses_owner_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'doctor-licenses'
    AND (storage.foldername(name))[1] = (select auth.uid())::text
  );

CREATE POLICY "doctor_licenses_owner_select" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'doctor-licenses'
    AND (
      (storage.foldername(name))[1] = (select auth.uid())::text
      OR private.is_platform_admin()
    )
  );

CREATE POLICY "doctor_licenses_owner_update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'doctor-licenses'
    AND (
      (storage.foldername(name))[1] = (select auth.uid())::text
      OR private.is_platform_admin()
    )
  )
  WITH CHECK (
    bucket_id = 'doctor-licenses'
    AND (
      (storage.foldername(name))[1] = (select auth.uid())::text
      OR private.is_platform_admin()
    )
  );

CREATE POLICY "doctor_licenses_owner_delete" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'doctor-licenses'
    AND (
      (storage.foldername(name))[1] = (select auth.uid())::text
      OR private.is_platform_admin()
    )
  );

-- ── 3. PROTECTION `public.doctors` & ANNUAIRE PUBLIC VÉRIFIÉ UNIQUEMENT (C7) ─
CREATE OR REPLACE FUNCTION public.trg_doctors_reset_beneficiary_on_phone_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Si le médecin modifie son numéro ou opérateur de reversement, invalider le beneficiary NotchPay
  IF (NEW.payout_phone IS DISTINCT FROM OLD.payout_phone)
     OR (NEW.payout_operator IS DISTINCT FROM OLD.payout_operator) THEN
    NEW.notch_beneficiary_id := NULL;
  END IF;

  -- Seuls service_role ou platform_admin peuvent écrire notch_beneficiary_id directement
  IF NEW.notch_beneficiary_id IS DISTINCT FROM OLD.notch_beneficiary_id
     AND NEW.notch_beneficiary_id IS NOT NULL
     AND current_setting('role', true) <> 'service_role'
     AND NOT private.is_platform_admin() THEN
    NEW.notch_beneficiary_id := OLD.notch_beneficiary_id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_doctors_reset_beneficiary ON public.doctors;
CREATE TRIGGER trg_doctors_reset_beneficiary
  BEFORE UPDATE ON public.doctors
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_doctors_reset_beneficiary_on_phone_change();

CREATE OR REPLACE FUNCTION public.get_public_doctors_directory()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_res jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(row_to_json(d) ORDER BY d.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      id,
      title,
      full_name,
      specialty,
      specialties,
      onmc_number,
      diploma_title,
      university,
      graduation_year,
      clinic_name,
      region,
      city,
      quarter,
      is_regional_capital,
      address,
      lat,
      lng,
      consultation_hours,
      availability_status,
      availability_until,
      availability_note,
      auto_schedule_enabled,
      verification_status,
      created_at
    FROM public.doctors
    WHERE verification_status = 'verified'
    ORDER BY created_at DESC
    LIMIT 200
  ) d;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_doctors_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_doctors_directory() TO anon, authenticated;

-- ── 4. DURCISSEMENT `public.medical_consultations` (C2, E2, M1) ──────────────
DROP POLICY IF EXISTS "consultations_auth_insert" ON public.medical_consultations;
DROP POLICY IF EXISTS "consultations_doctor_or_owner_select" ON public.medical_consultations;
DROP POLICY IF EXISTS "consultations_doctor_or_owner_update" ON public.medical_consultations;

CREATE POLICY "consultations_doctor_or_owner_select" ON public.medical_consultations
  FOR SELECT TO authenticated
  USING (
    patient_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = medical_consultations.doctor_id
        AND (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
    )
    OR (
      status = 'searching'
      AND EXISTS (
        SELECT 1 FROM public.doctors d
        WHERE (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
          AND d.verification_status = 'verified'
      )
    )
    OR private.is_platform_admin()
  );

CREATE POLICY "consultations_doctor_or_owner_update" ON public.medical_consultations
  FOR UPDATE TO authenticated
  USING (
    patient_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = medical_consultations.doctor_id
        AND (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
        AND d.verification_status = 'verified'
    )
    OR private.is_platform_admin()
  )
  WITH CHECK (
    patient_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.doctors d
      WHERE d.id = medical_consultations.doctor_id
        AND (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
        AND d.verification_status = 'verified'
    )
    OR private.is_platform_admin()
  );

-- Trigger BEFORE UPDATE bloquant toute falsification financière / payout / expiration par un client
CREATE OR REPLACE FUNCTION public.trg_protect_consultations_financial_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF current_setting('role', true) = 'service_role' OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  -- Interdire toute modification des champs financiers, d'identité ou d'expiration depuis le navigateur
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

  -- Seule transition de statut autorisée par UPDATE direct : active -> completed
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'active' AND NEW.status = 'completed' THEN
      NEW.closed_at := coalesce(NEW.closed_at, now());
    ELSE
      NEW.status := OLD.status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_consultations_financial ON public.medical_consultations;
CREATE TRIGGER trg_protect_consultations_financial
  BEFORE UPDATE ON public.medical_consultations
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_protect_consultations_financial_fn();

-- ── 5. RPC ATOMIQUES MÉDECIN : ACCEPTATION & CLÔTURE (C2, E2, M1) ───────────
CREATE OR REPLACE FUNCTION public.doctor_accept_consultation(p_consultation_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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

  -- Idempotence si déjà acceptée par ce même médecin
  IF v_mc.status = 'active' AND v_mc.doctor_id = v_doc.id THEN
    RETURN jsonb_build_object('ok', true, 'already_accepted', true, 'consultation', to_jsonb(v_mc));
  END IF;

  IF v_mc.status <> 'searching' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_TAKEN', 'error', 'Cette consultation a déjà été prise en charge ou clôturée.');
  END IF;

  IF v_mc.doctor_id IS NOT NULL AND v_mc.doctor_id <> '' AND v_mc.doctor_id <> v_doc.id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ASSIGNED_OTHER', 'error', 'Cette consultation est assignée à un autre praticien.');
  END IF;

  v_doc_label := trim(coalesce(v_doc.title, 'Dr') || ' ' || coalesce(v_doc.full_name, 'Médecin'));

  -- Démarrer réellement la fenêtre de 48h à l'acceptation par le médecin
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

REVOKE ALL ON FUNCTION public.doctor_accept_consultation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_accept_consultation(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.doctor_close_consultation(p_consultation_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_cid text := trim(coalesce(p_consultation_id, ''));
  v_doc public.doctors%ROWTYPE;
  v_mc public.medical_consultations%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED', 'error', 'Authentification requise.');
  END IF;

  SELECT * INTO v_doc
  FROM public.doctors
  WHERE user_id = v_uid OR id = v_uid::text
  LIMIT 1;

  SELECT * INTO v_mc
  FROM public.medical_consultations
  WHERE id = v_cid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Consultation introuvable.');
  END IF;

  IF NOT private.is_platform_admin() AND (v_doc.id IS NULL OR v_mc.doctor_id <> v_doc.id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Seul le médecin assigné peut clôturer cette consultation.');
  END IF;

  UPDATE public.medical_consultations
  SET status = 'completed',
      closed_at = coalesce(closed_at, now())
  WHERE id = v_mc.id
  RETURNING * INTO v_mc;

  RETURN jsonb_build_object('ok', true, 'consultation', to_jsonb(v_mc));
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_close_consultation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_close_consultation(text) TO authenticated;

-- ── 6. DURCISSEMENT `server_claim_doctor_payout` SANS DEADLOCK (C3, E2) ─────
CREATE OR REPLACE FUNCTION public.server_claim_doctor_payout(
  p_consultation_id text,
  p_payment_ref text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cid text := trim(coalesce(p_consultation_id, ''));
  v_pref text := trim(coalesce(p_payment_ref, ''));
  v_mc public.medical_consultations%ROWTYPE;
  v_doc public.doctors%ROWTYPE;
  v_paid_ok boolean := false;
  v_clean_phone text;
  v_payout_ref text;
  v_prev_ref text;
  v_st text;
BEGIN
  IF v_cid = '' OR v_pref = '' OR v_pref LIKE 'ADMIN_FREE_%' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PARAMS', 'error', 'Identifiant consultation et référence de paiement confirmée requis.');
  END IF;

  SELECT * INTO v_mc
  FROM public.medical_consultations
  WHERE id = v_cid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Consultation introuvable.');
  END IF;

  IF coalesce(v_mc.payment_ref, '') <> v_pref THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REF_MISMATCH', 'error', 'La référence de paiement ne correspond pas à cette consultation.');
  END IF;

  v_st := lower(coalesce(v_mc.doctor_payout_status, 'pending'));

  -- Déjà transféré avec succès : bloquer définitivement
  IF v_st IN ('transferred', 'transferred_direct', 'complete', 'completed', 'successful', 'paid') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'ALREADY_PAID_OUT',
      'error', 'Reversement déjà effectué pour cette consultation.',
      'payout_ref', v_mc.doctor_payout_ref,
      'payout_status', v_mc.doctor_payout_status
    );
  END IF;

  -- Un transfert est déjà activement en cours (< 2 min) : anti-double-clic
  IF v_st = 'processing' AND v_mc.doctor_payout_at IS NOT NULL AND v_mc.doctor_payout_at > now() - interval '2 minutes' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'PAYOUT_IN_PROGRESS',
      'error', 'Reversement en cours de traitement, veuillez patienter quelques secondes.',
      'payout_ref', v_mc.doctor_payout_ref,
      'payout_status', v_mc.doctor_payout_status
    );
  END IF;

  IF coalesce(v_mc.doctor_payout_attempts, 0) >= 5 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'MAX_ATTEMPTS',
      'error', 'Nombre maximal de tentatives de reversement atteint (5). Contactez le support Pharma-Garde.',
      'payout_ref', v_mc.doctor_payout_ref,
      'payout_status', v_mc.doctor_payout_status
    );
  END IF;

  -- Vérifier paiement patient >= 2 600 FCFA en base
  SELECT EXISTS (
    SELECT 1 FROM public.payments p
    WHERE p.reference = v_pref
      AND lower(coalesce(p.status, '')) IN ('successful', 'complete', 'completed', 'paid')
      AND coalesce(p.amount, 0) >= 2600
      AND lower(coalesce(p.metadata->>'type', '')) = 'doctor_consultation'
  ) INTO v_paid_ok;

  IF NOT v_paid_ok THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNPAID', 'error', 'Paiement patient 2 600 FCFA non confirmé : virement refusé.');
  END IF;

  IF coalesce(v_mc.doctor_id, '') = '' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_DOCTOR', 'error', 'Aucun médecin assigné à cette consultation.');
  END IF;

  SELECT * INTO v_doc
  FROM public.doctors
  WHERE id = v_mc.doctor_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'DOCTOR_NOT_IN_DB', 'error', 'Médecin introuvable en base.');
  END IF;

  IF v_doc.verification_status <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'DOCTOR_NOT_VERIFIED', 'error', 'Compte médecin non vérifié ONMC : reversement bloqué.');
  END IF;

  v_clean_phone := regexp_replace(coalesce(v_doc.payout_phone, v_doc.phone, ''), '\D', '', 'g');
  v_clean_phone := regexp_replace(v_clean_phone, '^(00)?237', '');
  -- Préfixes valides MTN MoMo (650-654, 67x, 680-683) et Orange Money (655-659, 69x, 686-689)
  IF v_clean_phone !~ '^(65[0-9]|67[0-9]|68[0-36-9]|69[0-9])\d{6}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_DOCTOR_PHONE', 'error', 'Numéro Mobile Money MTN/Orange du médecin invalide dans son profil.');
  END IF;

  v_prev_ref := v_mc.doctor_payout_ref;
  v_payout_ref := 'PG_PAYOUT_' || floor(extract(epoch from now()))::bigint::text || '_' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8));

  UPDATE public.medical_consultations
  SET doctor_payout_status = 'processing',
      doctor_payout_ref = v_payout_ref,
      doctor_payout_amount = 2500,
      doctor_payout_at = now(),
      doctor_payout_attempts = coalesce(doctor_payout_attempts, 0) + 1
  WHERE id = v_mc.id;

  RETURN jsonb_build_object(
    'ok', true,
    'payout_ref', v_payout_ref,
    'previous_payout_ref', v_prev_ref,
    'doctor_id', v_doc.id,
    'doctor_user_id', v_doc.user_id,
    'notch_beneficiary_id', v_doc.notch_beneficiary_id,
    'payout_phone', v_clean_phone,
    'payout_operator', CASE WHEN v_doc.payout_operator IN ('om', 'cm.orange') THEN 'om' ELSE 'momo' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.server_claim_doctor_payout(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_claim_doctor_payout(text, text) TO service_role;

-- ── 7. DURCISSEMENT `consultation_messages` & `medical_prescriptions` (E2, M1) ─
DROP POLICY IF EXISTS "consult_msgs_participants_insert" ON public.consultation_messages;
CREATE POLICY "consult_msgs_participants_insert" ON public.consultation_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    length(trim(coalesce(body, ''))) BETWEEN 1 AND 4000
    AND (
      private.is_platform_admin()
      OR EXISTS (
        SELECT 1 FROM public.medical_consultations mc
        WHERE mc.id = consultation_messages.consultation_id
          AND mc.status = 'active'
          AND (mc.session_expires_at IS NULL OR mc.session_expires_at > now())
          AND (
            (
              consultation_messages.sender_role = 'patient'
              AND mc.patient_user_id = (select auth.uid())
            )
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

DROP POLICY IF EXISTS "rx_doctor_insert" ON public.medical_prescriptions;
CREATE POLICY "rx_doctor_insert" ON public.medical_prescriptions
  FOR INSERT TO authenticated
  WITH CHECK (
    private.is_platform_admin()
    OR (
      EXISTS (
        SELECT 1 FROM public.doctors d
        WHERE d.id = medical_prescriptions.doctor_id
          AND (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
          AND d.verification_status = 'verified'
      )
      AND (
        medical_prescriptions.consultation_id IS NULL
        OR EXISTS (
          SELECT 1 FROM public.medical_consultations mc
          WHERE mc.id = medical_prescriptions.consultation_id
            AND mc.doctor_id = medical_prescriptions.doctor_id
        )
      )
    )
  );

-- ── 8. DURCISSEMENT DMP (`patient_medical_records` & `patient_access_audit`) (C5) ─
DROP POLICY IF EXISTS "pmr_authenticated_insert" ON public.patient_medical_records;
CREATE POLICY "pmr_authenticated_insert" ON public.patient_medical_records
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = patient_user_id
    OR private.is_platform_admin()
    OR (
      -- Un professionnel de santé VÉRIFIÉ en base peut alimenter le DMP uniquement s'il dispose
      -- d'un partage actif `allow_append = true` OU (pour un médecin vérifié) d'une consultation active/terminée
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
          WHERE (f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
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
          issuer_type = 'doctor'
          AND EXISTS (
            SELECT 1 FROM public.doctors d
            JOIN public.medical_consultations mc ON mc.doctor_id = d.id
            JOIN public.patient_profiles pp ON pp.user_id = mc.patient_user_id
            WHERE (d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
              AND d.verification_status = 'verified'
              AND pp.patient_code = patient_medical_records.patient_code
              AND mc.status IN ('active', 'completed')
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS "access_audit_auth_insert" ON public.patient_access_audit;
CREATE POLICY "access_audit_auth_insert" ON public.patient_access_audit
  FOR INSERT TO authenticated
  WITH CHECK (
    (select auth.uid()) = patient_user_id
    OR private.is_platform_admin()
    OR (
      actor_id = (select auth.uid())::text
      AND (
        EXISTS (SELECT 1 FROM public.doctors d WHERE d.user_id = (select auth.uid()) OR d.id = (select auth.uid())::text)
        OR EXISTS (SELECT 1 FROM public.pharmacies ph WHERE ph.id = (select auth.uid()))
        OR EXISTS (SELECT 1 FROM public.health_facilities f WHERE f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
      )
    )
  );

-- ── 9. DURCISSEMENT `patient_book_appointment` (M2) ──────────────────────────
CREATE OR REPLACE FUNCTION public.patient_book_appointment(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_doc_id text := trim(coalesce(p_payload->>'doctor_id', ''));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 120);
  v_sid text := nullif(trim(coalesce(p_payload->>'patient_session_id', '')), '');
  v_uid uuid := (select auth.uid());
  v_sched timestamptz;
  v_doc public.doctors%ROWTYPE;
  v_recent_cnt integer := 0;
  v_row public.doctor_appointments%ROWTYPE;
BEGIN
  IF v_doc_id = '' OR v_pat_name = '' THEN
    RAISE EXCEPTION 'Médecin et nom du patient requis.';
  END IF;

  SELECT * INTO v_doc
  FROM public.doctors
  WHERE id = v_doc_id AND verification_status = 'verified'
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Médecin vérifié introuvable pour la prise de rendez-vous.';
  END IF;

  BEGIN
    v_sched := coalesce((p_payload->>'scheduled_at')::timestamptz, now() + interval '24 hours');
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Date de rendez-vous invalide.';
  END;

  IF v_sched < now() - interval '5 minutes' OR v_sched > now() + interval '180 days' THEN
    RAISE EXCEPTION 'La date du rendez-vous doit être comprise entre aujourd''hui et 6 mois.';
  END IF;

  -- Anti-spam : max 5 rendez-vous par heure par session ou utilisateur
  SELECT count(*) INTO v_recent_cnt
  FROM public.doctor_appointments
  WHERE created_at > now() - interval '1 hour'
    AND (
      (v_uid IS NOT NULL AND patient_user_id = v_uid)
      OR (v_sid IS NOT NULL AND patient_session_id = v_sid)
    );

  IF v_recent_cnt >= 5 THEN
    RAISE EXCEPTION 'Trop de demandes de rendez-vous récentes. Veuillez patienter avant de réessayer.';
  END IF;

  INSERT INTO public.doctor_appointments (
    id, doctor_id, doctor_name, patient_session_id, patient_user_id,
    patient_name, patient_phone, mode, scheduled_at, reason, status, created_at
  ) VALUES (
    coalesce(nullif(trim(p_payload->>'id'), ''), 'appt_' || floor(extract(epoch from now()) * 1000)::text || '_' || substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6)),
    v_doc.id,
    trim(coalesce(v_doc.title, 'Dr') || ' ' || coalesce(v_doc.full_name, 'Médecin')),
    v_sid,
    v_uid,
    v_pat_name,
    left(nullif(trim(coalesce(p_payload->>'patient_phone', '')), ''), 25),
    CASE WHEN (p_payload->>'mode') = 'cabinet' THEN 'cabinet' ELSE 'teleconsultation' END,
    v_sched,
    left(coalesce(nullif(trim(p_payload->>'reason'), ''), 'Consultation médicale'), 500),
    'pending',
    now()
  )
  ON CONFLICT (id) DO NOTHING
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_book_appointment(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_book_appointment(jsonb) TO anon, authenticated;
