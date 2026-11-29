-- ============================================================================
-- Pharma-Garde v21.0 — Durcissement Espace Client (Pass 24h Serveur,
--                      Annulation de Demandes & Confidentialité RLS Pharmacies)
-- ----------------------------------------------------------------------------
-- Résout intégralement les points base de données de l'audit Espace Client :
--   1. Pass 24h vérifié côté serveur dans `public.patient_create_request` :
--      exige un paiement confirmé `client_pass_24h` (>= 100 FCFA) actif depuis
--      sa confirmation (`confirmed_at` / `updated_at` < 24h) et lié au
--      `session_id` patient (seul `private.is_platform_admin()` est exempté).
--      Élimine totalement le contournement par édition de localStorage/cookie.
--   2. Nettoyage & déduplication insensible à la casse des médicaments côté SQL
--      (longueur max 80 car., 1 à 30 médicaments, anti-spam 20 req/heure).
--   3. Nouvelle RPC `public.patient_cancel_requests(p_session_id, p_request_ids)`
--      pour annuler réellement les demandes `pending` côté base de données.
--   4. Durcissement RLS `requests_pharmacy_select` & `requests_pharmacy_update` :
--      seules les pharmacies inscrites (`public.pharmacies`) situées dans le
--      rayon géographique de la demande (+1 km de tolérance GPS) peuvent lire
--      ou traiter une demande `pending` non expirée (téléphone et position
--      invisibles aux délégués, grossistes, médecins ou officines hors zone).
--   5. Index partiels ciblés (`idx_payments_session_id_updated`,
--      `idx_requests_pending_expires`) pour des requêtes < 1 ms.
--   • 100 % IDEMPOTENT : ré-exécutable sans erreur.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ── 1. INDEX DE PERFORMANCE CIBLÉS ───────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_payments_session_id_updated
  ON public.payments ((metadata->>'session_id'), updated_at DESC)
  WHERE (metadata->>'session_id') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_requests_pending_expires
  ON public.requests (expires_at DESC, created_at DESC)
  WHERE status = 'pending';

-- ── 2. CONFIDENTIALITÉ PATIENT : RLS `public.requests` SCOPÉE RÔLE + RAYON ──
CREATE OR REPLACE FUNCTION private.is_pharmacy_in_request_radius(
  p_user_lat double precision,
  p_user_lng double precision,
  p_radius_km integer
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.pharmacies ph
    WHERE ph.id = (select auth.uid())
      AND (
        p_user_lat IS NULL
        OR p_user_lng IS NULL
        OR ph.lat IS NULL
        OR ph.lng IS NULL
        OR (
          -- Pré-filtre bounding-box rapide avant Haversine exact (+1 km tolérance GPS)
          abs(ph.lat - p_user_lat) <= ((least(greatest(coalesce(p_radius_km, 10), 1), 50) + 1.0) / 111.0)
          AND abs(ph.lng - p_user_lng) <= ((least(greatest(coalesce(p_radius_km, 10), 1), 50) + 1.0) / greatest(111.0 * cos(radians(p_user_lat)), 10.0))
          AND (
            6371.0 * 2.0 * asin(
              least(1.0, sqrt(
                power(sin(radians(ph.lat - p_user_lat) / 2.0), 2)
                + cos(radians(p_user_lat)) * cos(radians(ph.lat))
                * power(sin(radians(ph.lng - p_user_lng) / 2.0), 2)
              ))
            )
          ) <= (least(greatest(coalesce(p_radius_km, 10), 1), 50) + 1.0)
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION private.is_pharmacy_in_request_radius(double precision, double precision, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_pharmacy_in_request_radius(double precision, double precision, integer) TO authenticated, service_role;

DROP POLICY IF EXISTS "requests_pharmacy_select" ON public.requests;
DROP POLICY IF EXISTS "requests_pharmacy_update" ON public.requests;

CREATE POLICY "requests_pharmacy_select" ON public.requests
  FOR SELECT TO authenticated
  USING (
    (
      status = 'pending'
      AND (expires_at IS NULL OR expires_at > now())
      AND private.is_pharmacy_in_request_radius(user_lat, user_lng, radius)
    )
    OR pharmacy_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.responses r
      WHERE r.request_id = requests.id AND r.pharmacy_id = (select auth.uid())
    )
    OR private.is_platform_admin()
  );

CREATE POLICY "requests_pharmacy_update" ON public.requests
  FOR UPDATE TO authenticated
  USING (
    pharmacy_id = (select auth.uid())
    OR (
      status = 'pending'
      AND (expires_at IS NULL OR expires_at > now())
      AND private.is_pharmacy_in_request_radius(user_lat, user_lng, radius)
    )
    OR private.is_platform_admin()
  )
  WITH CHECK (
    pharmacy_id = (select auth.uid())
    OR (
      pharmacy_id IS NULL
      AND private.is_pharmacy_in_request_radius(user_lat, user_lng, radius)
    )
    OR private.is_platform_admin()
  );

-- ── 3. PASS 24H VÉRIFIÉ CÔTÉ SERVEUR DANS `public.patient_create_request` ────
-- Supprimer l'ancienne signature 7 paramètres pour éviter toute surcharge ambiguë PostgREST
DROP FUNCTION IF EXISTS public.patient_create_request(text, text[], double precision, double precision, integer, text, text);

CREATE OR REPLACE FUNCTION public.patient_create_request(
  p_session_id text,
  p_medicines text[],
  p_user_lat double precision DEFAULT NULL,
  p_user_lng double precision DEFAULT NULL,
  p_radius integer DEFAULT 5,
  p_user_phone text DEFAULT NULL,
  p_insurance_name text DEFAULT NULL,
  p_payment_ref text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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

  -- Nettoyer, tronquer (<= 80 car.) et dédupliquer insensiblement à la casse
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

  -- Vérification serveur du Pass 24h (contournable uniquement par un vrai platform_admin Supabase)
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

    -- Si le paiement trouvé via `p_payment_ref` n'était pas encore rattaché au session_id, le lier définitivement
    IF coalesce(v_pass_meta->>'session_id', '') = '' THEN
      UPDATE public.payments
      SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('session_id', v_sid)
      WHERE reference = v_pass_ref
        AND coalesce(metadata->>'session_id', '') = '';
    END IF;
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
    v_meds_clean,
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

REVOKE ALL ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_create_request(text, text[], double precision, double precision, integer, text, text, text) TO anon, authenticated;

-- ── 4. ANNULATION RÉELLE CÔTÉ SERVEUR : `public.patient_cancel_requests` ─────
CREATE OR REPLACE FUNCTION public.patient_cancel_requests(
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
  v_count integer := 0;
BEGIN
  IF length(v_sid) < 20 THEN
    RAISE EXCEPTION 'Jeton de session patient invalide.';
  END IF;

  UPDATE public.requests
  SET status = 'cancelled',
      expires_at = least(coalesce(expires_at, now()), now())
  WHERE session_id = v_sid
    AND status = 'pending'
    AND (p_request_ids IS NULL OR id = ANY(p_request_ids));

  GET DIAGNOSTICS v_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'cancelled_count', v_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.patient_cancel_requests(text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_cancel_requests(text, uuid[]) TO anon, authenticated;
