-- ============================================================================
-- Pharma-Garde v23.0 — Durcissement Espace Pharmacie (Sécurité, Privacy & RPC)
-- ============================================================================
-- 1. Enrichissement de `pharmacy_stock` (prix, quantité, catégorie, unicité)
--    et `pharmacies.insurance_conventions` pour synchroniser stock & assurances.
-- 2. Durcissement RLS `requests_pharmacy_update` (empêche une officine de
--    modifier ou détourner une demande partagée dans le rayon).
-- 3. Restriction des colonnes `public.pharmacies` lisibles par `anon`
--    (masque email, manager_name, license_number, subscription_*, pharmacy_code).
-- 4. RPC sécurisées pour l'espace pharmacie :
--    - `pharmacy_get_nearby_requests()` : filtre rayon + expiration + déjà répondu
--      côté serveur, distance arrondie, zéro `user_lat`/`user_lng`/`user_phone`,
--      `safe_code` dérivé de l'UUID (élimine le XSS via `session_id`).
--    - `pharmacy_verify_code(p_code)` : vérifie les codes retrait `PG-*` sans
--      cast UUID dangereux et vérifie les vrais délégués dans `public.delegates`.
--    - `pharmacy_confirm_arrival(...)` : validation atomique comptoir
--      (`reservations` + `responses` scopés `auth.uid()`).
--    - `pharmacy_get_stats()` : statistiques réelles 7j/30j + Top 10 + ruptures.
--    - `sync_scheduled_guard_status()` : synchronisation serveur des gardes.
-- ============================================================================

-- 1. Colonnes de synchronisation stock & conventions assurances
ALTER TABLE public.pharmacy_stock
  ADD COLUMN IF NOT EXISTS unit_price integer,
  ADD COLUMN IF NOT EXISTS quantity integer,
  ADD COLUMN IF NOT EXISTS category text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pharmacy_stock_owner_key
  ON public.pharmacy_stock (pharmacy_id, product_key);

ALTER TABLE public.pharmacies
  ADD COLUMN IF NOT EXISTS insurance_conventions jsonb DEFAULT '{}'::jsonb;

-- 2. Empêcher une officine de modifier une demande patient partagée (`pharmacy_id IS NULL`)
DROP POLICY IF EXISTS "requests_pharmacy_update" ON public.requests;
CREATE POLICY "requests_pharmacy_update"
  ON public.requests
  FOR UPDATE
  TO authenticated
  USING (
    pharmacy_id = (SELECT auth.uid())
    OR private.is_platform_admin()
  )
  WITH CHECK (
    pharmacy_id = (SELECT auth.uid())
    OR private.is_platform_admin()
  );

-- 3. Restreindre les colonnes `public.pharmacies` exposées à `anon`
REVOKE SELECT ON public.pharmacies FROM anon;
GRANT SELECT (
  id, name, address, city, quarter, phone, whatsapp,
  lat, lng, status, hours, services, is_open, is_on_duty,
  rating, landmark, verification_status, insurance_conventions, created_at
) ON public.pharmacies TO anon;

