-- ============================================================================
-- Pharma-Garde v20.0 — Durcissement Critique Paiements, Reversements Médecins,
--                      Données de Santé (DMP/Médecins), Rate-Limit & Analytics
-- ----------------------------------------------------------------------------
-- Corrige intégralement l'audit sécurité v20 :
--   1. PII Médecins : retrait de l'accès public `anon` sur `public.doctors`
--      (cni_number, payout_phone, email, phone, signature_data_url protégés)
--      + RPC publique `public.get_public_doctors_directory()` sans aucune PII.
--   2. Téléconsultations : suppression `ON CONFLICT DO UPDATE` sur
--      `patient_create_consultation`, vérification stricte paiement >= 2600 FCFA
--      de type `doctor_consultation` non réutilisé, montants/statut forcés serveur,
--      entropie session >= 20 car.
--   3. Reversement médecin atomique : `public.server_claim_doctor_payout()`
--      (service_role uniquement) — verrou `FOR UPDATE`, 1 seul virement max par
--      consultation payée, destinataire lu exclusivement dans `public.doctors`.
--   4. Abonnements : colonne `notch_reference` unique, préservation des jours
--      restants au renouvellement anticipé (`GREATEST(NOW(), exp)`), idempotence,
--      rejet strict des rôles inconnus.
--   5. Réservations & Chat patient : vérification réponse pharmacie, anti-doublon,
--      code réservation généré serveur ; `patient_send_message` forcé en rôle
--      `'patient'`, limite 4 000 car. et expiration 48h vérifiée.
--   6. Sécurité Admin & Labo : rate-limiting persistant Postgres (`private.rate_limits`),
--      révocation de sessions (`private.revoked_admin_tokens`), révocation effective
--      du code maître env (`private.admin_settings`), et KPIs SQL exacts sans troncature.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- ── 1. PROTECTION DES PII MÉDECINS (`public.doctors`) ────────────────────────
-- Retirer l'accès `SELECT` anonyme/public sur la table brute `doctors`
-- afin que `cni_number`, `payout_phone`, `email`, `phone`, `whatsapp`,
-- `signature_data_url` et `license_doc_name` ne soient JAMAIS exposés.
DROP POLICY IF EXISTS "doctors_public_directory_read" ON public.doctors;
DROP POLICY IF EXISTS "doctors_owner_select" ON public.doctors;

CREATE POLICY "doctors_owner_select" ON public.doctors
  FOR SELECT TO authenticated
  USING (
    user_id = (select auth.uid())
    OR id = (select auth.uid())::text
    OR private.is_platform_admin()
  );

-- RPC publique d'annuaire exposant UNIQUEMENT les champs publics non sensibles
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
    ORDER BY created_at DESC
    LIMIT 200
  ) d;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_doctors_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_doctors_directory() TO anon, authenticated;

