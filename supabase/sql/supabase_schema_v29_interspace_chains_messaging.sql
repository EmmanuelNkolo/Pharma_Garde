-- ============================================================================
-- Pharma-Garde v29.0 — Messagerie Unifiée Multi-Acteurs & Chaînes Inter-Espaces
-- ────────────────────────────────────────────────────────────────────────────
-- Relie de bout en bout les 6 espaces + Super-Admin avec traçabilité serveur :
--   1. Messagerie Unifiée Multi-Acteurs (9 paires d'acteurs) :
--      • `pg_conversations`, `pg_conversation_participants`, `pg_messages`
--      • RLS stricte (`TO authenticated`) + `private.is_pg_conversation_member`
--      • RPCs sécurisées (`pg_open_conversation`, `pg_list_my_conversations`,
--        `pg_get_conversation_messages`, `pg_send_conversation_message`)
--        compatibles pros authentifiés JWT ET patients anonymes (`session_id` >= 20 car.)
--   2. Chaîne Ordonnance Sécurisée & Dispensation Unique (`Médecin → Patient → Pharmacie`) :
--      • Colonnes de dispensation sur `medical_prescriptions` + index FK
--      • Extension `pharmacy_verify_code` aux ordonnances `ORD-*` / `RX-*`
--      • RPC atomique `pharmacy_dispense_prescription` (anti-double dispensation + DMP auto)
--   3. Chaîne Prescription d'Examens (`Médecin → Patient → Labo/Hôpital → DMP + Médecin`) :
--      • Table `medical_exam_orders` + liaison `facility_bookings` & `lab_analysis_orders`
--      • RPCs `doctor_create_exam_order`, `patient_get_exam_orders`, `doctor_get_exam_orders`
--      • Mise à jour `patient_book_facility_service` & `facility_publish_lab_result`
--        (détection valeur critique + retour automatique au médecin prescripteur)
--   4. Contre-Signature Officine du Bon de Livraison B2B (`Pharmacie ↔ Grossiste`) :
--      • Colonnes confirmation officine sur `wholesaler_bl_signatures`
--      • RPC `pharmacy_confirm_b2b_delivery` (contre-signature + statut `delivered`)
--   5. Support In-App & Tickets (`support_tickets`) :
--      • Table `support_tickets` + RPCs `submit_support_ticket` (rate-limit 5/h)
--        et `get_my_support_tickets`
--   6. Publication Realtime complète sur toutes les nouvelles tables.
--   • 100 % IDEMPOTENT & RÉTROCOMPATIBLE avec les données existantes.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- 1. MESSAGERIE UNIFIÉE MULTI-ACTEURS (9 PAIRES D'ACTEURS)
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.pg_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_key text NOT NULL UNIQUE,
  context_type text NOT NULL CHECK (context_type IN (
    'direct_pro', 'reservation', 'order_b2b', 'prescription', 'lab_result', 'peer_exchange', 'support'
  )),
  context_ref text,
  title text NOT NULL DEFAULT 'Conversation Pharma-Garde',
  last_message_preview text,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.pg_conversation_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.pg_conversations(id) ON DELETE CASCADE,
  actor_role text NOT NULL CHECK (actor_role IN (
    'patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin'
  )),
  actor_id text NOT NULL,
  user_id uuid,
  display_name text NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  last_read_at timestamptz,
  UNIQUE (conversation_id, actor_role, actor_id)
);

CREATE TABLE IF NOT EXISTS public.pg_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.pg_conversations(id) ON DELETE CASCADE,
  sender_role text NOT NULL CHECK (sender_role IN (
    'patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin', 'system'
  )),
  sender_actor_id text NOT NULL,
  sender_user_id uuid,
  sender_name text NOT NULL,
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 3000),
  message_type text NOT NULL DEFAULT 'text' CHECK (message_type IN (
    'text', 'substitution_offer', 'system_event', 'bl_signature', 'lab_alert'
  )),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pg_conv_last_msg ON public.pg_conversations (last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_conv_ctx ON public.pg_conversations (context_type, context_ref);
CREATE INDEX IF NOT EXISTS idx_pg_part_conv ON public.pg_conversation_participants (conversation_id);
CREATE INDEX IF NOT EXISTS idx_pg_part_user ON public.pg_conversation_participants (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pg_part_actor ON public.pg_conversation_participants (actor_role, actor_id);
CREATE INDEX IF NOT EXISTS idx_pg_msg_conv_created ON public.pg_messages (conversation_id, created_at DESC);

ALTER TABLE public.pg_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pg_conversation_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pg_messages ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.pg_conversations, public.pg_conversation_participants, public.pg_messages TO authenticated;

CREATE OR REPLACE FUNCTION private.is_pg_conversation_member(p_conv_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT private.is_platform_admin()
    OR EXISTS (
      SELECT 1
      FROM public.pg_conversation_participants cp
      WHERE cp.conversation_id = p_conv_id
        AND cp.user_id = (select auth.uid())
    );
$$;

REVOKE ALL ON FUNCTION private.is_pg_conversation_member(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_pg_conversation_member(uuid) TO authenticated, service_role;

DROP POLICY IF EXISTS "pg_conv_member_select" ON public.pg_conversations;
CREATE POLICY "pg_conv_member_select" ON public.pg_conversations
  FOR SELECT TO authenticated
  USING (private.is_pg_conversation_member(id));

DROP POLICY IF EXISTS "pg_part_member_select" ON public.pg_conversation_participants;
CREATE POLICY "pg_part_member_select" ON public.pg_conversation_participants
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()) OR private.is_pg_conversation_member(conversation_id));

DROP POLICY IF EXISTS "pg_msg_member_select" ON public.pg_messages;
CREATE POLICY "pg_msg_member_select" ON public.pg_messages
  FOR SELECT TO authenticated
  USING (private.is_pg_conversation_member(conversation_id));

-- Helper privé : résoudre l'auth.users.id d'un acteur professionnel
CREATE OR REPLACE FUNCTION private.resolve_actor_user_id(p_role text, p_actor_id text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := NULL;
  v_aid text := trim(coalesce(p_actor_id, ''));
BEGIN
  IF v_aid = '' THEN RETURN NULL; END IF;

  IF p_role = 'pharmacy' AND v_aid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id INTO v_uid FROM public.pharmacies WHERE id = v_aid::uuid LIMIT 1;
  ELSIF p_role = 'delegate' AND v_aid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id INTO v_uid FROM public.delegates WHERE id = v_aid::uuid LIMIT 1;
  ELSIF p_role = 'wholesaler' AND v_aid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id INTO v_uid FROM public.wholesalers WHERE id = v_aid::uuid LIMIT 1;
  ELSIF p_role = 'doctor' THEN
    SELECT coalesce(user_id, CASE WHEN id ~* '^[0-9a-f-]{36}$' THEN id::uuid ELSE NULL END)
    INTO v_uid
    FROM public.doctors
    WHERE id = v_aid OR user_id::text = v_aid
    LIMIT 1;
  ELSIF p_role = 'facility' THEN
    SELECT coalesce(user_id, CASE WHEN id ~* '^[0-9a-f-]{36}$' THEN id::uuid ELSE NULL END)
    INTO v_uid
    FROM public.health_facilities
    WHERE id = v_aid OR user_id::text = v_aid
    LIMIT 1;
  ELSIF p_role = 'patient' THEN
    IF v_aid ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT user_id INTO v_uid FROM public.patient_profiles WHERE user_id = v_aid::uuid LIMIT 1;
    END IF;
  END IF;

  RETURN v_uid;
END;
$$;

REVOKE ALL ON FUNCTION private.resolve_actor_user_id(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.resolve_actor_user_id(text, text) TO authenticated, service_role;

-- Helper privé : vérifier l'identité réelle de l'appelant pour le rôle demandé
CREATE OR REPLACE FUNCTION private.resolve_caller_actor(
  p_role text,
  p_session_id text DEFAULT NULL
)
RETURNS TABLE(actor_id text, user_id uuid, display_name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_rec record;
BEGIN
  IF p_role = 'patient' THEN
    IF v_uid IS NOT NULL THEN
      SELECT pp.full_name INTO v_rec FROM public.patient_profiles pp WHERE pp.user_id = v_uid LIMIT 1;
      RETURN QUERY SELECT coalesce(v_sid, v_uid::text), v_uid, coalesce(nullif(trim(v_rec.full_name), ''), 'Patient');
      RETURN;
    ELSIF v_sid IS NOT NULL AND v_sid ~ '^[A-Za-z0-9_\-]{20,80}$' THEN
      RETURN QUERY SELECT v_sid, NULL::uuid, 'Patient'::text;
      RETURN;
    END IF;
    RETURN;
  END IF;

  IF v_uid IS NULL THEN
    RETURN;
  END IF;

  IF p_role = 'pharmacy' THEN
    SELECT p.id::text AS aid, p.name AS dname INTO v_rec FROM public.pharmacies p WHERE p.id = v_uid LIMIT 1;
    IF FOUND THEN RETURN QUERY SELECT v_rec.aid, v_uid, coalesce(nullif(trim(v_rec.dname), ''), 'Pharmacie'); END IF;
  ELSIF p_role = 'doctor' THEN
    SELECT d.id AS aid, trim(coalesce(d.title, 'Dr') || ' ' || coalesce(d.full_name, '')) AS dname
    INTO v_rec FROM public.doctors d WHERE d.user_id = v_uid OR d.id = v_uid::text LIMIT 1;
    IF FOUND THEN RETURN QUERY SELECT v_rec.aid, v_uid, coalesce(nullif(trim(v_rec.dname), ''), 'Médecin'); END IF;
  ELSIF p_role = 'facility' THEN
    SELECT f.id AS aid, f.name AS dname
    INTO v_rec FROM public.health_facilities f WHERE f.user_id = v_uid OR f.id = v_uid::text LIMIT 1;
    IF FOUND THEN RETURN QUERY SELECT v_rec.aid, v_uid, coalesce(nullif(trim(v_rec.dname), ''), 'Établissement'); END IF;
  ELSIF p_role = 'delegate' THEN
    SELECT d.id::text AS aid, trim(coalesce(d.first_name, '') || ' ' || coalesce(d.last_name, '')) AS dname
    INTO v_rec FROM public.delegates d WHERE d.id = v_uid LIMIT 1;
    IF FOUND THEN RETURN QUERY SELECT v_rec.aid, v_uid, coalesce(nullif(trim(v_rec.dname), ''), 'Délégué Médical'); END IF;
  ELSIF p_role = 'wholesaler' THEN
    SELECT w.id::text AS aid, w.company_name AS dname
    INTO v_rec FROM public.wholesalers w WHERE w.id = v_uid LIMIT 1;
    IF FOUND THEN RETURN QUERY SELECT v_rec.aid, v_uid, coalesce(nullif(trim(v_rec.dname), ''), 'Grossiste'); END IF;
  ELSIF p_role = 'admin' AND private.is_platform_admin() THEN
    RETURN QUERY SELECT v_uid::text, v_uid, 'Support Pharma-Garde'::text;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.resolve_caller_actor(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.resolve_caller_actor(text, text) TO anon, authenticated, service_role;

-- RPC 1A : Ouvrir ou retrouver une conversation unifiée (idempotent par conversation_key)
CREATE OR REPLACE FUNCTION public.pg_open_conversation(
  p_context_type text,
  p_context_ref text,
  p_title text,
  p_my_role text,
  p_peer_role text,
  p_peer_actor_id text,
  p_peer_name text DEFAULT NULL,
  p_session_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_ctx_type text := lower(trim(coalesce(p_context_type, 'direct_pro')));
  v_ctx_ref text := nullif(left(trim(coalesce(p_context_ref, '')), 120), '');
  v_my_role text := lower(trim(coalesce(p_my_role, '')));
  v_peer_role text := lower(trim(coalesce(p_peer_role, '')));
  v_peer_id text := trim(coalesce(p_peer_actor_id, ''));
  v_caller record;
  v_peer_uid uuid;
  v_peer_label text;
  v_conv_key text;
  v_conv_id uuid;
  v_part_a text;
  v_part_b text;
  v_title text;
  v_conv public.pg_conversations%ROWTYPE;
BEGIN
  IF v_ctx_type NOT IN ('direct_pro', 'reservation', 'order_b2b', 'prescription', 'lab_result', 'peer_exchange', 'support') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Type de contexte de conversation invalide.');
  END IF;

  IF v_my_role NOT IN ('patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin')
     OR v_peer_role NOT IN ('patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Rôle participant invalide.');
  END IF;

  IF v_peer_id = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Identifiant du destinataire requis.');
  END IF;

  SELECT * INTO v_caller FROM private.resolve_caller_actor(v_my_role, p_session_id) LIMIT 1;
  IF NOT FOUND OR v_caller.actor_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session authentifiée ou jeton patient valide requis pour ouvrir une conversation.');
  END IF;

  -- Si un patient anonyme ouvre un fil lié à une réservation, vérifier qu'elle appartient bien à sa session
  IF v_my_role = 'patient' AND v_ctx_type = 'reservation' AND v_ctx_ref IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.reservations r
      JOIN public.requests rq ON rq.id = r.request_id
      WHERE (r.reservation_code = v_ctx_ref OR r.id::text = v_ctx_ref)
        AND rq.session_id = v_caller.actor_id
    ) AND NOT EXISTS (
      SELECT 1 FROM public.responses rp
      JOIN public.requests rq ON rq.id = rp.request_id
      WHERE (rp.reservation_code = v_ctx_ref OR rp.id::text = v_ctx_ref)
        AND rq.session_id = v_caller.actor_id
    ) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Réservation introuvable pour cette session patient.');
    END IF;
  END IF;

  -- Clé déterministe (même conversation quel que soit l'acteur qui l'ouvre en premier)
  v_part_a := v_my_role || ':' || v_caller.actor_id;
  v_part_b := v_peer_role || ':' || v_peer_id;
  IF v_part_a > v_part_b THEN
    v_conv_key := v_ctx_type || '|' || coalesce(v_ctx_ref, '-') || '|' || v_part_b || '|' || v_part_a;
  ELSE
    v_conv_key := v_ctx_type || '|' || coalesce(v_ctx_ref, '-') || '|' || v_part_a || '|' || v_part_b;
  END IF;

  v_peer_uid := private.resolve_actor_user_id(v_peer_role, v_peer_id);
  v_peer_label := left(coalesce(nullif(trim(p_peer_name), ''), initcap(v_peer_role)), 140);
  v_title := left(coalesce(nullif(trim(p_title), ''), v_peer_label), 180);

  INSERT INTO public.pg_conversations (conversation_key, context_type, context_ref, title, last_message_at)
  VALUES (v_conv_key, v_ctx_type, v_ctx_ref, v_title, now())
  ON CONFLICT (conversation_key) DO UPDATE
    SET title = COALESCE(NULLIF(EXCLUDED.title, ''), public.pg_conversations.title)
  RETURNING * INTO v_conv;

  v_conv_id := v_conv.id;

  INSERT INTO public.pg_conversation_participants (conversation_id, actor_role, actor_id, user_id, display_name, last_read_at)
  VALUES (v_conv_id, v_my_role, v_caller.actor_id, v_caller.user_id, v_caller.display_name, now())
  ON CONFLICT (conversation_id, actor_role, actor_id) DO UPDATE
    SET user_id = coalesce(public.pg_conversation_participants.user_id, EXCLUDED.user_id),
        display_name = EXCLUDED.display_name,
        last_read_at = now();

  INSERT INTO public.pg_conversation_participants (conversation_id, actor_role, actor_id, user_id, display_name)
  VALUES (v_conv_id, v_peer_role, v_peer_id, v_peer_uid, v_peer_label)
  ON CONFLICT (conversation_id, actor_role, actor_id) DO UPDATE
    SET user_id = coalesce(public.pg_conversation_participants.user_id, EXCLUDED.user_id);

  RETURN jsonb_build_object(
    'ok', true,
    'conversation', to_jsonb(v_conv),
    'my_role', v_my_role,
    'my_actor_id', v_caller.actor_id,
    'my_name', v_caller.display_name,
    'peer_role', v_peer_role,
    'peer_actor_id', v_peer_id,
    'peer_name', v_peer_label
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pg_open_conversation(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pg_open_conversation(text, text, text, text, text, text, text, text) TO anon, authenticated, service_role;

-- RPC 1B : Lister la boîte de réception unifiée de l'utilisateur courant (avec compteur non-lus)
CREATE OR REPLACE FUNCTION public.pg_list_my_conversations(p_session_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_res jsonb;
BEGIN
  IF v_uid IS NULL AND (v_sid IS NULL OR v_sid !~ '^[A-Za-z0-9_\-]{20,80}$') THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(t) ORDER BY t.last_message_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      c.id,
      c.context_type,
      c.context_ref,
      c.title,
      c.last_message_preview,
      c.last_message_at,
      me.actor_role AS my_role,
      me.actor_id AS my_actor_id,
      peer.actor_role AS peer_role,
      peer.actor_id AS peer_actor_id,
      coalesce(peer.display_name, c.title) AS peer_name,
      (
        SELECT count(*)::integer
        FROM public.pg_messages m
        WHERE m.conversation_id = c.id
          AND NOT (m.sender_role = me.actor_role AND m.sender_actor_id = me.actor_id)
          AND (me.last_read_at IS NULL OR m.created_at > me.last_read_at)
      ) AS unread_count
    FROM public.pg_conversation_participants me
    JOIN public.pg_conversations c ON c.id = me.conversation_id
    LEFT JOIN LATERAL (
      SELECT p2.actor_role, p2.actor_id, p2.display_name
      FROM public.pg_conversation_participants p2
      WHERE p2.conversation_id = c.id
        AND NOT (p2.actor_role = me.actor_role AND p2.actor_id = me.actor_id)
      LIMIT 1
    ) peer ON true
    WHERE (v_uid IS NOT NULL AND me.user_id = v_uid)
       OR (v_sid IS NOT NULL AND me.actor_role = 'patient' AND me.actor_id = v_sid)
    ORDER BY c.last_message_at DESC
    LIMIT 100
  ) t;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.pg_list_my_conversations(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pg_list_my_conversations(text) TO anon, authenticated, service_role;

-- RPC 1C : Lire les messages d'une conversation + marquer lus atomiquement
CREATE OR REPLACE FUNCTION public.pg_get_conversation_messages(
  p_conversation_id uuid,
  p_session_id text DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_me public.pg_conversation_participants%ROWTYPE;
  v_msgs jsonb;
  v_lim integer := least(greatest(coalesce(p_limit, 100), 1), 300);
BEGIN
  IF p_conversation_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Identifiant de conversation requis.');
  END IF;

  SELECT * INTO v_me
  FROM public.pg_conversation_participants cp
  WHERE cp.conversation_id = p_conversation_id
    AND (
      (v_uid IS NOT NULL AND cp.user_id = v_uid)
      OR (v_sid IS NOT NULL AND cp.actor_role = 'patient' AND cp.actor_id = v_sid)
    )
  LIMIT 1;

  IF NOT FOUND AND NOT private.is_platform_admin() THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Accès non autorisé à cette conversation.');
  END IF;

  IF FOUND THEN
    UPDATE public.pg_conversation_participants
    SET last_read_at = now()
    WHERE id = v_me.id;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(m) ORDER BY m.created_at ASC), '[]'::jsonb)
  INTO v_msgs
  FROM (
    SELECT id, conversation_id, sender_role, sender_actor_id, sender_name, body, message_type, metadata, created_at
    FROM public.pg_messages
    WHERE conversation_id = p_conversation_id
    ORDER BY created_at DESC
    LIMIT v_lim
  ) m;

  RETURN jsonb_build_object('ok', true, 'messages', v_msgs);
END;
$$;

REVOKE ALL ON FUNCTION public.pg_get_conversation_messages(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pg_get_conversation_messages(uuid, text, integer) TO anon, authenticated, service_role;

-- RPC 1D : Envoyer un message sécurisé dans une conversation existante
CREATE OR REPLACE FUNCTION public.pg_send_conversation_message(
  p_conversation_id uuid,
  p_body text,
  p_message_type text DEFAULT 'text',
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_session_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_body text := left(trim(coalesce(p_body, '')), 3000);
  v_mtype text := lower(trim(coalesce(p_message_type, 'text')));
  v_me public.pg_conversation_participants%ROWTYPE;
  v_msg public.pg_messages%ROWTYPE;
BEGIN
  IF p_conversation_id IS NULL OR v_body = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Message vide ou conversation invalide.');
  END IF;

  IF v_mtype NOT IN ('text', 'substitution_offer', 'system_event', 'bl_signature', 'lab_alert') THEN
    v_mtype := 'text';
  END IF;

  SELECT * INTO v_me
  FROM public.pg_conversation_participants cp
  WHERE cp.conversation_id = p_conversation_id
    AND (
      (v_uid IS NOT NULL AND cp.user_id = v_uid)
      OR (v_sid IS NOT NULL AND cp.actor_role = 'patient' AND cp.actor_id = v_sid)
    )
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Vous n''êtes pas participant à cette conversation.');
  END IF;

  INSERT INTO public.pg_messages (
    conversation_id, sender_role, sender_actor_id, sender_user_id, sender_name,
    body, message_type, metadata, created_at
  ) VALUES (
    p_conversation_id, v_me.actor_role, v_me.actor_id, v_uid, v_me.display_name,
    v_body, v_mtype, coalesce(p_metadata, '{}'::jsonb), now()
  )
  RETURNING * INTO v_msg;

  UPDATE public.pg_conversations
  SET last_message_preview = left(v_body, 140),
      last_message_at = v_msg.created_at
  WHERE id = p_conversation_id;

  UPDATE public.pg_conversation_participants
  SET last_read_at = v_msg.created_at
  WHERE id = v_me.id;

  RETURN jsonb_build_object('ok', true, 'message', to_jsonb(v_msg));
END;
$$;

REVOKE ALL ON FUNCTION public.pg_send_conversation_message(uuid, text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pg_send_conversation_message(uuid, text, text, jsonb, text) TO anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- 2. CHAÎNE ORDONNANCE SÉCURISÉE & DISPENSATION UNIQUE (Médecin → Pharmacie)
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE public.medical_prescriptions
  ADD COLUMN IF NOT EXISTS dispensation_status text NOT NULL DEFAULT 'issued',
  ADD COLUMN IF NOT EXISTS dispensed_by_pharmacy_id uuid REFERENCES public.pharmacies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS dispensed_by_pharmacy_name text,
  ADD COLUMN IF NOT EXISTS dispensed_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispensed_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS patient_code text;

ALTER TABLE public.medical_prescriptions
  DROP CONSTRAINT IF EXISTS medical_prescriptions_dispensation_status_check;
ALTER TABLE public.medical_prescriptions
  ADD CONSTRAINT medical_prescriptions_dispensation_status_check
  CHECK (dispensation_status IN ('issued', 'partially_dispensed', 'dispensed', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_rx_dispensed_pharmacy
  ON public.medical_prescriptions (dispensed_by_pharmacy_id)
  WHERE dispensed_by_pharmacy_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_rx_code_upper
  ON public.medical_prescriptions (upper(rx_code));

-- Extension de `pharmacy_verify_code` : prend en charge DM-*, ORD-*/RX-*, PG-* (reservations & responses)
CREATE OR REPLACE FUNCTION public.pharmacy_verify_code(p_code text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_clean text := upper(trim(COALESCE(p_code, '')));
  v_res record;
  v_resp record;
  v_del record;
  v_rx record;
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

  -- Cas B (v29.0) : Vérification d'une Ordonnance Médicale Signée (ORD-* ou RX-*)
  IF v_clean LIKE 'ORD-%' OR v_clean LIKE 'RX-%' THEN
    IF NOT EXISTS (SELECT 1 FROM public.pharmacies ph WHERE ph.id = v_uid) THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Seule une pharmacie authentifiée peut vérifier une ordonnance.');
    END IF;

    SELECT rx.id, rx.rx_code, rx.doctor_id, rx.doctor_name, rx.doctor_onmc,
           rx.doctor_specialty, rx.patient_alias, rx.patient_code, rx.medications,
           rx.advice, rx.valid_until, rx.dispensation_status,
           rx.dispensed_by_pharmacy_id, rx.dispensed_by_pharmacy_name,
           rx.dispensed_at, rx.dispensed_items, rx.created_at,
           COALESCE(d.verification_status, 'pending') AS doctor_verification_status
    INTO v_rx
    FROM public.medical_prescriptions rx
    LEFT JOIN public.doctors d ON d.id = rx.doctor_id
    WHERE upper(rx.rx_code) = v_clean
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', false,
        'kind', 'prescription',
        'error', 'Aucune ordonnance authentique trouvée pour le code « ' || v_clean || ' ».'
      );
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'kind', 'prescription',
      'prescription', jsonb_build_object(
        'id', v_rx.id,
        'rx_code', v_rx.rx_code,
        'doctor_id', v_rx.doctor_id,
        'doctor_name', v_rx.doctor_name,
        'doctor_onmc', COALESCE(v_rx.doctor_onmc, ''),
        'doctor_specialty', COALESCE(v_rx.doctor_specialty, ''),
        'doctor_verified', (v_rx.doctor_verification_status = 'verified'),
        'patient_alias', COALESCE(v_rx.patient_alias, 'Patient'),
        'patient_code', v_rx.patient_code,
        'medications', COALESCE(v_rx.medications, '[]'::jsonb),
        'advice', COALESCE(v_rx.advice, ''),
        'valid_until', v_rx.valid_until,
        'is_expired', (v_rx.valid_until IS NOT NULL AND v_rx.valid_until < now()),
        'dispensation_status', COALESCE(v_rx.dispensation_status, 'issued'),
        'dispensed_by_pharmacy_name', v_rx.dispensed_by_pharmacy_name,
        'dispensed_at', v_rx.dispensed_at,
        'dispensed_items', COALESCE(v_rx.dispensed_items, '[]'::jsonb),
        'created_at', v_rx.created_at
      )
    );
  END IF;

  -- Cas C : Vérification d'un code de retrait patient (table reservations en priorité)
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

  -- Cas D : Repli sur table responses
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
    'kind', 'unknown',
    'error', 'Code « ' || v_clean || ' » introuvable (attendu : PG-XXXX, ORD-XXXX ou DM-XXXX).'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_verify_code(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_verify_code(text) TO authenticated, service_role;

-- RPC 2B : Dispensation atomique anti-double-délivrance d'une ordonnance + inscription DMP auto
CREATE OR REPLACE FUNCTION public.pharmacy_dispense_prescription(
  p_rx_code text,
  p_dispensed_items jsonb DEFAULT '[]'::jsonb,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_code text := upper(trim(coalesce(p_rx_code, '')));
  v_pharm record;
  v_rx public.medical_prescriptions%ROWTYPE;
  v_items jsonb := coalesce(p_dispensed_items, '[]'::jsonb);
  v_total_meds integer := 0;
  v_delivered_cnt integer := 0;
  v_new_status text := 'dispensed';
  v_pat_code text := NULL;
  v_pat_uid uuid := NULL;
  v_summary text;
  v_hash text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification pharmacie requise.');
  END IF;

  SELECT id, name, city INTO v_pharm
  FROM public.pharmacies
  WHERE id = v_uid
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Seule une pharmacie enregistrée peut valider une dispensation.');
  END IF;

  SELECT * INTO v_rx
  FROM public.medical_prescriptions
  WHERE upper(rx_code) = v_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Ordonnance « ' || v_code || ' » introuvable.');
  END IF;

  IF v_rx.dispensation_status = 'dispensed' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'ALREADY_DISPENSED',
      'error', 'Cette ordonnance a déjà été entièrement délivrée par ' || coalesce(v_rx.dispensed_by_pharmacy_name, 'une pharmacie') || '.'
    );
  END IF;

  IF v_rx.dispensation_status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'CANCELLED', 'error', 'Cette ordonnance a été annulée par le prescripteur.');
  END IF;

  IF v_rx.valid_until IS NOT NULL AND v_rx.valid_until < now() THEN
    RETURN jsonb_build_object('ok', false, 'code', 'EXPIRED', 'error', 'Ordonnance expirée — demandez un renouvellement au médecin.');
  END IF;

  IF jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    -- Par défaut, marquer toutes les lignes prescrites comme délivrées
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'name', m->>'name',
      'status', 'dispensed',
      'substitute_name', '',
      'note', left(coalesce(p_notes, ''), 200)
    )), '[]'::jsonb)
    INTO v_items
    FROM jsonb_array_elements(coalesce(v_rx.medications, '[]'::jsonb)) m;
  END IF;

  v_total_meds := jsonb_array_length(coalesce(v_rx.medications, '[]'::jsonb));
  SELECT count(*)::integer INTO v_delivered_cnt
  FROM jsonb_array_elements(v_items) x
  WHERE lower(coalesce(x->>'status', '')) IN ('dispensed', 'substituted');

  IF v_delivered_cnt = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Sélectionnez au moins un médicament délivré ou substitué.');
  END IF;

  IF v_total_meds > 0 AND v_delivered_cnt < v_total_meds THEN
    v_new_status := 'partially_dispensed';
  ELSE
    v_new_status := 'dispensed';
  END IF;

  UPDATE public.medical_prescriptions
  SET dispensation_status = v_new_status,
      dispensed_by_pharmacy_id = v_pharm.id,
      dispensed_by_pharmacy_name = v_pharm.name,
      dispensed_at = now(),
      dispensed_items = v_items
  WHERE id = v_rx.id
  RETURNING * INTO v_rx;

  -- Inscription automatique dans le Carnet Médical Patient (si patient_code ou patient_user_id connu)
  IF v_rx.patient_code IS NOT NULL AND trim(v_rx.patient_code) <> '' THEN
    SELECT patient_code, user_id INTO v_pat_code, v_pat_uid
    FROM public.patient_profiles WHERE patient_code = upper(trim(v_rx.patient_code)) LIMIT 1;
  ELSIF v_rx.patient_user_id IS NOT NULL THEN
    SELECT patient_code, user_id INTO v_pat_code, v_pat_uid
    FROM public.patient_profiles WHERE user_id = v_rx.patient_user_id LIMIT 1;
  END IF;

  IF v_pat_code IS NOT NULL AND v_pat_uid IS NOT NULL THEN
    v_summary := CASE WHEN v_new_status = 'dispensed' THEN 'Délivrance complète' ELSE 'Délivrance partielle' END
      || ' (' || v_delivered_cnt || '/' || greatest(v_total_meds, v_delivered_cnt) || ' produit(s)) — ' || v_pharm.name;
    v_hash := encode(extensions.digest(v_rx.rx_code || '|' || v_pharm.id::text || '|' || now()::text, 'sha256'), 'hex');

    INSERT INTO public.patient_medical_records (
      patient_code, patient_user_id, category, title, summary,
      issuer_type, issuer_id, issuer_name, occurred_at,
      source_system, external_ref, content_json, integrity_hash, is_read, notified_at
    ) VALUES (
      v_pat_code, v_pat_uid, 'pharmacy_dispensation',
      'Dispensation Ordonnance ' || v_rx.rx_code,
      left(v_summary || CASE WHEN nullif(trim(coalesce(p_notes, '')), '') IS NOT NULL THEN ' · ' || trim(p_notes) ELSE '' END, 1000),
      'pharmacy', v_pharm.id::text, v_pharm.name, now(),
      'pharmacy_portal', v_rx.rx_code,
      jsonb_build_object(
        'rx_code', v_rx.rx_code,
        'doctor_name', v_rx.doctor_name,
        'dispensation_status', v_new_status,
        'dispensed_items', v_items,
        'notes', left(coalesce(p_notes, ''), 400)
      ),
      v_hash, false, now()
    );

    INSERT INTO public.patient_access_audit (
      patient_code, patient_user_id, actor_role, actor_name, actor_id, action, details
    ) VALUES (
      v_pat_code, v_pat_uid, 'pharmacy', v_pharm.name, v_pharm.id::text,
      'DISPENSE_RX', 'Dispensation ordonnance ' || v_rx.rx_code || ' (' || v_new_status || ')'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'dispensation_status', v_new_status,
    'dispensed_by', v_pharm.name,
    'dispensed_at', v_rx.dispensed_at,
    'dmp_recorded', (v_pat_code IS NOT NULL),
    'prescription', to_jsonb(v_rx)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_dispense_prescription(text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_dispense_prescription(text, jsonb, text) TO authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- 3. CHAÎNE PRESCRIPTION D'EXAMENS (Médecin → Patient → Labo/Hôpital → Retour)
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.medical_exam_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_code text NOT NULL UNIQUE,
  consultation_id text REFERENCES public.medical_consultations(id) ON DELETE SET NULL,
  doctor_id text NOT NULL REFERENCES public.doctors(id) ON DELETE CASCADE,
  doctor_user_id uuid,
  doctor_name text NOT NULL,
  doctor_onmc text,
  patient_session_id text,
  patient_user_id uuid,
  patient_code text,
  patient_alias text NOT NULL,
  exams jsonb NOT NULL DEFAULT '[]'::jsonb,
  clinical_indication text,
  urgency text NOT NULL DEFAULT 'normal' CHECK (urgency IN ('normal', 'urgent')),
  status text NOT NULL DEFAULT 'prescribed' CHECK (status IN ('prescribed', 'booked', 'completed', 'cancelled')),
  booking_id text REFERENCES public.facility_bookings(id) ON DELETE SET NULL,
  facility_id text REFERENCES public.health_facilities(id) ON DELETE SET NULL,
  facility_name text,
  lab_order_id uuid REFERENCES public.lab_analysis_orders(id) ON DELETE SET NULL,
  lab_order_code text,
  result_summary text,
  has_critical_flag boolean NOT NULL DEFAULT false,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_exam_orders_doctor ON public.medical_exam_orders (doctor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_exam_orders_doc_uid ON public.medical_exam_orders (doctor_user_id) WHERE doctor_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_orders_pat_sid ON public.medical_exam_orders (patient_session_id) WHERE patient_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_orders_pat_uid ON public.medical_exam_orders (patient_user_id) WHERE patient_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_orders_facility ON public.medical_exam_orders (facility_id) WHERE facility_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_orders_booking ON public.medical_exam_orders (booking_id) WHERE booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_orders_lab ON public.medical_exam_orders (lab_order_id) WHERE lab_order_id IS NOT NULL;

ALTER TABLE public.medical_exam_orders ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.medical_exam_orders TO authenticated;

DROP POLICY IF EXISTS "exam_orders_participants_select" ON public.medical_exam_orders;
CREATE POLICY "exam_orders_participants_select" ON public.medical_exam_orders
  FOR SELECT TO authenticated
  USING (
    private.is_platform_admin()
    OR doctor_user_id = (select auth.uid())
    OR doctor_id = (select auth.uid())::text
    OR patient_user_id = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.health_facilities f
      WHERE f.id = medical_exam_orders.facility_id
        AND (f.user_id = (select auth.uid()) OR f.id = (select auth.uid())::text)
    )
  );

-- Liaisons sur `facility_bookings` et `lab_analysis_orders`
ALTER TABLE public.facility_bookings
  ADD COLUMN IF NOT EXISTS exam_order_id uuid REFERENCES public.medical_exam_orders(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS prescribing_doctor_id text,
  ADD COLUMN IF NOT EXISTS prescribing_doctor_name text;

CREATE INDEX IF NOT EXISTS idx_fac_bookings_exam_order
  ON public.facility_bookings (exam_order_id) WHERE exam_order_id IS NOT NULL;

ALTER TABLE public.lab_analysis_orders
  ADD COLUMN IF NOT EXISTS exam_order_id uuid REFERENCES public.medical_exam_orders(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS prescribing_doctor_id text,
  ADD COLUMN IF NOT EXISTS prescribing_doctor_name text,
  ADD COLUMN IF NOT EXISTS has_critical_flag boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_lab_orders_exam_order
  ON public.lab_analysis_orders (exam_order_id) WHERE exam_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lab_orders_prescriber
  ON public.lab_analysis_orders (prescribing_doctor_id) WHERE prescribing_doctor_id IS NOT NULL;

-- RPC 3A : Médecin vérifié prescrit un bon d'examens biologiques / imagerie
CREATE OR REPLACE FUNCTION public.doctor_create_exam_order(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_doc public.doctors%ROWTYPE;
  v_cid text := nullif(trim(coalesce(p_payload->>'consultation_id', '')), '');
  v_mc public.medical_consultations%ROWTYPE;
  v_exams jsonb := coalesce(p_payload->'exams', '[]'::jsonb);
  v_urgency text := CASE WHEN lower(coalesce(p_payload->>'urgency', '')) = 'urgent' THEN 'urgent' ELSE 'normal' END;
  v_pat_code text := nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), '');
  v_pat_alias text := left(coalesce(nullif(trim(p_payload->>'patient_alias'), ''), 'Patient'), 120);
  v_indication text := left(trim(coalesce(p_payload->>'clinical_indication', '')), 600);
  v_pat_sid text := nullif(trim(coalesce(p_payload->>'patient_session_id', '')), '');
  v_pat_uid uuid := NULL;
  v_code text;
  v_doc_label text;
  v_row public.medical_exam_orders%ROWTYPE;
  v_exam_names text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification médecin requise.');
  END IF;

  SELECT * INTO v_doc
  FROM public.doctors
  WHERE user_id = v_uid OR id = v_uid::text
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Profil médecin introuvable.');
  END IF;

  IF v_doc.verification_status <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Votre agrément ONMC doit être vérifié avant de prescrire des examens.');
  END IF;

  IF jsonb_typeof(v_exams) <> 'array' OR jsonb_array_length(v_exams) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Indiquez au moins un examen biologique ou d''imagerie.');
  END IF;

  IF v_cid IS NOT NULL THEN
    SELECT * INTO v_mc FROM public.medical_consultations WHERE id = v_cid AND doctor_id = v_doc.id LIMIT 1;
    IF FOUND THEN
      v_pat_sid := coalesce(v_pat_sid, v_mc.patient_session_id);
      v_pat_uid := v_mc.patient_user_id;
      IF v_pat_alias = 'Patient' AND v_mc.patient_alias IS NOT NULL THEN
        v_pat_alias := v_mc.patient_alias;
      END IF;
    ELSE
      v_cid := NULL;
    END IF;
  END IF;

  IF v_pat_code IS NOT NULL AND v_pat_uid IS NULL THEN
    SELECT user_id INTO v_pat_uid FROM public.patient_profiles WHERE patient_code = v_pat_code LIMIT 1;
  END IF;

  v_doc_label := trim(coalesce(v_doc.title, 'Dr') || ' ' || coalesce(v_doc.full_name, 'Médecin'));
  v_code := 'EXM-' || to_char(now() AT TIME ZONE 'UTC', 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  INSERT INTO public.medical_exam_orders (
    order_code, consultation_id, doctor_id, doctor_user_id, doctor_name, doctor_onmc,
    patient_session_id, patient_user_id, patient_code, patient_alias,
    exams, clinical_indication, urgency, status, created_at, updated_at
  ) VALUES (
    v_code, v_cid, v_doc.id, coalesce(v_doc.user_id, v_uid), v_doc_label, coalesce(v_doc.onmc_number, ''),
    v_pat_sid, v_pat_uid, v_pat_code, v_pat_alias,
    v_exams, v_indication, v_urgency, 'prescribed', now(), now()
  )
  RETURNING * INTO v_row;

  -- Notifier automatiquement dans le fil de téléconsultation si lié
  IF v_cid IS NOT NULL THEN
    SELECT string_agg(coalesce(e->>'name', 'Examen'), ', ') INTO v_exam_names
    FROM jsonb_array_elements(v_exams) e;
    INSERT INTO public.consultation_messages (id, consultation_id, sender_role, sender_name, body, created_at)
    VALUES (
      'msg_exm_' || floor(extract(epoch from now()) * 1000)::bigint::text || '_' || substr(encode(extensions.gen_random_bytes(2), 'hex'), 1, 4),
      v_cid, 'doctor', v_doc_label,
      '🔬 Bon d''examens prescrit (' || v_code || ') : ' || coalesce(v_exam_names, 'Bilan') || '. Réservez en 1 clic chez un laboratoire ou hôpital partenaire — je recevrai automatiquement les résultats !',
      now()
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'exam_order', to_jsonb(v_row));
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_create_exam_order(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_create_exam_order(jsonb) TO authenticated, service_role;

-- RPC 3B : Bons d'examens prescrits visibles côté Patient (session anonyme ou compte authentifié)
CREATE OR REPLACE FUNCTION public.patient_get_exam_orders(p_session_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_res jsonb;
BEGIN
  IF v_uid IS NULL AND (v_sid IS NULL OR v_sid !~ '^[A-Za-z0-9_\-]{20,80}$') THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(e) ORDER BY e.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT id, order_code, consultation_id, doctor_id, doctor_name, doctor_onmc,
           patient_alias, patient_code, exams, clinical_indication, urgency,
           status, booking_id, facility_id, facility_name, lab_order_code,
           result_summary, has_critical_flag, completed_at, created_at
    FROM public.medical_exam_orders
    WHERE (v_uid IS NOT NULL AND patient_user_id = v_uid)
       OR (v_sid IS NOT NULL AND patient_session_id = v_sid)
    ORDER BY created_at DESC
    LIMIT 50
  ) e;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.patient_get_exam_orders(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.patient_get_exam_orders(text) TO anon, authenticated, service_role;

-- RPC 3C : Bons d'examens + retours de résultats visibles côté Médecin prescripteur
CREATE OR REPLACE FUNCTION public.doctor_get_exam_orders()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_doc_id text;
  v_res jsonb;
BEGIN
  IF v_uid IS NULL THEN RETURN '[]'::jsonb; END IF;

  SELECT id INTO v_doc_id
  FROM public.doctors
  WHERE user_id = v_uid OR id = v_uid::text
  LIMIT 1;

  IF v_doc_id IS NULL THEN RETURN '[]'::jsonb; END IF;

  SELECT coalesce(jsonb_agg(row_to_json(e) ORDER BY e.updated_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT o.id, o.order_code, o.consultation_id, o.patient_alias, o.patient_code,
           o.exams, o.clinical_indication, o.urgency, o.status,
           o.facility_id, o.facility_name, o.lab_order_id, o.lab_order_code,
           o.result_summary, o.has_critical_flag, o.completed_at, o.created_at, o.updated_at,
           lo.parameters_json AS lab_parameters,
           lo.conclusion AS lab_conclusion,
           lo.validator_name AS lab_validator_name
    FROM public.medical_exam_orders o
    LEFT JOIN public.lab_analysis_orders lo ON lo.id = o.lab_order_id
    WHERE o.doctor_id = v_doc_id
    ORDER BY o.updated_at DESC
    LIMIT 80
  ) e;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_get_exam_orders() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_get_exam_orders() TO authenticated, service_role;

-- RPC 3D : Mise à jour `patient_book_facility_service` pour relier un bon d'examen `exam_order_id`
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
  v_exam_order_raw text := nullif(trim(coalesce(p_payload->>'exam_order_id', '')), '');
  v_exam_order_id uuid := NULL;
  v_eo public.medical_exam_orders%ROWTYPE;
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

  IF v_exam_order_raw IS NOT NULL AND v_exam_order_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT * INTO v_eo
    FROM public.medical_exam_orders
    WHERE id = v_exam_order_raw::uuid
      AND (
        (v_uid IS NOT NULL AND patient_user_id = v_uid)
        OR (v_sid IS NOT NULL AND patient_session_id = v_sid)
      )
    LIMIT 1;
    IF FOUND THEN
      v_exam_order_id := v_eo.id;
    END IF;
  END IF;

  INSERT INTO public.facility_bookings (
    id, facility_id, facility_user_id, facility_name,
    patient_session_id, patient_user_id, patient_name, patient_phone,
    service_name, service_price, home_sampling, preferred_date, notes,
    exam_order_id, prescribing_doctor_id, prescribing_doctor_name,
    status, created_at, updated_at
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
    v_exam_order_id,
    CASE WHEN v_exam_order_id IS NOT NULL THEN v_eo.doctor_id ELSE NULL END,
    CASE WHEN v_exam_order_id IS NOT NULL THEN v_eo.doctor_name ELSE NULL END,
    'pending',
    now(),
    now()
  )
  RETURNING * INTO v_row;

  IF v_exam_order_id IS NOT NULL THEN
    UPDATE public.medical_exam_orders
    SET status = CASE WHEN status = 'prescribed' THEN 'booked' ELSE status END,
        booking_id = v_row.id,
        facility_id = v_fac.id,
        facility_name = v_fac.name,
        updated_at = now()
    WHERE id = v_exam_order_id;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

-- RPC 3E : Mise à jour `facility_publish_lab_result` — retour automatique au Médecin prescripteur + flag critique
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
  v_eo_raw text := nullif(trim(coalesce(p_payload->>'exam_order_id', '')), '');
  v_eo_code text := nullif(upper(trim(coalesce(p_payload->>'exam_order_code', ''))), '');
  v_eo public.medical_exam_orders%ROWTYPE;
  v_exam_order_id uuid := NULL;
  v_presc_doc_id text := NULL;
  v_presc_doc_name text := NULL;
  v_has_critical boolean := false;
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

  -- Détecter automatiquement toute valeur critique dans les paramètres saisis
  IF jsonb_typeof(v_params) = 'array' THEN
    SELECT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_params) p
      WHERE lower(coalesce(p->>'flag', '')) IN ('critical', 'critical_high', 'critical_low')
    ) INTO v_has_critical;
  END IF;

  -- Résoudre un éventuel bon d'examen prescrit par un médecin (`exam_order_id` ou `exam_order_code`)
  IF v_eo_raw IS NOT NULL AND v_eo_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT * INTO v_eo FROM public.medical_exam_orders WHERE id = v_eo_raw::uuid LIMIT 1;
  ELSIF v_eo_code IS NOT NULL THEN
    SELECT * INTO v_eo FROM public.medical_exam_orders WHERE upper(order_code) = v_eo_code LIMIT 1;
  END IF;

  IF v_eo.id IS NOT NULL THEN
    v_exam_order_id := v_eo.id;
    v_presc_doc_id := v_eo.doctor_id;
    v_presc_doc_name := v_eo.doctor_name;
    IF v_pat_code = '' AND v_eo.patient_code IS NOT NULL THEN
      v_pat_code := upper(trim(v_eo.patient_code));
    END IF;
  END IF;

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
    exam_order_id, prescribing_doctor_id, prescribing_doctor_name, has_critical_flag,
    published_at, patient_notified_at
  ) VALUES (
    v_order_code, v_fac.id, v_fac.user_id, v_fac.name, v_fac_type,
    coalesce(v_resolved_code, nullif(v_pat_code, '')), v_pat_name, v_pat_phone, v_exam_cat, v_exam_name,
    v_status, v_params, v_conclusion, v_val_name, v_val_lic,
    v_src_sys, v_order_code, v_hash,
    v_exam_order_id, v_presc_doc_id, v_presc_doc_name, v_has_critical,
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
    exam_order_id = coalesce(EXCLUDED.exam_order_id, public.lab_analysis_orders.exam_order_id),
    prescribing_doctor_id = coalesce(EXCLUDED.prescribing_doctor_id, public.lab_analysis_orders.prescribing_doctor_id),
    prescribing_doctor_name = coalesce(EXCLUDED.prescribing_doctor_name, public.lab_analysis_orders.prescribing_doctor_name),
    has_critical_flag = EXCLUDED.has_critical_flag,
    published_at = coalesce(public.lab_analysis_orders.published_at, EXCLUDED.published_at),
    patient_notified_at = coalesce(public.lab_analysis_orders.patient_notified_at, EXCLUDED.patient_notified_at)
  WHERE public.lab_analysis_orders.facility_user_id = v_uid
  RETURNING id INTO v_order_id;

  v_summary := coalesce(nullif(v_conclusion, ''), jsonb_array_length(v_params)::text || ' paramètre(s) validé(s) par ' || v_fac.name);

  -- Dépôt automatique dans le Carnet Médical Patient (zéro doublon)
  IF v_status = 'published' AND v_resolved_uid IS NOT NULL AND v_resolved_code IS NOT NULL THEN
    v_is_imaging := lower(v_exam_cat) LIKE '%imagerie%' OR v_exam_name ~* '(scanner|irm|radio|echo|écho)';
    v_content := jsonb_build_object(
      'order_code', v_order_code,
      'exam_category', v_exam_cat,
      'parameters', v_params,
      'conclusion', v_conclusion,
      'validator_name', v_val_name,
      'validator_license', v_val_lic,
      'has_critical_flag', v_has_critical,
      'prescribing_doctor_name', v_presc_doc_name
    );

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

  -- Retour automatique au Médecin prescripteur (mise à jour `medical_exam_orders` + Realtime)
  IF v_status = 'published' AND v_exam_order_id IS NOT NULL THEN
    UPDATE public.medical_exam_orders
    SET status = 'completed',
        facility_id = v_fac.id,
        facility_name = v_fac.name,
        lab_order_id = v_order_id,
        lab_order_code = v_order_code,
        result_summary = left(v_summary, 800),
        has_critical_flag = v_has_critical,
        completed_at = v_now,
        updated_at = v_now
    WHERE id = v_exam_order_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'order_code', v_order_code,
    'dmp_record_id', v_dmp_id,
    'dmp_delivered', v_dmp_id IS NOT NULL,
    'doctor_notified', (v_status = 'published' AND v_exam_order_id IS NOT NULL),
    'has_critical_flag', v_has_critical,
    'published_at', CASE WHEN v_status = 'published' THEN v_now ELSE NULL END
  );
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- 4. CONTRE-SIGNATURE OFFICINE DU BON DE LIVRAISON B2B (Pharmacie ↔ Grossiste)
-- ════════════════════════════════════════════════════════════════════════════

ALTER TABLE public.wholesaler_bl_signatures
  ADD COLUMN IF NOT EXISTS pharmacy_id uuid REFERENCES public.pharmacies(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS pharmacy_receiver text,
  ADD COLUMN IF NOT EXISTS pharmacy_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS discrepancy_notes text;

CREATE INDEX IF NOT EXISTS idx_ws_bl_pharmacy
  ON public.wholesaler_bl_signatures (pharmacy_id) WHERE pharmacy_id IS NOT NULL;

DROP POLICY IF EXISTS "ws_bl_pharmacy_select" ON public.wholesaler_bl_signatures;
CREATE POLICY "ws_bl_pharmacy_select" ON public.wholesaler_bl_signatures
  FOR SELECT TO authenticated
  USING (pharmacy_id = (select auth.uid()));

-- Autoriser la transition shipped -> delivered côté officine lorsqu'elle passe par la RPC de contre-signature
CREATE OR REPLACE FUNCTION public.pharmacy_confirm_b2b_delivery(
  p_order_id uuid,
  p_receiver_name text,
  p_discrepancy_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_receiver text := left(trim(coalesce(p_receiver_name, '')), 120);
  v_notes text := nullif(left(trim(coalesce(p_discrepancy_notes, '')), 500), '');
  v_ord public.wholesaler_orders%ROWTYPE;
  v_pharm_name text;
  v_bl_code text;
  v_sig public.wholesaler_bl_signatures%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification officine requise.');
  END IF;

  IF p_order_id IS NULL OR v_receiver = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Commande et nom du réceptionnaire requis.');
  END IF;

  SELECT name INTO v_pharm_name FROM public.pharmacies WHERE id = v_uid LIMIT 1;
  IF v_pharm_name IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Profil officine introuvable.');
  END IF;

  SELECT * INTO v_ord
  FROM public.wholesaler_orders
  WHERE id = p_order_id
    AND pharmacy_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Commande B2B introuvable pour votre officine.');
  END IF;

  IF v_ord.status NOT IN ('shipped', 'delivered') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Seule une commande expédiée ou livrée peut être contre-signée.');
  END IF;

  v_bl_code := 'BL-' || upper(substr(encode(extensions.digest(v_ord.wholesaler_id::text || '::' || v_ord.id::text, 'sha256'), 'hex'), 1, 10));

  INSERT INTO public.wholesaler_bl_signatures (
    wholesaler_id, order_id, bl_code, receiver, signed_at,
    pharmacy_id, pharmacy_receiver, pharmacy_confirmed_at, discrepancy_notes
  ) VALUES (
    v_ord.wholesaler_id::text, v_ord.id::text, v_bl_code, v_receiver, now(),
    v_uid, v_receiver, now(), v_notes
  )
  ON CONFLICT (wholesaler_id, order_id) DO UPDATE SET
    pharmacy_id = v_uid,
    pharmacy_receiver = EXCLUDED.pharmacy_receiver,
    pharmacy_confirmed_at = now(),
    discrepancy_notes = COALESCE(EXCLUDED.discrepancy_notes, public.wholesaler_bl_signatures.discrepancy_notes)
  RETURNING * INTO v_sig;

  IF v_ord.status = 'shipped' THEN
    -- Marquer livrée (bypass trigger en mode postgres/service via variable locale)
    PERFORM set_config('app.pg_bl_confirm', '1', true);
    UPDATE public.wholesaler_orders
    SET status = 'delivered',
        delivered_at = coalesce(delivered_at, now()),
        updated_at = now()
    WHERE id = v_ord.id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'bl_code', v_sig.bl_code,
    'confirmed_at', v_sig.pharmacy_confirmed_at,
    'receiver', v_sig.pharmacy_receiver,
    'order_code', v_ord.order_code
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_confirm_b2b_delivery(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_confirm_b2b_delivery(uuid, text, text) TO authenticated, service_role;

-- Mettre à jour le trigger `wholesaler_orders` pour autoriser le flag interne `app.pg_bl_confirm = '1'`
CREATE OR REPLACE FUNCTION public.trg_protect_wholesaler_orders_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_jwt_role text := coalesce(current_setting('request.jwt.claim.role', true), '');
  v_bl_confirm text := coalesce(current_setting('app.pg_bl_confirm', true), '');
  v_valid_transition boolean := false;
BEGIN
  IF v_jwt_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin') OR private.is_platform_admin() THEN
    RETURN NEW;
  END IF;

  NEW.order_code := OLD.order_code;
  NEW.wholesaler_id := OLD.wholesaler_id;
  NEW.pharmacy_id := OLD.pharmacy_id;
  NEW.items := OLD.items;
  NEW.total_amount := OLD.total_amount;

  IF v_uid IS NOT NULL AND v_uid = OLD.pharmacy_id AND v_uid <> OLD.wholesaler_id THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF OLD.status = 'pending' AND NEW.status = 'cancelled' THEN
        RETURN NEW;
      ELSIF OLD.status = 'shipped' AND NEW.status = 'delivered' AND v_bl_confirm = '1' THEN
        NEW.delivered_at := coalesce(NEW.delivered_at, now());
        RETURN NEW;
      ELSE
        RAISE EXCEPTION 'Transition de statut non autorisée pour une officine (% -> %).', OLD.status, NEW.status;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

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

-- ════════════════════════════════════════════════════════════════════════════
-- 5. SUPPORT IN-APP & TICKETS UTILISATEURS (`support_tickets`)
-- ════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_code text NOT NULL UNIQUE,
  user_id uuid,
  session_id text,
  actor_role text NOT NULL DEFAULT 'patient' CHECK (actor_role IN (
    'patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin'
  )),
  actor_name text NOT NULL DEFAULT 'Utilisateur',
  contact_info text,
  category text NOT NULL DEFAULT 'other' CHECK (category IN (
    'payment', 'verification', 'technical', 'dispute', 'other'
  )),
  subject text NOT NULL CHECK (length(trim(subject)) BETWEEN 3 AND 160),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 5 AND 2000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  admin_reply text,
  replied_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_user ON public.support_tickets (user_id, created_at DESC) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_support_tickets_sid ON public.support_tickets (session_id, created_at DESC) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON public.support_tickets (status, created_at DESC);

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.support_tickets TO authenticated;

DROP POLICY IF EXISTS "support_tickets_owner_select" ON public.support_tickets;
CREATE POLICY "support_tickets_owner_select" ON public.support_tickets
  FOR SELECT TO authenticated
  USING (user_id = (select auth.uid()) OR private.is_platform_admin());

CREATE OR REPLACE FUNCTION public.submit_support_ticket(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_payload->>'session_id', '')), '');
  v_role text := lower(trim(coalesce(p_payload->>'actor_role', 'patient')));
  v_cat text := lower(trim(coalesce(p_payload->>'category', 'other')));
  v_subject text := left(trim(coalesce(p_payload->>'subject', '')), 160);
  v_desc text := left(trim(coalesce(p_payload->>'description', '')), 2000);
  v_name text := left(coalesce(nullif(trim(p_payload->>'actor_name'), ''), 'Utilisateur'), 120);
  v_contact text := nullif(left(trim(coalesce(p_payload->>'contact_info', '')), 120), '');
  v_recent integer := 0;
  v_code text;
  v_row public.support_tickets%ROWTYPE;
BEGIN
  IF v_uid IS NULL AND (v_sid IS NULL OR v_sid !~ '^[A-Za-z0-9_\-]{20,80}$') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session valide requise pour ouvrir un ticket.');
  END IF;

  IF length(v_subject) < 3 OR length(v_desc) < 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Veuillez indiquer un sujet (min. 3 car.) et une description (min. 5 car.).');
  END IF;

  IF v_role NOT IN ('patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler', 'admin') THEN
    v_role := 'patient';
  END IF;
  IF v_cat NOT IN ('payment', 'verification', 'technical', 'dispute', 'other') THEN
    v_cat := 'other';
  END IF;

  SELECT count(*)::integer INTO v_recent
  FROM public.support_tickets
  WHERE created_at > now() - interval '1 hour'
    AND (
      (v_uid IS NOT NULL AND user_id = v_uid)
      OR (v_sid IS NOT NULL AND session_id = v_sid)
    );

  IF v_recent >= 5 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Maximum 5 tickets par heure. Merci de patienter.');
  END IF;

  v_code := 'SUP-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  INSERT INTO public.support_tickets (
    ticket_code, user_id, session_id, actor_role, actor_name, contact_info,
    category, subject, description, status, created_at, updated_at
  ) VALUES (
    v_code, v_uid, v_sid, v_role, v_name, v_contact,
    v_cat, v_subject, v_desc, 'open', now(), now()
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('ok', true, 'ticket', to_jsonb(v_row));
END;
$$;

REVOKE ALL ON FUNCTION public.submit_support_ticket(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_support_ticket(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_my_support_tickets(p_session_id text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sid text := nullif(trim(coalesce(p_session_id, '')), '');
  v_res jsonb;
BEGIN
  IF v_uid IS NULL AND (v_sid IS NULL OR v_sid !~ '^[A-Za-z0-9_\-]{20,80}$') THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(t) ORDER BY t.created_at DESC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT id, ticket_code, actor_role, category, subject, description,
           status, admin_reply, resolved_at, created_at, updated_at
    FROM public.support_tickets
    WHERE (v_uid IS NOT NULL AND user_id = v_uid)
       OR (v_sid IS NOT NULL AND session_id = v_sid)
    ORDER BY created_at DESC
    LIMIT 30
  ) t;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.get_my_support_tickets(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_my_support_tickets(text) TO anon, authenticated, service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- 6. PUBLICATION REALTIME SUR TOUTES LES NOUVELLES TABLES v29.0
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.pg_conversations; EXCEPTION WHEN others THEN NULL; END;
  BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.pg_conversation_participants; EXCEPTION WHEN others THEN NULL; END;
  BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.pg_messages; EXCEPTION WHEN others THEN NULL; END;
  BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.medical_exam_orders; EXCEPTION WHEN others THEN NULL; END;
  BEGIN ALTER PUBLICATION supabase_realtime ADD TABLE public.support_tickets; EXCEPTION WHEN others THEN NULL; END;
END $$;