-- 4. RPC : Demandes patients proches (zéro PII, zéro doublon déjà répondu, tri distance/urgence)
CREATE OR REPLACE FUNCTION public.pharmacy_get_nearby_requests(p_limit integer DEFAULT 50)
RETURNS TABLE (
  id uuid,
  medicines text[],
  radius integer,
  status text,
  insurance_name text,
  created_at timestamptz,
  expires_at timestamptz,
  distance_km numeric,
  safe_code text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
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
        6371.0 * 2.0 * asin(sqrt(
          power(sin(radians(r.user_lat - v_lat) / 2.0), 2) +
          cos(radians(v_lat)) * cos(radians(r.user_lat)) *
          power(sin(radians(r.user_lng - v_lng) / 2.0), 2)
        ))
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
  WHERE n.dist_km <= GREATEST(COALESCE(n.radius, 5), 1)
  ORDER BY n.created_at DESC, n.dist_km ASC
  LIMIT v_lim;
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_nearby_requests(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_nearby_requests(integer) TO authenticated, service_role;

-- 5. RPC : Vérification universelle sécurisée (code retrait PG-* ou matricule délégué DM-*)
CREATE OR REPLACE FUNCTION public.pharmacy_verify_code(p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clean text := upper(trim(COALESCE(p_code, '')));
  v_res record;
  v_resp record;
  v_del record;
  v_labs text[];
  v_pending_visits integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session authentifiée requise.');
  END IF;

  IF v_clean = '' OR length(v_clean) > 40 OR v_clean !~ '^[A-Z0-9\-_]+$' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Format de code invalide (lettres, chiffres et tirets uniquement).');
  END IF;

  -- Cas A : Vérification d'un délégué médical réel (DM-*)
  IF v_clean LIKE 'DM-%' THEN
    SELECT d.id, d.first_name, d.last_name, d.pro_card_number, d.delegate_code,
           d.city, d.is_verified, d.verification_status
    INTO v_del
    FROM public.delegates d
    WHERE upper(COALESCE(d.pro_card_number, '')) = v_clean
       OR upper(COALESCE(d.delegate_code, '')) = v_clean
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', false,
        'kind', 'delegate',
        'error', 'Aucun délégué médical enregistré avec le matricule « ' || v_clean || ' ».'
      );
    END IF;

    SELECT COALESCE(array_agg(dl.lab_name ORDER BY dl.lab_name), '{}'::text[])
    INTO v_labs
    FROM public.delegate_labs dl
    WHERE dl.delegate_id = v_del.id;

    SELECT count(*)::integer INTO v_pending_visits
    FROM public.visit_requests vr
    WHERE vr.delegate_id = v_del.id
      AND vr.pharmacy_id = v_uid
      AND vr.status = 'pending';

    RETURN jsonb_build_object(
      'ok', true,
      'kind', 'delegate',
      'delegate', jsonb_build_object(
        'id', v_del.id,
        'full_name', trim(COALESCE(v_del.first_name, '') || ' ' || COALESCE(v_del.last_name, '')),
        'pro_card_number', COALESCE(NULLIF(v_del.pro_card_number, ''), v_del.delegate_code, v_clean),
        'city', COALESCE(v_del.city, ''),
        'is_verified', (COALESCE(v_del.is_verified, false) OR COALESCE(v_del.verification_status, '') = 'verified'),
        'labs', v_labs,
        'pending_visits', v_pending_visits
      )
    );
  END IF;

  -- Cas B : Vérification d'un code de retrait patient (table reservations en priorité)
  SELECT r.id, r.request_id, r.reservation_code, r.medicines, r.medicines_status,
         r.status, r.created_at, r.expires_at, r.collected_at
  INTO v_res
  FROM public.reservations r
  WHERE r.pharmacy_id = v_uid
    AND upper(COALESCE(r.reservation_code, '')) = v_clean
  ORDER BY r.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'kind', 'reservation',
      'record', jsonb_build_object(
        'id', v_res.id,
        'request_id', v_res.request_id,
        'reservation_code', v_res.reservation_code,
        'medicines', COALESCE(v_res.medicines, '{}'::text[]),
        'medicines_status', COALESCE(v_res.medicines_status, '{}'::jsonb),
        'status', v_res.status,
        'is_expired', (v_res.expires_at IS NOT NULL AND v_res.expires_at < now() AND v_res.status = 'active'),
        'created_at', v_res.created_at,
        'expires_at', v_res.expires_at,
        'collected_at', v_res.collected_at
      )
    );
  END IF;

  -- Cas C : Repli sur table responses (réponse transmise avec code mais sans réservation séparée)
  SELECT rp.id, rp.request_id, rp.reservation_code, rp.medicines_status,
         rp.status, rp.created_at, rp.collected_at, req.medicines
  INTO v_resp
  FROM public.responses rp
  LEFT JOIN public.requests req ON req.id = rp.request_id
  WHERE rp.pharmacy_id = v_uid
    AND upper(COALESCE(rp.reservation_code, '')) = v_clean
  ORDER BY rp.created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'kind', 'response',
      'record', jsonb_build_object(
        'id', v_resp.id,
        'request_id', v_resp.request_id,
        'reservation_code', v_resp.reservation_code,
        'medicines', COALESCE(v_resp.medicines, '{}'::text[]),
        'medicines_status', COALESCE(v_resp.medicines_status, '{}'::jsonb),
        'status', CASE WHEN v_resp.collected_at IS NOT NULL THEN 'collected' ELSE COALESCE(v_resp.status, 'sent') END,
        'is_expired', false,
        'created_at', v_resp.created_at,
        'collected_at', v_resp.collected_at
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', false,
    'kind', 'not_found',
    'error', 'Code « ' || v_clean || ' » introuvable dans votre officine.'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_verify_code(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_verify_code(text) TO authenticated, service_role;

-- 6. RPC : Confirmation atomique de retrait / arrivée patient au comptoir
CREATE OR REPLACE FUNCTION public.pharmacy_confirm_arrival(
  p_record_id uuid DEFAULT NULL,
  p_reservation_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_code text := upper(trim(COALESCE(p_reservation_code, '')));
  v_now timestamptz := now();
  v_res_updated integer := 0;
  v_resp_updated integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session authentifiée requise.');
  END IF;

  IF p_record_id IS NULL AND v_code = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Identifiant ou code de retrait requis.');
  END IF;

  UPDATE public.reservations
  SET status = 'collected', collected_at = v_now
  WHERE pharmacy_id = v_uid
    AND (
      (p_record_id IS NOT NULL AND id = p_record_id)
      OR (v_code <> '' AND upper(COALESCE(reservation_code, '')) = v_code)
    );
  GET DIAGNOSTICS v_res_updated = ROW_COUNT;

  UPDATE public.responses
  SET collected_at = v_now
  WHERE pharmacy_id = v_uid
    AND (
      (p_record_id IS NOT NULL AND id = p_record_id)
      OR (v_code <> '' AND upper(COALESCE(reservation_code, '')) = v_code)
    );
  GET DIAGNOSTICS v_resp_updated = ROW_COUNT;

  IF v_res_updated = 0 AND v_resp_updated = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Aucune réservation ou réponse correspondante trouvée pour votre officine.');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'reservations_updated', v_res_updated,
    'responses_updated', v_resp_updated,
    'collected_at', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_confirm_arrival(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_confirm_arrival(uuid, text) TO authenticated, service_role;

-- 7. RPC : Statistiques réelles de l'officine (zéro chiffre inventé)
CREATE OR REPLACE FUNCTION public.pharmacy_get_stats()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_since timestamptz := now() - interval '30 days';
  v_total_responded integer := 0;
  v_total_positive integer := 0;
  v_total_arrived integer := 0;
  v_daily jsonb := '[]'::jsonb;
  v_top_meds jsonb := '[]'::jsonb;
  v_top_ruptures jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session authentifiée requise.');
  END IF;

  SELECT
    count(*)::integer,
    count(*) FILTER (
      WHERE EXISTS (
        SELECT 1 FROM jsonb_each_text(COALESCE(r.medicines_status, '{}'::jsonb)) kv
        WHERE kv.value LIKE 'en_stock%'
      )
    )::integer,
    count(*) FILTER (WHERE r.collected_at IS NOT NULL)::integer
  INTO v_total_responded, v_total_positive, v_total_arrived
  FROM public.responses r
  WHERE r.pharmacy_id = v_uid
    AND r.created_at >= v_since;

  -- Inclure aussi les réservations collectées si responses.collected_at n'était pas renseigné
  SELECT GREATEST(v_total_arrived, count(*)::integer)
  INTO v_total_arrived
  FROM public.reservations res
  WHERE res.pharmacy_id = v_uid
    AND res.status = 'collected'
    AND res.created_at >= v_since;

  -- Série journalière sur les 7 derniers jours (fuseau Douala UTC+1)
  SELECT COALESCE(jsonb_agg(row_to_json(d) ORDER BY d.day_date), '[]'::jsonb)
  INTO v_daily
  FROM (
    SELECT
      gs::date AS day_date,
      to_char(gs, 'DD/MM') AS label,
      (SELECT count(*)::integer FROM public.responses r
       WHERE r.pharmacy_id = v_uid
         AND (r.created_at AT TIME ZONE 'Africa/Douala')::date = gs::date) AS responded,
      (SELECT count(*)::integer FROM public.responses r
       WHERE r.pharmacy_id = v_uid
         AND (r.created_at AT TIME ZONE 'Africa/Douala')::date = gs::date
         AND EXISTS (
           SELECT 1 FROM jsonb_each_text(COALESCE(r.medicines_status, '{}'::jsonb)) kv
           WHERE kv.value LIKE 'en_stock%'
         )) AS positive,
      (SELECT count(*)::integer FROM public.reservations res
       WHERE res.pharmacy_id = v_uid
         AND res.status = 'collected'
         AND (res.created_at AT TIME ZONE 'Africa/Douala')::date = gs::date) AS arrived
    FROM generate_series(
      ((now() AT TIME ZONE 'Africa/Douala')::date - interval '6 days')::date,
      (now() AT TIME ZONE 'Africa/Douala')::date,
      interval '1 day'
    ) gs
  ) d;

  -- Top 10 médicaments demandés (30 jours)
  SELECT COALESCE(jsonb_agg(row_to_json(m)), '[]'::jsonb)
  INTO v_top_meds
  FROM (
    SELECT kv.key AS name, count(*)::integer AS count
    FROM public.responses r,
         LATERAL jsonb_each_text(COALESCE(r.medicines_status, '{}'::jsonb)) kv
    WHERE r.pharmacy_id = v_uid
      AND r.created_at >= v_since
    GROUP BY kv.key
    ORDER BY count(*) DESC, kv.key ASC
    LIMIT 10
  ) m;

  -- Top ruptures signalées (30 jours)
  SELECT COALESCE(jsonb_agg(row_to_json(u)), '[]'::jsonb)
  INTO v_top_ruptures
  FROM (
    SELECT kv.key AS name, count(*)::integer AS count
    FROM public.responses r,
         LATERAL jsonb_each_text(COALESCE(r.medicines_status, '{}'::jsonb)) kv
    WHERE r.pharmacy_id = v_uid
      AND r.created_at >= v_since
      AND kv.value = 'indisponible'
    GROUP BY kv.key
    ORDER BY count(*) DESC, kv.key ASC
    LIMIT 10
  ) u;

  RETURN jsonb_build_object(
    'ok', true,
    'period_days', 30,
    'total_responded', v_total_responded,
    'total_positive', v_total_positive,
    'total_arrived', v_total_arrived,
    'conversion_rate', CASE WHEN v_total_responded > 0 THEN ROUND((v_total_arrived::numeric / v_total_responded::numeric) * 100)::integer ELSE 0 END,
    'daily', v_daily,
    'top_medicines', v_top_meds,
    'top_ruptures', v_top_ruptures
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_stats() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_stats() TO authenticated, service_role;

-- 8. RPC : Synchronisation serveur des tours de garde planifiés
CREATE OR REPLACE FUNCTION public.sync_scheduled_guard_status()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  UPDATE public.pharmacies p
  SET status = 'De Garde', is_on_duty = true, is_open = true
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

REVOKE ALL ON FUNCTION public.sync_scheduled_guard_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_scheduled_guard_status() TO service_role;
