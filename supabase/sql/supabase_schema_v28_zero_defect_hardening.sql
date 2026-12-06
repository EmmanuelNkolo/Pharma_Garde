-- ============================================================================
-- Pharma-Garde v28.0 — Migration Zéro Défaut, pg_cron Gardes/Expirations,
--                      Confidentialité Colonnes & Intégrité Commandes B2B
-- ────────────────────────────────────────────────────────────────────────────
-- Applique les correctifs backend issus du contre-audit v27.0 :
--   1. `sync_scheduled_guard_status()` ON + OFF (retour automatique à end_at)
--      + `expire_overdue_reservations()` + planification `pg_cron` (5 min)
--   2. Confidentialité colonnes sensibles :
--      • `public.requests` : REVOKE SELECT (user_phone, user_lat, user_lng, session_id)
--        pour `authenticated` et `anon` (Realtime & PostgREST sans PII patient)
--      • `public.pharmacies` : REVOKE SELECT colonnes privées pour `anon`
--   3. Intégrité B2B Grossiste :
--      • RPC `create_b2b_order(...)` (prix lus dans `wholesaler_catalog` serveur,
--        calcul total serveur, code CSPRNG `CMD-XXXXXX`)
--      • Machine à états stricte grossiste + gel `items`/`total_amount` dans
--        `trg_protect_wholesaler_orders_fn()`
--   4. Durcissement `patient_create_request` (regex `session_id`, `type='client_pass_24h'`
--      explicite sans fallback), `medical_consultations.consent_accepted_at`,
--      tri par urgence/distance dans `pharmacy_get_nearby_requests`,
--      masquage téléphone dans `server_get_revenue_analytics()`
--   5. Performance DB : index FK manquant (`facility_bookings.patient_user_id`)
--      + suppression des 6 index strictement dupliqués de contraintes UNIQUE.
-- ============================================================================

-- ── 1. GARDES AUTOMATIQUES (ON + OFF) & EXPIRATION RÉSERVATIONS + PG_CRON ────
CREATE OR REPLACE FUNCTION public.sync_scheduled_guard_status()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_activated integer := 0;
  v_deactivated integer := 0;
BEGIN
  -- 1A. Activer les officines dont un créneau auto_switch est en cours
  UPDATE public.pharmacies p
  SET status = 'guard',
      is_on_duty = true,
      is_open = true
  WHERE EXISTS (
    SELECT 1
    FROM public.pharmacy_guard_schedules g
    WHERE g.pharmacy_id = p.id::text
      AND coalesce(g.auto_switch, true) = true
      AND now() BETWEEN g.start_at AND g.end_at
  )
  AND (coalesce(p.is_on_duty, false) = false OR coalesce(p.status, '') <> 'guard');
  GET DIAGNOSTICS v_activated = ROW_COUNT;

  -- 1B. Désactiver les officines mises de garde par planning dont le créneau est terminé
  --     (sans toucher une officine mise de garde manuellement sans planning récent)
  UPDATE public.pharmacies p
  SET status = 'open',
      is_on_duty = false
  WHERE coalesce(p.is_on_duty, false) = true
    AND EXISTS (
      SELECT 1
      FROM public.pharmacy_guard_schedules g_past
      WHERE g_past.pharmacy_id = p.id::text
        AND coalesce(g_past.auto_switch, true) = true
        AND g_past.end_at < now()
        AND g_past.end_at > now() - interval '24 hours'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.pharmacy_guard_schedules g_now
      WHERE g_now.pharmacy_id = p.id::text
        AND coalesce(g_now.auto_switch, true) = true
        AND now() BETWEEN g_now.start_at AND g_now.end_at
    );
  GET DIAGNOSTICS v_deactivated = ROW_COUNT;

  RETURN v_activated + v_deactivated;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_scheduled_guard_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_scheduled_guard_status() TO service_role;

CREATE OR REPLACE FUNCTION public.expire_overdue_reservations()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_expired integer := 0;
BEGIN
  UPDATE public.reservations
  SET status = 'expired'
  WHERE status = 'active'
    AND expires_at IS NOT NULL
    AND expires_at < now();
  GET DIAGNOSTICS v_expired = ROW_COUNT;
  RETURN v_expired;
END;
$$;

REVOKE ALL ON FUNCTION public.expire_overdue_reservations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_overdue_reservations() TO service_role;