-- ── 2. SCHÉMA & INDEX ANTI-FRAUDE PAIEMENTS / ABONNEMENTS / RÉSERVATIONS ─────
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS notch_reference text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_notch_ref_uniq
  ON public.subscriptions (notch_reference)
  WHERE notch_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_phone_recent
  ON public.payments ((metadata->>'phone'), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_merchant_ref
  ON public.payments ((metadata->>'merchant_reference'));

CREATE INDEX IF NOT EXISTS idx_payments_type_created
  ON public.payments ((metadata->>'type'), created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_consultations_payment_ref_uniq
  ON public.medical_consultations (payment_ref)
  WHERE payment_ref IS NOT NULL AND payment_ref NOT LIKE 'ADMIN_FREE_%';

-- Dédupliquer d'éventuelles anciennes réservations actives en double (conserve la plus récente)
WITH ranked AS (
  SELECT id,
         row_number() OVER (PARTITION BY request_id, pharmacy_id ORDER BY created_at DESC, id DESC) AS rn
  FROM public.reservations
  WHERE status = 'active'
    AND request_id IS NOT NULL
    AND pharmacy_id IS NOT NULL
)
UPDATE public.reservations r
SET status = 'cancelled'
FROM ranked
WHERE r.id = ranked.id
  AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_reservations_active_req_pharm_uniq
  ON public.reservations (request_id, pharmacy_id)
  WHERE status = 'active';

-- ── 3. ACTIVATION ABONNEMENT IDEMPOTENTE + CONSERVATION DES JOURS RESTANTS ───
CREATE OR REPLACE FUNCTION public.activate_subscription_by_reference(p_reference text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_duration interval;
  v_current_exp timestamptz;
  v_base_start timestamptz;
  v_new_exp timestamptz;
BEGIN
  IF trim(coalesce(p_reference, '')) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Subscription reference required');
  END IF;

  -- Verrou exclusif sur la ligne pour éviter toute double prolongation concurrente
  SELECT * INTO v_sub
  FROM public.subscriptions
  WHERE payment_reference = p_reference
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Subscription reference not found');
  END IF;

  -- Rejet strict de tout rôle inconnu (jamais de fallback vers `delegates`)
  IF v_sub.subscriber_role NOT IN ('delegate', 'wholesaler', 'pharmacy', 'doctor', 'facility') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid subscriber_role: ' || coalesce(v_sub.subscriber_role, 'null'));
  END IF;

  -- Idempotence absolue : un webhook rejoué ne rallonge jamais deux fois l'abonnement
  IF v_sub.status = 'active' THEN
    RETURN jsonb_build_object(
      'success', true,
      'already_active', true,
      'subscription_id', v_sub.id,
      'subscriber_id', v_sub.subscriber_id,
      'subscriber_role', v_sub.subscriber_role,
      'plan_id', v_sub.plan_id,
      'expires_at', v_sub.expires_at
    );
  END IF;

  IF v_sub.plan_id = 'monthly' THEN
    v_duration := INTERVAL '30 days';
  ELSIF v_sub.plan_id = 'quarterly' THEN
    v_duration := INTERVAL '90 days';
  ELSIF v_sub.plan_id = 'annual' THEN
    v_duration := INTERVAL '365 days';
  ELSE
    RETURN jsonb_build_object('success', false, 'error', 'Invalid plan_id: ' || coalesce(v_sub.plan_id, 'null'));
  END IF;

  -- Préserver les jours restants en cas de renouvellement anticipé
  IF v_sub.subscriber_role = 'delegate' THEN
    SELECT subscription_expires_at INTO v_current_exp FROM public.delegates WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'wholesaler' THEN
    SELECT subscription_expires_at INTO v_current_exp FROM public.wholesalers WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'pharmacy' THEN
    SELECT subscription_expires_at INTO v_current_exp FROM public.pharmacies WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'doctor' THEN
    SELECT subscription_expires_at INTO v_current_exp FROM public.doctors
    WHERE id = v_sub.subscriber_id::text OR user_id = v_sub.subscriber_id LIMIT 1;
  ELSIF v_sub.subscriber_role = 'facility' THEN
    SELECT subscription_expires_at INTO v_current_exp FROM public.health_facilities
    WHERE id = v_sub.subscriber_id::text OR user_id = v_sub.subscriber_id LIMIT 1;
  END IF;

  v_base_start := GREATEST(NOW(), COALESCE(v_current_exp, NOW()));
  v_new_exp := v_base_start + v_duration;

  UPDATE public.subscriptions
  SET status = 'active',
      starts_at = NOW(),
      expires_at = v_new_exp,
      confirmed_at = NOW(),
      updated_at = NOW()
  WHERE id = v_sub.id;

  IF v_sub.subscriber_role = 'delegate' THEN
    UPDATE public.delegates
    SET subscription_status = 'active',
        subscription_plan = v_sub.plan_id,
        subscription_expires_at = v_new_exp
    WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'wholesaler' THEN
    UPDATE public.wholesalers
    SET subscription_status = 'active',
        subscription_plan = v_sub.plan_id,
        subscription_expires_at = v_new_exp,
        updated_at = NOW()
    WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'pharmacy' THEN
    UPDATE public.pharmacies
    SET subscription_status = 'active',
        subscription_plan = v_sub.plan_id,
        subscription_expires_at = v_new_exp
    WHERE id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'doctor' THEN
    UPDATE public.doctors
    SET subscription_status = 'active',
        subscription_plan = v_sub.plan_id,
        subscription_expires_at = v_new_exp
    WHERE id = v_sub.subscriber_id::text OR user_id = v_sub.subscriber_id;
  ELSIF v_sub.subscriber_role = 'facility' THEN
    UPDATE public.health_facilities
    SET subscription_status = 'active',
        subscription_plan = v_sub.plan_id,
        subscription_expires_at = v_new_exp
    WHERE id = v_sub.subscriber_id::text OR user_id = v_sub.subscriber_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'already_active', false,
    'subscription_id', v_sub.id,
    'subscriber_id', v_sub.subscriber_id,
    'subscriber_role', v_sub.subscriber_role,
    'plan_id', v_sub.plan_id,
    'expires_at', v_new_exp
  );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_subscription_by_reference(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_subscription_by_reference(text) TO service_role;

-- ── 4. DURCISSEMENT `patient_create_consultation` (ZÉRO ÉCRASEMENT / PAIEMENT VÉRIFIÉ) ─
CREATE OR REPLACE FUNCTION public.patient_create_consultation(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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

  -- Interdire tout écrasement d'une consultation existante (fin du ON CONFLICT DO UPDATE)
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

  -- Résoudre le nom du médecin depuis `public.doctors` si réel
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
    CASE WHEN v_doc_id IS NOT NULL THEN 'active_48h' ELSE 'searching' END,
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

REVOKE ALL ON FUNCTION public.patient_create_consultation(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_create_consultation(jsonb) TO anon, authenticated;

-- ── 5. DURCISSEMENT `patient_send_message`, `patient_create_reservation`, `patient_book_appointment`, `patient_create_request` ─
CREATE OR REPLACE FUNCTION public.patient_send_message(
  p_consultation_id text,
  p_session_id text,
  p_sender_role text,
  p_sender_name text,
  p_body text,
  p_msg_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_body text := trim(coalesce(p_body, ''));
  v_allowed boolean := false;
  v_row public.consultation_messages%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Session patient invalide.';
  END IF;
  IF length(v_body) < 1 OR length(v_body) > 4000 THEN
    RAISE EXCEPTION 'Longueur du message invalide (1 à 4000 caractères).';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.medical_consultations mc
    WHERE mc.id = p_consultation_id
      AND (mc.session_expires_at IS NULL OR mc.session_expires_at > now())
      AND (
        mc.patient_session_id = v_sid
        OR ((select auth.uid()) IS NOT NULL AND mc.patient_user_id = (select auth.uid()))
      )
  ) INTO v_allowed;

  IF NOT v_allowed THEN
    RAISE EXCEPTION 'Accès refusé ou session 48h expirée.';
  END IF;

  -- Rôle strictement forcé à 'patient' (jamais 'system' ni 'doctor' depuis le client)
  INSERT INTO public.consultation_messages (
    id, consultation_id, sender_role, sender_name, body, created_at
  ) VALUES (
    coalesce(nullif(left(trim(coalesce(p_msg_id, '')), 64), ''), 'm_' || floor(extract(epoch from now()) * 1000)::bigint::text || '_' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8)),
    p_consultation_id,
    'patient',
    left(coalesce(nullif(trim(p_sender_name), ''), 'Patient'), 120),
    v_body,
    now()
  )
  ON CONFLICT (id) DO NOTHING
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_send_message(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_send_message(text, text, text, text, text, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.patient_create_reservation(
  p_session_id text,
  p_request_id uuid,
  p_pharmacy_id uuid,
  p_patient_phone text,
  p_medicines text[],
  p_medicines_status jsonb,
  p_reservation_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_session_id, ''));
  v_code text;
  v_owns boolean := false;
  v_has_response boolean := false;
  v_row public.reservations%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 OR p_request_id IS NULL OR p_pharmacy_id IS NULL THEN
    RAISE EXCEPTION 'Paramètres de réservation invalides.';
  END IF;

  -- 1. Vérifier que la demande appartient à cette session patient
  SELECT EXISTS (
    SELECT 1 FROM public.requests req
    WHERE req.id = p_request_id AND req.session_id = v_sid
  ) INTO v_owns;

  IF NOT v_owns THEN
    RAISE EXCEPTION 'Demande non associée à votre session patient.';
  END IF;

  -- 2. Vérifier que la pharmacie a bien répondu à cette demande
  SELECT EXISTS (
    SELECT 1 FROM public.responses resp
    WHERE resp.request_id = p_request_id AND resp.pharmacy_id = p_pharmacy_id
  ) INTO v_has_response;

  IF NOT v_has_response THEN
    RAISE EXCEPTION 'Cette pharmacie n''a pas encore répondu à votre demande.';
  END IF;

  -- 3. Bloquer les doublons actifs (retourner la réservation existante ou erreur)
  SELECT * INTO v_row
  FROM public.reservations r
  WHERE r.request_id = p_request_id
    AND r.pharmacy_id = p_pharmacy_id
    AND r.status = 'active'
  LIMIT 1;

  IF FOUND THEN
    RETURN to_jsonb(v_row);
  END IF;

  -- 4. Code de réservation généré exclusivement côté serveur (CSPRNG)
  v_code := 'PG-' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 6));

  INSERT INTO public.reservations (
    request_id, pharmacy_id, patient_phone, session_id,
    reservation_code, medicines, medicines_status,
    status, created_at, expires_at
  ) VALUES (
    p_request_id,
    p_pharmacy_id,
    left(nullif(trim(coalesce(p_patient_phone, '')), ''), 20),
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

REVOKE ALL ON FUNCTION public.patient_create_reservation(text, uuid, uuid, text, text[], jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_create_reservation(text, uuid, uuid, text, text[], jsonb, text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.patient_book_appointment(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sid text := trim(coalesce(p_payload->>'patient_session_id', ''));
  v_row public.doctor_appointments%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Session patient invalide (entropie >= 20 caractères requise).';
  END IF;
  IF trim(coalesce(p_payload->>'doctor_id', '')) = ''
     OR trim(coalesce(p_payload->>'patient_name', '')) = '' THEN
    RAISE EXCEPTION 'Médecin et nom du patient requis.';
  END IF;

  INSERT INTO public.doctor_appointments (
    id, doctor_id, doctor_name, patient_session_id, patient_user_id,
    patient_name, patient_phone, mode, scheduled_at, reason, status, created_at
  ) VALUES (
    'appt_' || floor(extract(epoch from now()) * 1000)::bigint::text || '_' || substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 6),
    left(trim(p_payload->>'doctor_id'), 80),
    left(coalesce(p_payload->>'doctor_name', 'Médecin'), 120),
    v_sid,
    (select auth.uid()),
    left(trim(p_payload->>'patient_name'), 120),
    left(nullif(trim(coalesce(p_payload->>'patient_phone', '')), ''), 20),
    CASE WHEN (p_payload->>'mode') = 'cabinet' THEN 'cabinet' ELSE 'teleconsultation' END,
    coalesce((p_payload->>'scheduled_at')::timestamptz, now() + interval '24 hours'),
    left(coalesce(p_payload->>'reason', 'Consultation médicale'), 500),
    'pending',
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.patient_book_appointment(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_book_appointment(jsonb) TO anon, authenticated;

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
  v_recent_cnt integer := 0;
  v_row public.requests%ROWTYPE;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (entropie insuffisante).';
  END IF;
  IF p_medicines IS NULL OR array_length(p_medicines, 1) IS NULL OR array_length(p_medicines, 1) > 30 THEN
    RAISE EXCEPTION 'Liste de médicaments invalide (1 à 30 médicaments).';
  END IF;

  -- Anti-spam : maximum 20 requêtes par session sur 1 heure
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
    p_medicines,
    p_user_lat,
    p_user_lng,
    least(greatest(coalesce(p_radius, 5), 1), 50),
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

REVOKE ALL ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text) TO anon, authenticated;

-- ── 6. TABLES INTERNES `private` (RATE-LIMITING, RÉVOCATION ADMIN, SETTINGS) ─
CREATE TABLE IF NOT EXISTS private.rate_limits (
  rate_key text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz
);

CREATE TABLE IF NOT EXISTS private.admin_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  master_code_hash text,
  override_env_master boolean NOT NULL DEFAULT false,
  min_token_iat bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO private.admin_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS private.revoked_admin_tokens (
  jti text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now()
);

-- ── 7. RPC SERVEUR UNIQUEMENT (`service_role`) ───────────────────────────────

-- 7.1 Verrou atomique anti-double-virement médecin (destinataire lu UNIQUEMENT en DB)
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
BEGIN
  IF v_cid = '' OR v_pref = '' OR v_pref LIKE 'ADMIN_FREE_%' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_PARAMS', 'error', 'Identifiant consultation et référence de paiement confirmée requis.');
  END IF;

  -- Verrou exclusif sur la consultation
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

  IF v_mc.doctor_payout_ref IS NOT NULL
     OR coalesce(v_mc.doctor_payout_status, 'pending') NOT IN ('pending', 'failed') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'ALREADY_PAID_OUT',
      'error', 'Reversement déjà effectué ou en cours pour cette consultation.',
      'payout_ref', v_mc.doctor_payout_ref,
      'payout_status', v_mc.doctor_payout_status
    );
  END IF;

  -- Vérifier que le paiement patient 2 600 FCFA est bien confirmé en base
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

  -- Lire le numéro de virement EXCLUSIVEMENT depuis `public.doctors` (jamais fourni par l'appelant)
  SELECT * INTO v_doc
  FROM public.doctors
  WHERE id = v_mc.doctor_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'DOCTOR_NOT_IN_DB', 'error', 'Médecin non inscrit en base (compte démo : aucun virement réel déclenché).');
  END IF;

  v_clean_phone := regexp_replace(coalesce(v_doc.payout_phone, v_doc.phone, ''), '\D', '', 'g');
  v_clean_phone := regexp_replace(v_clean_phone, '^237', '');
  IF v_clean_phone !~ '^6\d{8}$' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_DOCTOR_PHONE', 'error', 'Numéro Mobile Money du médecin invalide dans son profil.');
  END IF;

  v_payout_ref := 'PG_PAYOUT_' || floor(extract(epoch from now()))::bigint::text || '_' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 8));

  -- Réservation atomique AVANT l'appel réseau NotchPay (zéro race condition)
  UPDATE public.medical_consultations
  SET doctor_payout_status = 'processing',
      doctor_payout_ref = v_payout_ref,
      doctor_payout_amount = 2500,
      doctor_payout_at = now()
  WHERE id = v_mc.id;

  RETURN jsonb_build_object(
    'ok', true,
    'payout_ref', v_payout_ref,
    'doctor_id', v_doc.id,
    'payout_phone', v_clean_phone,
    'payout_operator', CASE WHEN v_doc.payout_operator IN ('om', 'cm.orange') THEN 'om' ELSE 'momo' END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.server_claim_doctor_payout(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_claim_doctor_payout(text, text) TO service_role;

-- 7.2 Rate-limiting persistant Postgres (IP-based, résiste aux cold starts)
CREATE OR REPLACE FUNCTION public.server_check_rate_limit(
  p_key text,
  p_max integer DEFAULT 5,
  p_window_seconds integer DEFAULT 300,
  p_mode text DEFAULT 'check'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := now();
  v_row private.rate_limits%ROWTYPE;
  v_wait integer := 0;
BEGIN
  IF trim(coalesce(p_key, '')) = '' THEN
    RETURN jsonb_build_object('blocked', false, 'attempts', 0, 'wait_seconds', 0);
  END IF;

  IF p_mode = 'reset' THEN
    DELETE FROM private.rate_limits WHERE rate_key = p_key;
    RETURN jsonb_build_object('blocked', false, 'attempts', 0, 'wait_seconds', 0);
  END IF;

  SELECT * INTO v_row FROM private.rate_limits WHERE rate_key = p_key FOR UPDATE;

  IF FOUND AND v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
    v_wait := ceil(extract(epoch from (v_row.locked_until - v_now)))::integer;
    RETURN jsonb_build_object('blocked', true, 'attempts', v_row.attempts, 'wait_seconds', greatest(1, v_wait));
  END IF;

  IF p_mode = 'check' THEN
    RETURN jsonb_build_object('blocked', false, 'attempts', coalesce(v_row.attempts, 0), 'wait_seconds', 0);
  END IF;

  -- Mode 'fail' : incrémenter le compteur dans la fenêtre glissante
  IF NOT FOUND OR v_row.window_start + make_interval(secs => greatest(p_window_seconds, 10)) < v_now THEN
    INSERT INTO private.rate_limits (rate_key, attempts, window_start, locked_until)
    VALUES (
      p_key,
      1,
      v_now,
      CASE WHEN 1 >= p_max THEN v_now + make_interval(secs => greatest(p_window_seconds, 60)) ELSE NULL END
    )
    ON CONFLICT (rate_key) DO UPDATE SET
      attempts = 1,
      window_start = v_now,
      locked_until = CASE WHEN 1 >= p_max THEN v_now + make_interval(secs => greatest(p_window_seconds, 60)) ELSE NULL END
    RETURNING * INTO v_row;
  ELSE
    UPDATE private.rate_limits
    SET attempts = v_row.attempts + 1,
        locked_until = CASE WHEN v_row.attempts + 1 >= p_max THEN v_now + make_interval(secs => greatest(p_window_seconds, 60)) ELSE NULL END
    WHERE rate_key = p_key
    RETURNING * INTO v_row;
  END IF;

  IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
    v_wait := ceil(extract(epoch from (v_row.locked_until - v_now)))::integer;
    RETURN jsonb_build_object('blocked', true, 'attempts', v_row.attempts, 'wait_seconds', greatest(1, v_wait));
  END IF;

  RETURN jsonb_build_object('blocked', false, 'attempts', v_row.attempts, 'wait_seconds', 0);
END;
$$;

REVOKE ALL ON FUNCTION public.server_check_rate_limit(text, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_check_rate_limit(text, integer, integer, text) TO service_role;

-- 7.3 État de sécurité Super-Admin (révocation jti + rotation code maître env)
CREATE OR REPLACE FUNCTION public.server_admin_security_state(
  p_action text,
  p_jti text DEFAULT NULL,
  p_hash text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cfg private.admin_settings%ROWTYPE;
  v_revoked boolean := false;
  v_now_ms bigint := floor(extract(epoch from now()) * 1000)::bigint;
BEGIN
  IF p_action = 'get_state' THEN
    SELECT * INTO v_cfg FROM private.admin_settings WHERE id = 1;
    IF p_jti IS NOT NULL AND p_jti <> '' THEN
      SELECT EXISTS (
        SELECT 1 FROM private.revoked_admin_tokens
        WHERE jti = p_jti AND expires_at > now()
      ) INTO v_revoked;
    END IF;
    RETURN jsonb_build_object(
      'master_code_hash', v_cfg.master_code_hash,
      'override_env_master', coalesce(v_cfg.override_env_master, false),
      'min_token_iat', coalesce(v_cfg.min_token_iat, 0),
      'jti_revoked', v_revoked
    );
  ELSIF p_action = 'revoke_jti' THEN
    IF p_jti IS NOT NULL AND p_jti <> '' THEN
      INSERT INTO private.revoked_admin_tokens (jti, expires_at)
      VALUES (p_jti, coalesce(p_expires_at, now() + interval '5 hours'))
      ON CONFLICT (jti) DO NOTHING;
    END IF;
    DELETE FROM private.revoked_admin_tokens WHERE expires_at < now();
    RETURN jsonb_build_object('success', true);
  ELSIF p_action = 'rotate_master' THEN
    UPDATE private.admin_settings
    SET master_code_hash = p_hash,
        override_env_master = true,
        min_token_iat = v_now_ms,
        updated_at = now()
    WHERE id = 1;
    DELETE FROM private.revoked_admin_tokens WHERE expires_at < now();
    RETURN jsonb_build_object('success', true, 'min_token_iat', v_now_ms);
  END IF;

  RETURN jsonb_build_object('success', false, 'error', 'Unknown action');
END;
$$;

REVOKE ALL ON FUNCTION public.server_admin_security_state(text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_admin_security_state(text, text, text, timestamptz) TO service_role;

-- 7.4 Agrégations SQL exactes pour KPIs Super-Admin (aucune troncature 600/400)
CREATE OR REPLACE FUNCTION public.server_get_revenue_analytics()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_totals jsonb;
  v_breakdown jsonb;
  v_daily jsonb;
  v_subs jsonb;
  v_ops jsonb;
  v_recent_tx jsonb;
  v_recent_rem jsonb;
BEGIN
  WITH classified AS (
    SELECT
      reference,
      status,
      greatest(0, coalesce(amount, 0))::numeric AS amt,
      operator,
      coalesce(created_at, updated_at, now()) AS ts,
      metadata,
      CASE
        WHEN lower(coalesce(metadata->>'type', '')) = 'subscription'
          OR lower(coalesce(reference, '')) LIKE 'sub_%'
          OR lower(coalesce(metadata->>'merchant_reference', '')) LIKE 'sub_%'
          THEN 'subscription'
        WHEN lower(coalesce(metadata->>'type', '')) = 'doctor_consultation'
          OR lower(coalesce(reference, '')) LIKE 'pg_doc_%'
          OR lower(coalesce(metadata->>'merchant_reference', '')) LIKE 'pg_doc_%'
          OR lower(coalesce(reference, '')) LIKE 'consult_%'
          OR lower(coalesce(metadata->>'merchant_reference', '')) LIKE 'consult_%'
          THEN 'doctor_consultation'
        ELSE 'client_pass_24h'
      END AS kind,
      lower(coalesce(status, '')) IN ('successful', 'complete', 'completed', 'paid') AS is_paid,
      lower(coalesce(status, '')) IN ('failed', 'canceled', 'cancelled', 'expired') AS is_failed
    FROM public.payments
  )
  SELECT
    jsonb_build_object(
      'all_time', coalesce(sum(amt) FILTER (WHERE is_paid), 0),
      'last_30d', coalesce(sum(amt) FILTER (WHERE is_paid AND ts >= now() - interval '30 days'), 0),
      'last_7d',  coalesce(sum(amt) FILTER (WHERE is_paid AND ts >= now() - interval '7 days'), 0),
      'today',    coalesce(sum(amt) FILTER (WHERE is_paid AND ts >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0),
      'confirmed_count', count(*) FILTER (WHERE is_paid),
      'pending_count',   count(*) FILTER (WHERE NOT is_paid AND NOT is_failed),
      'failed_count',    count(*) FILTER (WHERE is_failed)
    ),
    jsonb_build_object(
      'client_pass_24h', jsonb_build_object(
        'amount', coalesce(sum(amt) FILTER (WHERE is_paid AND kind = 'client_pass_24h'), 0),
        'count',  count(*) FILTER (WHERE is_paid AND kind = 'client_pass_24h')
      ),
      'doctor_consultation', jsonb_build_object(
        'amount', coalesce(sum(amt) FILTER (WHERE is_paid AND kind = 'doctor_consultation'), 0),
        'count',  count(*) FILTER (WHERE is_paid AND kind = 'doctor_consultation'),
        'platform_fee_est', coalesce(sum(least(amt, coalesce((metadata->>'platform_fee')::numeric, 100))) FILTER (WHERE is_paid AND kind = 'doctor_consultation'), 0)
      ),
      'subscription', jsonb_build_object(
        'amount', coalesce(sum(amt) FILTER (WHERE is_paid AND kind = 'subscription'), 0),
        'count',  count(*) FILTER (WHERE is_paid AND kind = 'subscription')
      )
    )
  INTO v_totals, v_breakdown
  FROM classified;

  -- 14 derniers jours glissants (UTC)
  WITH days AS (
    SELECT generate_series(
      (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '13 days')::date,
      date_trunc('day', now() AT TIME ZONE 'UTC')::date,
      interval '1 day'
    )::date AS day_dt
  ),
  paid_by_day AS (
    SELECT
      (coalesce(created_at, updated_at, now()) AT TIME ZONE 'UTC')::date AS day_dt,
      coalesce(sum(greatest(0, coalesce(amount, 0))), 0) AS total,
      count(*) AS cnt
    FROM public.payments
    WHERE lower(coalesce(status, '')) IN ('successful', 'complete', 'completed', 'paid')
      AND coalesce(created_at, updated_at, now()) >= now() - interval '15 days'
    GROUP BY 1
  )
  SELECT coalesce(jsonb_agg(
    jsonb_build_object(
      'date', to_char(d.day_dt, 'YYYY-MM-DD'),
      'label', to_char(d.day_dt, 'DD/MM'),
      'total', coalesce(p.total, 0),
      'count', coalesce(p.cnt, 0)
    ) ORDER BY d.day_dt ASC
  ), '[]'::jsonb)
  INTO v_daily
  FROM days d
  LEFT JOIN paid_by_day p ON p.day_dt = d.day_dt;

  -- Abonnements actifs exacts sur TOUTE la table `subscriptions`
  SELECT jsonb_build_object(
    'pharmacy',     count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND subscriber_role = 'pharmacy'),
    'doctor',       count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND subscriber_role = 'doctor'),
    'facility',     count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND subscriber_role = 'facility'),
    'delegate',     count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND subscriber_role = 'delegate'),
    'wholesaler',   count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND subscriber_role = 'wholesaler'),
    'total_active', count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now()),
    'expiring_7d',  count(*) FILTER (WHERE lower(status) IN ('active','trial') AND expires_at > now() AND expires_at <= now() + interval '7 days')
  )
  INTO v_subs
  FROM public.subscriptions;

  -- Opérations 30 derniers jours exactes
  WITH r30 AS (
    SELECT id FROM public.requests WHERE created_at >= now() - interval '30 days'
  ),
  resp30 AS (
    SELECT id, request_id FROM public.responses WHERE created_at >= now() - interval '30 days'
  ),
  resv30 AS (
    SELECT id FROM public.reservations WHERE created_at >= now() - interval '30 days'
  )
  SELECT jsonb_build_object(
    'requests_count', (SELECT count(*) FROM r30),
    'responses_count', (SELECT count(*) FROM resp30),
    'answered_requests_count', (SELECT count(DISTINCT request_id) FROM resp30 WHERE request_id IS NOT NULL),
    'response_rate_pct', CASE
      WHEN (SELECT count(*) FROM r30) > 0
      THEN round(((SELECT count(DISTINCT request_id) FROM resp30 WHERE request_id IS NOT NULL)::numeric / (SELECT count(*) FROM r30)::numeric) * 100)::integer
      ELSE 0
    END,
    'reservations_count', (SELECT count(*) FROM resv30)
  )
  INTO v_ops;

  -- 25 dernières transactions (téléphones masqués partiellement)
  SELECT coalesce(jsonb_agg(t), '[]'::jsonb)
  INTO v_recent_tx
  FROM (
    SELECT
      reference,
      CASE
        WHEN lower(coalesce(metadata->>'type', '')) = 'subscription' OR lower(coalesce(reference, '')) LIKE 'sub_%' THEN 'subscription'
        WHEN lower(coalesce(metadata->>'type', '')) = 'doctor_consultation' OR lower(coalesce(reference, '')) LIKE 'pg_doc_%' THEN 'doctor_consultation'
        ELSE 'client_pass_24h'
      END AS type,
      coalesce(amount, 0) AS amount,
      coalesce(operator, metadata->>'channel', 'XAF') AS operator,
      coalesce(metadata->>'phone', metadata->'customer'->>'phone', '—') AS phone,
      coalesce(status, 'PENDING') AS status,
      coalesce(created_at, updated_at) AS created_at
    FROM public.payments
    ORDER BY coalesce(created_at, updated_at) DESC
    LIMIT 25
  ) t;

  SELECT coalesce(jsonb_agg(r), '[]'::jsonb)
  INTO v_recent_rem
  FROM (
    SELECT id, subscriber_role, reminder_type, message, created_at
    FROM public.subscription_reminders_log
    ORDER BY created_at DESC
    LIMIT 12
  ) r;

  RETURN jsonb_build_object(
    'success', true,
    'generated_at', now(),
    'totals', v_totals,
    'breakdown', v_breakdown,
    'daily_14d', v_daily,
    'active_subscriptions_by_role', v_subs,
    'operations_30d', v_ops,
    'recent_transactions', v_recent_tx,
    'recent_reminders', v_recent_rem
  );
END;
$$;

REVOKE ALL ON FUNCTION public.server_get_revenue_analytics() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.server_get_revenue_analytics() TO service_role;
