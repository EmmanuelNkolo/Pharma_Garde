-- ============================================================================
-- Pharma-Garde v22.0 — Durcissement Partage DMP (`redeem_dmp_share_code`)
-- ----------------------------------------------------------------------------
-- Résout intégralement les points serveur de l'audit Carnet Médical (DMP) :
--   1. Vérification stricte du rôle professionnel côté base (médecin, pharmacie,
--      laboratoire, hôpital, clinique ou platform_admin) via `auth.uid()` :
--      aucun compte standard ne peut appeler la RPC ni falsifier `actor_role`
--      ou `actor_name` dans le journal d'audit du patient.
--   2. Rate-limiting persistant Postgres (`private.rate_limits`) : max 5 échecs
--      en 5 minutes par compte (verrouillage 15 min), persisté même en cas
--      d'erreur (retour JSON `{ ok: false, error }` sans rollback).
--   3. Minimisation des données patient retournées selon `allowed_categories`
--      (allergies, antécédents et contact ICE masqués si seules des analyses
--      ou de l'imagerie sont partagées).
--   • 100 % IDEMPOTENT : ré-exécutable sans erreur.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS private.rate_limits (
  rate_key text PRIMARY KEY,
  attempts integer NOT NULL DEFAULT 0,
  window_start timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz
);

CREATE OR REPLACE FUNCTION public.redeem_dmp_share_code(
  p_share_code text,
  p_actor_role text DEFAULT NULL,
  p_actor_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_now timestamptz := now();
  v_rate_key text;
  v_rl private.rate_limits%ROWTYPE;
  v_wait integer := 0;
  v_real_role text := NULL;
  v_real_name text := NULL;
  v_grant public.patient_share_grants%ROWTYPE;
  v_profile public.patient_profiles%ROWTYPE;
  v_records jsonb;
  v_share_clinical boolean := false;
  v_share_emergency boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'UNAUTHENTICATED', 'error', 'Authentification professionnelle requise.');
  END IF;

  -- 1. Rate-limiting persistant (anti brute-force sur les codes DMP)
  v_rate_key := 'dmp_redeem:' || v_uid::text;
  SELECT * INTO v_rl FROM private.rate_limits WHERE rate_key = v_rate_key FOR UPDATE;
  IF FOUND AND v_rl.locked_until IS NOT NULL AND v_rl.locked_until > v_now THEN
    v_wait := greatest(1, ceil(extract(epoch from (v_rl.locked_until - v_now)))::integer);
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'RATE_LIMITED',
      'error', 'Trop de tentatives invalides. Réessayez dans ' || ceil(v_wait / 60.0)::integer || ' minute(s).'
    );
  END IF;

  -- 2. Résolution EXCLUSIVE de l'identité professionnelle depuis les tables vérifiées (jamais déclarative)
  SELECT 'doctor', trim(coalesce(d.title, 'Dr') || ' ' || coalesce(d.full_name, 'Médecin'))
  INTO v_real_role, v_real_name
  FROM public.doctors d
  WHERE d.user_id = v_uid OR d.id = v_uid::text
  LIMIT 1;

  IF v_real_role IS NULL THEN
    SELECT
      CASE
        WHEN f.facility_type IN ('hospital', 'clinic', 'laboratory') THEN f.facility_type
        WHEN f.facility_type = 'imaging' THEN 'laboratory'
        ELSE 'laboratory'
      END,
      coalesce(nullif(trim(f.name), ''), 'Établissement de santé')
    INTO v_real_role, v_real_name
    FROM public.health_facilities f
    WHERE f.user_id = v_uid OR f.id = v_uid::text
    LIMIT 1;
  END IF;

  IF v_real_role IS NULL THEN
    SELECT 'pharmacy', coalesce(nullif(trim(ph.name), ''), 'Pharmacie')
    INTO v_real_role, v_real_name
    FROM public.pharmacies ph
    WHERE ph.id = v_uid
    LIMIT 1;
  END IF;

  IF v_real_role IS NULL AND private.is_platform_admin() THEN
    v_real_role := 'admin';
    v_real_name := 'Administrateur Pharma-Garde';
  END IF;

  IF v_real_role IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'NOT_A_HEALTH_PRO',
      'error', 'Accès réservé aux professionnels de santé authentifiés (médecin, pharmacie, laboratoire, hôpital ou clinique).'
    );
  END IF;

  -- 3. Recherche du code temporaire actif et non révoqué
  SELECT * INTO v_grant
  FROM public.patient_share_grants
  WHERE share_code = upper(trim(coalesce(p_share_code, '')))
    AND revoked_at IS NULL
    AND expires_at > v_now
  LIMIT 1;

  IF NOT FOUND THEN
    -- Enregistrer l'échec dans private.rate_limits (commit garanti car pas d'exception levée)
    IF v_rl.rate_key IS NULL OR v_rl.window_start < v_now - interval '5 minutes' THEN
      INSERT INTO private.rate_limits (rate_key, attempts, window_start, locked_until)
      VALUES (v_rate_key, 1, v_now, NULL)
      ON CONFLICT (rate_key) DO UPDATE
      SET attempts = 1, window_start = v_now, locked_until = NULL;
    ELSE
      UPDATE private.rate_limits
      SET attempts = attempts + 1,
          locked_until = CASE WHEN attempts + 1 >= 5 THEN v_now + interval '15 minutes' ELSE NULL END
      WHERE rate_key = v_rate_key;
    END IF;
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'INVALID_CODE',
      'error', 'Code de partage invalide, expiré ou révoqué par le patient.'
    );
  END IF;

  -- 4. Vérification stricte du rôle autorisé contre le rôle RÉEL (non falsifiable)
  IF v_grant.target_role <> 'any' AND v_real_role <> 'admin' AND v_grant.target_role <> v_real_role THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'ROLE_MISMATCH',
      'error', 'Ce code de partage est réservé au profil « ' || v_grant.target_role || ' » (votre compte est vérifié comme « ' || v_real_role || ' »).'
    );
  END IF;

  -- Réinitialiser le compteur d'échecs après succès
  DELETE FROM private.rate_limits WHERE rate_key = v_rate_key;

  SELECT * INTO v_profile
  FROM public.patient_profiles
  WHERE user_id = v_grant.patient_user_id
  LIMIT 1;

  SELECT coalesce(jsonb_agg(r ORDER BY r.occurred_at DESC), '[]'::jsonb) INTO v_records
  FROM public.patient_medical_records r
  WHERE (r.patient_user_id = v_grant.patient_user_id OR r.patient_code = v_grant.patient_code)
    AND r.category = ANY(v_grant.allowed_categories);

  -- 5. Journal d'audit NON FALSIFIABLE (acteur & rôle issus de la base)
  INSERT INTO public.patient_access_audit (
    patient_code, patient_user_id, actor_role, actor_name, actor_id, action, details
  ) VALUES (
    v_grant.patient_code,
    v_grant.patient_user_id,
    v_real_role,
    v_real_name,
    v_uid::text,
    'VIEW_DMP',
    'Consultation autorisée via code temporaire ' || v_grant.share_code || ' (catégories : ' || array_to_string(v_grant.allowed_categories, ', ') || ')'
  );

  -- 6. Minimisation des métadonnées patient selon les catégories effectivement autorisées
  v_share_clinical := coalesce(v_grant.allowed_categories, '{}'::text[]) && ARRAY['consultation', 'pharmacy_dispensation', 'hospitalization', 'vitals', 'prescription']::text[];
  v_share_emergency := coalesce(v_grant.allowed_categories, '{}'::text[]) && ARRAY['consultation', 'hospitalization']::text[];

  RETURN jsonb_build_object(
    'ok', true,
    'grant', jsonb_build_object(
      'share_code', v_grant.share_code,
      'expires_at', v_grant.expires_at,
      'allow_append', v_grant.allow_append,
      'allowed_categories', v_grant.allowed_categories
    ),
    'patient', jsonb_build_object(
      'patient_code', v_profile.patient_code,
      'full_name', v_profile.full_name,
      'birth_date', CASE WHEN v_share_emergency THEN v_profile.birth_date ELSE NULL END,
      'gender', CASE WHEN v_share_emergency THEN v_profile.gender ELSE NULL END,
      'blood_group', CASE WHEN v_share_clinical THEN v_profile.blood_group ELSE NULL END,
      'allergies', CASE WHEN v_share_clinical THEN v_profile.allergies ELSE NULL END,
      'chronic_conditions', CASE WHEN v_share_clinical THEN v_profile.chronic_conditions ELSE NULL END,
      'emergency_contact_name', CASE WHEN v_share_emergency THEN v_profile.emergency_contact_name ELSE NULL END,
      'emergency_contact_phone', CASE WHEN v_share_emergency THEN v_profile.emergency_contact_phone ELSE NULL END
    ),
    'records', v_records
  );
END;
$$;

REVOKE ALL ON FUNCTION public.redeem_dmp_share_code(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_dmp_share_code(text, text, text) TO authenticated, service_role;