-- Planification pg_cron idempotente (toutes les 5 minutes)
DO $$
DECLARE
  v_job_id bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'pharma_garde_sync_guards_5m' LIMIT 1;
    IF v_job_id IS NOT NULL THEN
      PERFORM cron.unschedule(v_job_id);
    END IF;
    PERFORM cron.schedule(
      'pharma_garde_sync_guards_5m',
      '*/5 * * * *',
      'SELECT public.sync_scheduled_guard_status();'
    );

    SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'pharma_garde_expire_reservations_5m' LIMIT 1;
    IF v_job_id IS NOT NULL THEN
      PERFORM cron.unschedule(v_job_id);
    END IF;
    PERFORM cron.schedule(
      'pharma_garde_expire_reservations_5m',
      '*/5 * * * *',
      'SELECT public.expire_overdue_reservations();'
    );
  END IF;
END;
$$;

-- Exécution immédiate pour nettoyer les réservations expirées déjà en base
SELECT public.expire_overdue_reservations();

-- ── 2. CONFIDENTIALITÉ COLONNES SENSIBLES (`requests` & `pharmacies`) ────────
-- 2A. `public.requests` : empêcher la lecture directe de user_phone, user_lat, user_lng, session_id
--     par les comptes `authenticated` (PostgREST & Realtime) tout en préservant les colonnes non-PII
--     et les RPC SECURITY DEFINER (`pharmacy_get_nearby_requests`, `patient_get_requests_and_responses`).
REVOKE SELECT ON public.requests FROM anon, authenticated;
GRANT SELECT (id, medicines, radius, status, insurance_name, pharmacy_id, created_at, expires_at)
  ON public.requests TO authenticated;

-- 2B. `public.pharmacies` : masquer email, license_number, manager_name et champs abonnement aux visiteurs `anon`
REVOKE SELECT ON public.pharmacies FROM anon;
GRANT SELECT (
  id, name, address, city, quarter, phone, whatsapp,
  lat, lng, status, hours, services, is_open, is_on_duty,
  rating, landmark, verification_status, created_at
) ON public.pharmacies TO anon;

-- ── 3. INTÉGRITÉ COMMANDES B2B GROSSISTE (RPC `create_b2b_order` + MACHINE À ÉTATS) ──
CREATE OR REPLACE FUNCTION public.create_b2b_order(
  p_wholesaler_id uuid,
  p_items jsonb,
  p_urgency text DEFAULT 'urgent',
  p_delivery_address text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_pharm record;
  v_ws_exists boolean := false;
  v_item jsonb;
  v_cat record;
  v_qty integer;
  v_unit_price numeric;
  v_subtotal numeric;
  v_total numeric := 0;
  v_clean_items jsonb := '[]'::jsonb;
  v_item_count integer := 0;
  v_urgency text := lower(trim(coalesce(p_urgency, 'urgent')));
  v_code text;
  v_row public.wholesaler_orders%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Session officine authentifiée requise.';
  END IF;

  SELECT id, name, phone, city, address, quarter
  INTO v_pharm
  FROM public.pharmacies
  WHERE id = v_uid
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Seule une pharmacie enregistrée peut créer une commande B2B.';
  END IF;

  IF p_wholesaler_id IS NULL THEN
    RAISE EXCEPTION 'Grossiste-répartiteur destinataire invalide.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.wholesalers w
    WHERE w.id = p_wholesaler_id
      AND coalesce(w.verification_status, 'pending') <> 'rejected'
  ) INTO v_ws_exists;

  IF NOT v_ws_exists THEN
    RAISE EXCEPTION 'Grossiste-répartiteur introuvable ou inactif.';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Aucun produit sélectionné dans la commande.';
  END IF;

  IF jsonb_array_length(p_items) > 100 THEN
    RAISE EXCEPTION 'Maximum 100 lignes par commande B2B.';
  END IF;

  IF v_urgency NOT IN ('normal', 'urgent', 'critical') THEN
    v_urgency := 'urgent';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_item_count := v_item_count + 1;
    v_qty := least(greatest(coalesce(nullif(v_item->>'qty', '')::integer, 1), 1), 10000);
    v_cat := NULL;

    -- 1) Recherche par ID catalogue exact si UUID fourni
    IF (v_item->>'catalog_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT id, product_name, product_code, wholesale_price, pharmacy_price
      INTO v_cat
      FROM public.wholesaler_catalog
      WHERE id = (v_item->>'catalog_id')::uuid
        AND wholesaler_id = p_wholesaler_id
      LIMIT 1;
    END IF;

    -- 2) Sinon recherche par code CIP/produit dans le catalogue de CE grossiste
    IF v_cat IS NULL AND nullif(trim(coalesce(v_item->>'cip_code', '')), '') IS NOT NULL THEN
      SELECT id, product_name, product_code, wholesale_price, pharmacy_price
      INTO v_cat
      FROM public.wholesaler_catalog
      WHERE wholesaler_id = p_wholesaler_id
        AND upper(coalesce(product_code, '')) = upper(trim(v_item->>'cip_code'))
      LIMIT 1;
    END IF;

    -- 3) Sinon recherche par nom exact dans le catalogue de CE grossiste
    IF v_cat IS NULL AND nullif(trim(coalesce(v_item->>'product_name', '')), '') IS NOT NULL THEN
      SELECT id, product_name, product_code, wholesale_price, pharmacy_price
      INTO v_cat
      FROM public.wholesaler_catalog
      WHERE wholesaler_id = p_wholesaler_id
        AND lower(trim(coalesce(product_name, ''))) = lower(trim(v_item->>'product_name'))
      LIMIT 1;
    END IF;

    IF v_cat IS NOT NULL THEN
      -- Prix strictement lu depuis le catalogue serveur (zéro confiance au prix client)
      v_unit_price := greatest(0, coalesce(v_cat.wholesale_price, v_cat.pharmacy_price, 0));
      v_subtotal := v_qty * v_unit_price;
      v_total := v_total + v_subtotal;
      v_clean_items := v_clean_items || jsonb_build_array(jsonb_build_object(
        'catalog_id', v_cat.id,
        'product_name', left(coalesce(v_cat.product_name, 'Produit'), 140),
        'cip_code', left(coalesce(v_cat.product_code, ''), 40),
        'qty', v_qty,
        'unit_price', v_unit_price,
        'subtotal', v_subtotal,
        'priced_from_catalog', true
      ));
    ELSE
      -- Référence hors catalogue : enregistrée sur devis (unit_price = 0, jamais un prix client arbitraire)
      v_clean_items := v_clean_items || jsonb_build_array(jsonb_build_object(
        'product_name', left(coalesce(nullif(trim(v_item->>'product_name'), ''), 'Produit'), 140),
        'cip_code', left(trim(coalesce(v_item->>'cip_code', '')), 40),
        'qty', v_qty,
        'unit_price', 0,
        'subtotal', 0,
        'priced_from_catalog', false
      ));
    END IF;
  END LOOP;

  v_code := 'CMD-' || upper(substr(encode(extensions.gen_random_bytes(4), 'hex'), 1, 6));

  INSERT INTO public.wholesaler_orders (
    order_code, wholesaler_id, pharmacy_id, pharmacy_name, pharmacy_phone, pharmacy_city,
    urgency, status, items, total_amount, delivery_address, notes, created_at, updated_at
  ) VALUES (
    v_code,
    p_wholesaler_id,
    v_pharm.id,
    left(coalesce(nullif(trim(v_pharm.name), ''), 'Pharmacie Officine'), 140),
    left(regexp_replace(coalesce(v_pharm.phone, ''), '\D', '', 'g'), 20),
    left(coalesce(nullif(trim(v_pharm.city), ''), 'Cameroun'), 80),
    v_urgency,
    'pending',
    v_clean_items,
    v_total,
    left(coalesce(nullif(trim(p_delivery_address), ''), nullif(trim(v_pharm.address), ''), v_pharm.city, 'Officine'), 240),
    left(nullif(trim(coalesce(p_notes, '')), ''), 1000),
    now(),
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.create_b2b_order(uuid, jsonb, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_b2b_order(uuid, jsonb, text, text, text) TO authenticated, service_role;

-- Machine à états stricte + gel items/total_amount pour pharmacie ET grossiste
CREATE OR REPLACE FUNCTION public.trg_protect_wholesaler_orders_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_valid_transition boolean := false;
BEGIN
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  -- Gel absolu des clés & montants commerciaux après création pour les deux parties
  NEW.order_code := OLD.order_code;
  NEW.wholesaler_id := OLD.wholesaler_id;
  NEW.pharmacy_id := OLD.pharmacy_id;
  NEW.items := OLD.items;
  NEW.total_amount := OLD.total_amount;

  -- Cas 1 : Pharmacie acheteuse -> seule transition autorisée : pending -> cancelled
  IF v_uid IS NOT NULL AND v_uid = OLD.pharmacy_id AND v_uid <> OLD.wholesaler_id THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT (OLD.status = 'pending' AND NEW.status = 'cancelled') THEN
        RAISE EXCEPTION 'Transition de statut non autorisée pour une officine (% -> %).', OLD.status, NEW.status;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Cas 2 : Grossiste vendeur -> machine à états monotone (aucun retour arrière ni saut invalide)
  IF v_uid IS NOT NULL AND v_uid = OLD.wholesaler_id THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_valid_transition := (
        (OLD.status = 'pending'   AND NEW.status IN ('confirmed', 'rejected', 'cancelled')) OR
        (OLD.status = 'confirmed' AND NEW.status IN ('preparing', 'shipped', 'cancelled')) OR
        (OLD.status = 'preparing' AND NEW.status IN ('shipped', 'cancelled')) OR
        (OLD.status = 'shipped'   AND NEW.status IN ('delivered'))
      );
      IF NOT v_valid_transition THEN
        RAISE EXCEPTION 'Transition de statut commande B2B invalide (% -> %).', OLD.status, NEW.status;
      END IF;
      IF NEW.status = 'confirmed' AND NEW.confirmed_at IS NULL THEN NEW.confirmed_at := now(); END IF;
      IF NEW.status = 'shipped'   AND NEW.shipped_at   IS NULL THEN NEW.shipped_at   := now(); END IF;
      IF NEW.status = 'delivered' AND NEW.delivered_at IS NULL THEN NEW.delivered_at := now(); END IF;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

-- ── 4. DURCISSEMENT PASS 24H, CONSENTEMENT TÉLÉCONSULT, TRI URGENCE & KPI MASQUÉ ──
-- 4A. Colonne consent_accepted_at sur medical_consultations
ALTER TABLE public.medical_consultations
  ADD COLUMN IF NOT EXISTS consent_accepted_at timestamptz;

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
  v_consent_at timestamptz := NULL;
  v_row public.medical_consultations%ROWTYPE;
BEGIN
  IF v_sid !~ '^[A-Za-z0-9_\-]{20,80}$' THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (20 à 80 caractères alphanumériques requis).';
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

  IF lower(coalesce(p_payload->>'consent_accepted', 'true')) = 'true' THEN
    v_consent_at := now();
  END IF;

  INSERT INTO public.medical_consultations (
    id, patient_session_id, patient_user_id, patient_alias, patient_phone,
    patient_age, patient_sex, specialty_requested, symptoms, allergies,
    doctor_id, doctor_name, status, total_fee, platform_fee,
    doctor_payout_amount, payment_ref, payment_method,
    doctor_payout_status, doctor_payout_ref, session_expires_at, consent_accepted_at, created_at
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
    v_consent_at,
    now()
  )
  RETURNING * INTO v_row;

  RETURN to_jsonb(v_row);
END;
$$;

-- 4B. patient_create_request : regex strict session_id + metadata->>'type' = 'client_pass_24h' explicite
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
  IF v_sid !~ '^[A-Za-z0-9_\-]{20,80}$' THEN
    RAISE EXCEPTION 'Jeton de session patient invalide (format alphanumérique 20–80 caractères requis).';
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

-- 4C. pharmacy_get_nearby_requests : tri prioritaire par urgence (expiration proche) puis distance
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
    AND coalesce(ph.verification_status, 'pending') <> 'rejected'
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
  ORDER BY n.eff_expires_at ASC, n.dist_km ASC
  LIMIT v_lim;
END;
$$;

-- 4D. server_get_revenue_analytics : masquage PII téléphone dans recent_transactions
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

  -- 25 dernières transactions avec numéros masqués (ex: 699 *** 09)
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
      CASE
        WHEN length(regexp_replace(coalesce(metadata->>'phone', metadata->'customer'->>'phone', ''), '\D', '', 'g')) >= 6
          THEN left(regexp_replace(coalesce(metadata->>'phone', metadata->'customer'->>'phone', ''), '\D', '', 'g'), 3)
            || ' *** '
            || right(regexp_replace(coalesce(metadata->>'phone', metadata->'customer'->>'phone', ''), '\D', '', 'g'), 2)
        ELSE '—'
      END AS phone,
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

-- ── 5. PERFORMANCE DB : INDEX FK MANQUANT + PURGE INDEX STRICTEMENT DUPLIQUÉS ──
CREATE INDEX IF NOT EXISTS idx_facility_bookings_patient_user_id
  ON public.facility_bookings (patient_user_id);

DROP INDEX IF EXISTS public.idx_pharmacies_phone;
DROP INDEX IF EXISTS public.idx_worders_code;
DROP INDEX IF EXISTS public.idx_subs_ref;
DROP INDEX IF EXISTS public.uq_pharmacy_stock_owner_key;
DROP INDEX IF EXISTS public.idx_patient_profiles_user_id;
DROP INDEX IF EXISTS public.idx_patient_profiles_code;
