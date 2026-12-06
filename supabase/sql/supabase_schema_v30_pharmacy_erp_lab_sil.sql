-- ============================================================================
-- Pharma-Garde v30.0 — Gestion Intégrale Pharmacie (ERP) & Laboratoire (SIL)
-- ────────────────────────────────────────────────────────────────────────────
-- PARTIE A : ERP PHARMACIE
--   • Enrichissement `pharmacy_stock` (seuil min, code-barres, DCI, stupéfiant, PA, TVA)
--   • `pharmacy_cash_sessions` (ouverture & clôture caisse X/Z-journalier)
--   • `pharmacy_sales` (POS comptoir + tiers-payant CNPS/mutuelles + allocations FEFO)
--   • `pharmacy_stock_movements` (journal immuable des mouvements de stock)
--   • `pharmacy_narcotics_register` (ordonnancier légal stupéfiants DPML/ONPC, immuable)
--   • RPCs : `pharmacy_open_cash_session`, `pharmacy_close_cash_session`,
--            `pharmacy_record_pos_sale` (déduction stock + FEFO lots + ordonnancier),
--            `pharmacy_get_replenishment_suggestions` (calcul auto + croisement grossistes),
--            `pharmacy_get_third_party_bordereau` (bordereaux CNPS / assurances)
--
-- PARTIE B : SIL LABORATOIRE COMPLET
--   • `lab_specimens` (dossier prélèvement, tube, mode domicile/labo, code-barres ECH-*)
--   • Enrichissement `lab_analysis_orders` (double validation Technicien → Biologiste, QR code)
--   • `lab_invoices` (facturation examens, tiers-payant, reçus patients FAC-LAB-*)
--   • RPCs : `lab_register_specimen`, `lab_update_specimen_status`,
--            `lab_validate_stage` (Niveau 1 Technicien → Niveau 2 Biologiste + DMP),
--            `lab_create_invoice`
--
-- Rétro-compatible & idempotent (CREATE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS).
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- PARTIE A : ERP PHARMACIE (POS FEFO, TIERS-PAYANT, ORDONNANCIER, Z-CAISSE, RÉAPPRO)
-- ============================================================================

-- A1. Enrichissement de `pharmacy_stock`
ALTER TABLE public.pharmacy_stock
  ADD COLUMN IF NOT EXISTS min_threshold integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS barcode text,
  ADD COLUMN IF NOT EXISTS dci text,
  ADD COLUMN IF NOT EXISTS is_controlled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS purchase_price integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tva_rate numeric(5,2) NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_pharmacy_stock_barcode
  ON public.pharmacy_stock (pharmacy_id, barcode)
  WHERE barcode IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pharmacy_stock_low
  ON public.pharmacy_stock (pharmacy_id, quantity)
  WHERE quantity <= 10 OR in_stock = false;

-- A2. Table `pharmacy_cash_sessions` (Sessions de caisse & Clôture Z-journalier)
CREATE TABLE IF NOT EXISTS public.pharmacy_cash_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pharmacy_id uuid NOT NULL REFERENCES public.pharmacies(id) ON DELETE CASCADE,
  operator_name text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  opening_float integer NOT NULL DEFAULT 0 CHECK (opening_float >= 0),
  expected_cash integer NOT NULL DEFAULT 0,
  counted_cash integer,
  cash_variance integer,
  total_sales_count integer NOT NULL DEFAULT 0,
  total_gross_fcfa integer NOT NULL DEFAULT 0,
  total_cash_fcfa integer NOT NULL DEFAULT 0,
  total_momo_fcfa integer NOT NULL DEFAULT 0,
  total_om_fcfa integer NOT NULL DEFAULT 0,
  total_card_fcfa integer NOT NULL DEFAULT 0,
  total_insurance_fcfa integer NOT NULL DEFAULT 0,
  z_report_number text UNIQUE,
  notes text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_pharm_cash_sessions_pharm
  ON public.pharmacy_cash_sessions (pharmacy_id, opened_at DESC);

ALTER TABLE public.pharmacy_cash_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pharm_cash_sessions_owner_all" ON public.pharmacy_cash_sessions;
CREATE POLICY "pharm_cash_sessions_owner_all" ON public.pharmacy_cash_sessions
  FOR ALL TO authenticated
  USING (pharmacy_id = (select auth.uid()))
  WITH CHECK (pharmacy_id = (select auth.uid()));

-- A3. Table `pharmacy_sales` (Ventes comptoir POS + Tiers-payant + FEFO)
CREATE TABLE IF NOT EXISTS public.pharmacy_sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_number text UNIQUE NOT NULL,
  pharmacy_id uuid NOT NULL REFERENCES public.pharmacies(id) ON DELETE CASCADE,
  cash_session_id uuid REFERENCES public.pharmacy_cash_sessions(id) ON DELETE SET NULL,
  operator_name text NOT NULL,
  customer_name text,
  patient_code text,
  rx_code text,
  reservation_code text,
  insurer_name text,
  policy_number text,
  pec_number text,
  coverage_rate integer NOT NULL DEFAULT 0 CHECK (coverage_rate BETWEEN 0 AND 100),
  subtotal_fcfa integer NOT NULL CHECK (subtotal_fcfa >= 0),
  discount_fcfa integer NOT NULL DEFAULT 0 CHECK (discount_fcfa >= 0),
  insurance_part_fcfa integer NOT NULL DEFAULT 0 CHECK (insurance_part_fcfa >= 0),
  patient_due_fcfa integer NOT NULL CHECK (patient_due_fcfa >= 0),
  tva_fcfa integer NOT NULL DEFAULT 0 CHECK (tva_fcfa >= 0),
  payment_method text NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'momo', 'om', 'card', 'mixed', 'credit')),
  amount_tendered_fcfa integer NOT NULL DEFAULT 0,
  change_given_fcfa integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'voided')),
  items_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  fefo_allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pharm_sales_pharm_date
  ON public.pharmacy_sales (pharmacy_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pharm_sales_session
  ON public.pharmacy_sales (cash_session_id)
  WHERE cash_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pharm_sales_insurer
  ON public.pharmacy_sales (pharmacy_id, insurer_name, created_at DESC)
  WHERE insurer_name IS NOT NULL;

ALTER TABLE public.pharmacy_sales ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pharm_sales_owner_all" ON public.pharmacy_sales;
CREATE POLICY "pharm_sales_owner_all" ON public.pharmacy_sales
  FOR ALL TO authenticated
  USING (pharmacy_id = (select auth.uid()))
  WITH CHECK (pharmacy_id = (select auth.uid()));

-- A4. Table `pharmacy_stock_movements` (Journal des mouvements de stock)
CREATE TABLE IF NOT EXISTS public.pharmacy_stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pharmacy_id uuid NOT NULL REFERENCES public.pharmacies(id) ON DELETE CASCADE,
  stock_id uuid,
  product_name text NOT NULL,
  batch_no text,
  expiry_date text,
  movement_type text NOT NULL CHECK (movement_type IN ('sale', 'purchase_receipt', 'adjustment_in', 'adjustment_out', 'expiry_loss', 'peer_transfer', 'return')),
  qty_delta integer NOT NULL,
  unit_price integer NOT NULL DEFAULT 0,
  ref_code text,
  operator_name text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pharm_stock_mvt_pharm_date
  ON public.pharmacy_stock_movements (pharmacy_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pharm_stock_mvt_type
  ON public.pharmacy_stock_movements (pharmacy_id, movement_type, created_at DESC);

ALTER TABLE public.pharmacy_stock_movements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pharm_stock_mvt_select" ON public.pharmacy_stock_movements;
CREATE POLICY "pharm_stock_mvt_select" ON public.pharmacy_stock_movements
  FOR SELECT TO authenticated
  USING (pharmacy_id = (select auth.uid()));

DROP POLICY IF EXISTS "pharm_stock_mvt_insert" ON public.pharmacy_stock_movements;
CREATE POLICY "pharm_stock_mvt_insert" ON public.pharmacy_stock_movements
  FOR INSERT TO authenticated
  WITH CHECK (pharmacy_id = (select auth.uid()));

-- A5. Table `pharmacy_narcotics_register` (Ordonnancier réglementaire Stupéfiants — IMMUABLE)
CREATE TABLE IF NOT EXISTS public.pharmacy_narcotics_register (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_number text UNIQUE NOT NULL,
  pharmacy_id uuid NOT NULL REFERENCES public.pharmacies(id) ON DELETE CASCADE,
  sale_id uuid REFERENCES public.pharmacy_sales(id) ON DELETE SET NULL,
  product_name text NOT NULL,
  dci text,
  batch_no text,
  qty_dispensed integer NOT NULL CHECK (qty_dispensed > 0),
  patient_fullname text NOT NULL,
  patient_id_doc text NOT NULL,
  prescriber_name text NOT NULL,
  prescriber_onmc text,
  rx_code text,
  pharmacist_name text NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pharm_narcotics_pharm_date
  ON public.pharmacy_narcotics_register (pharmacy_id, created_at DESC);

ALTER TABLE public.pharmacy_narcotics_register ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pharm_narcotics_select" ON public.pharmacy_narcotics_register;
CREATE POLICY "pharm_narcotics_select" ON public.pharmacy_narcotics_register
  FOR SELECT TO authenticated
  USING (pharmacy_id = (select auth.uid()));

DROP POLICY IF EXISTS "pharm_narcotics_insert" ON public.pharmacy_narcotics_register;
CREATE POLICY "pharm_narcotics_insert" ON public.pharmacy_narcotics_register
  FOR INSERT TO authenticated
  WITH CHECK (pharmacy_id = (select auth.uid()));
-- Aucune policy UPDATE ni DELETE : registre réglementaire infalsifiable

-- A6. RPC : Ouvrir (ou récupérer) une session caisse
CREATE OR REPLACE FUNCTION public.pharmacy_open_cash_session(
  p_operator_name text,
  p_opening_float integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_op text := left(trim(coalesce(p_operator_name, 'Titulaire')), 120);
  v_float integer := greatest(coalesce(p_opening_float, 0), 0);
  v_existing public.pharmacy_cash_sessions%ROWTYPE;
  v_created public.pharmacy_cash_sessions%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.pharmacies WHERE id = v_uid) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification pharmacie requise.');
  END IF;

  SELECT * INTO v_existing
  FROM public.pharmacy_cash_sessions
  WHERE pharmacy_id = v_uid AND status = 'open'
  ORDER BY opened_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'reused', true, 'session', row_to_json(v_existing));
  END IF;

  INSERT INTO public.pharmacy_cash_sessions (
    pharmacy_id, operator_name, status, opening_float, expected_cash
  ) VALUES (
    v_uid, CASE WHEN v_op = '' THEN 'Titulaire' ELSE v_op END, 'open', v_float, v_float
  )
  RETURNING * INTO v_created;

  RETURN jsonb_build_object('ok', true, 'reused', false, 'session', row_to_json(v_created));
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_open_cash_session(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_open_cash_session(text, integer) TO authenticated, service_role;

-- A7. RPC : Clôture Z-journalier de caisse
CREATE OR REPLACE FUNCTION public.pharmacy_close_cash_session(
  p_session_id uuid,
  p_counted_cash integer,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_sess public.pharmacy_cash_sessions%ROWTYPE;
  v_cnt integer := 0;
  v_gross integer := 0;
  v_cash integer := 0;
  v_momo integer := 0;
  v_om integer := 0;
  v_card integer := 0;
  v_ins integer := 0;
  v_expected integer := 0;
  v_counted integer := greatest(coalesce(p_counted_cash, 0), 0);
  v_z_num text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification pharmacie requise.');
  END IF;

  SELECT * INTO v_sess
  FROM public.pharmacy_cash_sessions
  WHERE id = p_session_id AND pharmacy_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Session de caisse introuvable.');
  END IF;

  IF v_sess.status = 'closed' THEN
    RETURN jsonb_build_object('ok', true, 'already_closed', true, 'session', row_to_json(v_sess));
  END IF;

  SELECT
    count(*)::integer,
    coalesce(sum(subtotal_fcfa - discount_fcfa), 0)::integer,
    coalesce(sum(CASE WHEN payment_method = 'cash' THEN patient_due_fcfa ELSE 0 END), 0)::integer,
    coalesce(sum(CASE WHEN payment_method = 'momo' THEN patient_due_fcfa ELSE 0 END), 0)::integer,
    coalesce(sum(CASE WHEN payment_method = 'om' THEN patient_due_fcfa ELSE 0 END), 0)::integer,
    coalesce(sum(CASE WHEN payment_method IN ('card', 'mixed') THEN patient_due_fcfa ELSE 0 END), 0)::integer,
    coalesce(sum(insurance_part_fcfa), 0)::integer
  INTO v_cnt, v_gross, v_cash, v_momo, v_om, v_card, v_ins
  FROM public.pharmacy_sales
  WHERE cash_session_id = v_sess.id
    AND pharmacy_id = v_uid
    AND status = 'completed';

  v_expected := v_sess.opening_float + v_cash;
  v_z_num := 'Z-' || to_char(now(), 'YYYYMMDD') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  UPDATE public.pharmacy_cash_sessions
  SET status = 'closed',
      closed_at = now(),
      total_sales_count = v_cnt,
      total_gross_fcfa = v_gross,
      total_cash_fcfa = v_cash,
      total_momo_fcfa = v_momo,
      total_om_fcfa = v_om,
      total_card_fcfa = v_card,
      total_insurance_fcfa = v_ins,
      expected_cash = v_expected,
      counted_cash = v_counted,
      cash_variance = v_counted - v_expected,
      z_report_number = v_z_num,
      notes = left(trim(coalesce(p_notes, '')), 500)
  WHERE id = v_sess.id
  RETURNING * INTO v_sess;

  RETURN jsonb_build_object('ok', true, 'session', row_to_json(v_sess));
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_close_cash_session(uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_close_cash_session(uuid, integer, text) TO authenticated, service_role;

-- A8. RPC : Enregistrer une vente comptoir POS + Déduction Stock & Lots FEFO + Ordonnancier
CREATE OR REPLACE FUNCTION public.pharmacy_record_pos_sale(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_pharm record;
  v_items jsonb := coalesce(p_payload->'items', '[]'::jsonb);
  v_item jsonb;
  v_op text := left(trim(coalesce(p_payload->>'operator_name', 'Comptoir')), 120);
  v_cust text := nullif(left(trim(coalesce(p_payload->>'customer_name', '')), 120), '');
  v_pat_code text := nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), '');
  v_rx_code text := nullif(upper(trim(coalesce(p_payload->>'rx_code', ''))), '');
  v_res_code text := nullif(upper(trim(coalesce(p_payload->>'reservation_code', ''))), '');
  v_insurer text := nullif(left(trim(coalesce(p_payload->>'insurer_name', '')), 120), '');
  v_policy text := nullif(left(trim(coalesce(p_payload->>'policy_number', '')), 80), '');
  v_pec text := nullif(left(trim(coalesce(p_payload->>'pec_number', '')), 80), '');
  v_cov integer := least(greatest(coalesce((p_payload->>'coverage_rate')::integer, 0), 0), 100);
  v_disc integer := greatest(coalesce((p_payload->>'discount_fcfa')::integer, 0), 0);
  v_pay_method text := lower(trim(coalesce(p_payload->>'payment_method', 'cash')));
  v_tendered integer := greatest(coalesce((p_payload->>'amount_tendered_fcfa')::integer, 0), 0);
  v_notes text := nullif(left(trim(coalesce(p_payload->>'notes', '')), 400), '');
  v_narc_doc text := nullif(left(trim(coalesce(p_payload->>'patient_id_doc', '')), 80), '');
  v_narc_presc text := nullif(left(trim(coalesce(p_payload->>'prescriber_name', '')), 120), '');
  v_narc_onmc text := nullif(left(trim(coalesce(p_payload->>'prescriber_onmc', '')), 60), '');
  v_sess_id uuid := NULL;
  v_sale_num text;
  v_sale public.pharmacy_sales%ROWTYPE;
  v_subtotal integer := 0;
  v_tva_total integer := 0;
  v_net integer := 0;
  v_ins_part integer := 0;
  v_pat_due integer := 0;
  v_change integer := 0;
  v_norm_items jsonb := '[]'::jsonb;
  v_fefo jsonb := '[]'::jsonb;
  v_narc_entries jsonb := '[]'::jsonb;
  v_qty integer;
  v_price integer;
  v_line_total integer;
  v_pname text;
  v_pkey text;
  v_stock_rec record;
  v_batch record;
  v_rem integer;
  v_take integer;
  v_first_batch text;
  v_is_ctrl boolean;
  v_tva_rate numeric;
  v_entry_num text;
  v_narc_row public.pharmacy_narcotics_register%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification pharmacie requise.');
  END IF;

  SELECT id, name, city INTO v_pharm FROM public.pharmacies WHERE id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Profil officine introuvable.');
  END IF;

  IF jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Le panier de vente est vide.');
  END IF;

  IF v_pay_method NOT IN ('cash', 'momo', 'om', 'card', 'mixed', 'credit') THEN
    v_pay_method := 'cash';
  END IF;

  IF v_insurer IS NULL THEN
    v_cov := 0;
  END IF;

  -- Rattacher ou ouvrir automatiquement une session caisse si existante
  SELECT id INTO v_sess_id
  FROM public.pharmacy_cash_sessions
  WHERE pharmacy_id = v_uid AND status = 'open'
  ORDER BY opened_at DESC
  LIMIT 1;

  v_sale_num := 'VNT-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  -- 1ère passe : validation + calcul prix/TVA + vérification stupéfiants
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    v_pname := left(trim(coalesce(v_item->>'product_name', v_item->>'name', '')), 160);
    v_qty := greatest(coalesce((v_item->>'qty')::integer, 1), 1);
    v_price := greatest(coalesce((v_item->>'unit_price')::integer, 0), 0);
    v_is_ctrl := coalesce((v_item->>'is_controlled')::boolean, false);
    v_tva_rate := coalesce((v_item->>'tva_rate')::numeric, 0);

    IF v_pname = '' THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Nom de produit manquant dans le panier.');
    END IF;

    v_pkey := lower(regexp_replace(v_pname, '\s+', ' ', 'g'));
    SELECT id, product_name, unit_price, quantity, is_controlled, tva_rate, dci
    INTO v_stock_rec
    FROM public.pharmacy_stock
    WHERE pharmacy_id = v_uid
      AND (
        (coalesce(v_item->>'stock_id', '') <> '' AND id::text = v_item->>'stock_id')
        OR lower(product_name) = v_pkey
        OR lower(coalesce(product_key, '')) = v_pkey
      )
    LIMIT 1;

    IF FOUND THEN
      IF v_price = 0 AND coalesce(v_stock_rec.unit_price, 0) > 0 THEN
        v_price := v_stock_rec.unit_price;
      END IF;
      v_is_ctrl := v_is_ctrl OR coalesce(v_stock_rec.is_controlled, false);
      IF v_tva_rate = 0 THEN
        v_tva_rate := coalesce(v_stock_rec.tva_rate, 0);
      END IF;
    END IF;

    IF v_is_ctrl AND (v_cust IS NULL OR v_narc_doc IS NULL OR v_narc_presc IS NULL) THEN
      RETURN jsonb_build_object(
        'ok', false,
        'code', 'NARCOTIC_INFO_REQUIRED',
        'error', 'Produit contrôlé/stupéfiant (« ' || v_pname || ' ») : identité patient, n° CNI/Passeport et nom du médecin prescripteur obligatoires pour l''ordonnancier réglementaire.'
      );
    END IF;

    v_line_total := v_qty * v_price;
    v_subtotal := v_subtotal + v_line_total;
    IF v_tva_rate > 0 THEN
      v_tva_total := v_tva_total + round(v_line_total * (v_tva_rate / (100 + v_tva_rate)))::integer;
    END IF;

    v_norm_items := v_norm_items || jsonb_build_array(jsonb_build_object(
      'stock_id', CASE WHEN FOUND THEN v_stock_rec.id::text ELSE NULL END,
      'product_name', v_pname,
      'dci', CASE WHEN FOUND THEN coalesce(v_stock_rec.dci, '') ELSE coalesce(v_item->>'dci', '') END,
      'qty', v_qty,
      'unit_price', v_price,
      'line_total', v_line_total,
      'is_controlled', v_is_ctrl,
      'tva_rate', v_tva_rate
    ));
  END LOOP;

  v_disc := least(v_disc, v_subtotal);
  v_net := greatest(v_subtotal - v_disc, 0);
  v_ins_part := CASE WHEN v_insurer IS NOT NULL AND v_cov > 0 THEN round((v_net::numeric * v_cov) / 100.0)::integer ELSE 0 END;
  v_pat_due := greatest(v_net - v_ins_part, 0);
  IF v_tendered = 0 THEN v_tendered := v_pat_due; END IF;
  v_change := CASE WHEN v_pay_method = 'cash' THEN greatest(v_tendered - v_pat_due, 0) ELSE 0 END;

  INSERT INTO public.pharmacy_sales (
    sale_number, pharmacy_id, cash_session_id, operator_name, customer_name,
    patient_code, rx_code, reservation_code, insurer_name, policy_number, pec_number,
    coverage_rate, subtotal_fcfa, discount_fcfa, insurance_part_fcfa, patient_due_fcfa,
    tva_fcfa, payment_method, amount_tendered_fcfa, change_given_fcfa,
    status, items_json, fefo_allocations, notes
  ) VALUES (
    v_sale_num, v_uid, v_sess_id, v_op, v_cust,
    v_pat_code, v_rx_code, v_res_code, v_insurer, v_policy, v_pec,
    v_cov, v_subtotal, v_disc, v_ins_part, v_pat_due,
    v_tva_total, v_pay_method, v_tendered, v_change,
    'completed', v_norm_items, '[]'::jsonb, v_notes
  )
  RETURNING * INTO v_sale;

  -- 2ème passe : Déduction Stock + Déduction FEFO par lot + Journal mouvements + Ordonnancier
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_norm_items) LOOP
    v_pname := v_item->>'product_name';
    v_qty := (v_item->>'qty')::integer;
    v_price := (v_item->>'unit_price')::integer;
    v_is_ctrl := coalesce((v_item->>'is_controlled')::boolean, false);
    v_first_batch := NULL;

    -- 2a. Déduction stock principal
    IF coalesce(v_item->>'stock_id', '') <> '' THEN
      UPDATE public.pharmacy_stock
      SET quantity = greatest(coalesce(quantity, 0) - v_qty, 0),
          in_stock = (greatest(coalesce(quantity, 0) - v_qty, 0) > 0),
          updated_at = now()
      WHERE id = (v_item->>'stock_id')::uuid AND pharmacy_id = v_uid;
    END IF;

    -- 2b. Déduction FEFO automatique (premier périmé = premier sorti) sur `pharmacy_expiry_batches`
    v_rem := v_qty;
    FOR v_batch IN
      SELECT id, batch_no, expiry_date, qty
      FROM public.pharmacy_expiry_batches
      WHERE pharmacy_id = v_uid::text
        AND lower(product) = lower(v_pname)
        AND coalesce(qty, 0) > 0
      ORDER BY NULLIF(expiry_date, '') ASC NULLS LAST, created_at ASC
    LOOP
      EXIT WHEN v_rem <= 0;
      v_take := least(v_rem, v_batch.qty);
      UPDATE public.pharmacy_expiry_batches
      SET qty = greatest(qty - v_take, 0)
      WHERE id = v_batch.id;

      IF v_first_batch IS NULL THEN
        v_first_batch := v_batch.batch_no;
      END IF;

      v_fefo := v_fefo || jsonb_build_array(jsonb_build_object(
        'product_name', v_pname,
        'batch_id', v_batch.id,
        'batch_no', coalesce(v_batch.batch_no, 'LOT'),
        'expiry_date', coalesce(v_batch.expiry_date, ''),
        'qty_taken', v_take
      ));

      INSERT INTO public.pharmacy_stock_movements (
        pharmacy_id, stock_id, product_name, batch_no, expiry_date,
        movement_type, qty_delta, unit_price, ref_code, operator_name, notes
      ) VALUES (
        v_uid,
        CASE WHEN coalesce(v_item->>'stock_id', '') <> '' THEN (v_item->>'stock_id')::uuid ELSE NULL END,
        v_pname, v_batch.batch_no, v_batch.expiry_date,
        'sale', -v_take, v_price, v_sale_num, v_op, 'Sortie FEFO POS'
      );

      v_rem := v_rem - v_take;
    END LOOP;

    -- Si le stock n'avait pas encore de lot enregistré, tracer quand même le mouvement global
    IF v_rem > 0 THEN
      INSERT INTO public.pharmacy_stock_movements (
        pharmacy_id, stock_id, product_name, batch_no, expiry_date,
        movement_type, qty_delta, unit_price, ref_code, operator_name, notes
      ) VALUES (
        v_uid,
        CASE WHEN coalesce(v_item->>'stock_id', '') <> '' THEN (v_item->>'stock_id')::uuid ELSE NULL END,
        v_pname, NULL, NULL,
        'sale', -v_rem, v_price, v_sale_num, v_op, 'Sortie comptoir POS'
      );
    END IF;

    -- 2c. Inscription obligatoire à l'Ordonnancier Stupéfiants si produit contrôlé
    IF v_is_ctrl THEN
      v_entry_num := 'STUP-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));
      INSERT INTO public.pharmacy_narcotics_register (
        entry_number, pharmacy_id, sale_id, product_name, dci, batch_no, qty_dispensed,
        patient_fullname, patient_id_doc, prescriber_name, prescriber_onmc, rx_code,
        pharmacist_name, notes
      ) VALUES (
        v_entry_num, v_uid, v_sale.id, v_pname, nullif(v_item->>'dci', ''), v_first_batch, v_qty,
        v_cust, v_narc_doc, v_narc_presc, v_narc_onmc, v_rx_code,
        v_op, v_notes
      )
      RETURNING * INTO v_narc_row;
      v_narc_entries := v_narc_entries || jsonb_build_array(row_to_json(v_narc_row));
    END IF;
  END LOOP;

  -- Mettre à jour les allocations FEFO sur la vente
  UPDATE public.pharmacy_sales
  SET fefo_allocations = v_fefo
  WHERE id = v_sale.id
  RETURNING * INTO v_sale;

  -- Mettre à jour les compteurs temps réel de la session caisse ouverte si présente
  IF v_sess_id IS NOT NULL THEN
    UPDATE public.pharmacy_cash_sessions
    SET total_sales_count = total_sales_count + 1,
        total_gross_fcfa = total_gross_fcfa + v_net,
        total_cash_fcfa = total_cash_fcfa + CASE WHEN v_pay_method = 'cash' THEN v_pat_due ELSE 0 END,
        total_momo_fcfa = total_momo_fcfa + CASE WHEN v_pay_method = 'momo' THEN v_pat_due ELSE 0 END,
        total_om_fcfa = total_om_fcfa + CASE WHEN v_pay_method = 'om' THEN v_pat_due ELSE 0 END,
        total_card_fcfa = total_card_fcfa + CASE WHEN v_pay_method IN ('card', 'mixed') THEN v_pat_due ELSE 0 END,
        total_insurance_fcfa = total_insurance_fcfa + v_ins_part,
        expected_cash = opening_float + total_cash_fcfa + CASE WHEN v_pay_method = 'cash' THEN v_pat_due ELSE 0 END
    WHERE id = v_sess_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'sale', row_to_json(v_sale),
    'fefo_allocations', v_fefo,
    'narcotics_entries', v_narc_entries
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_record_pos_sale(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_record_pos_sale(jsonb) TO authenticated, service_role;

-- A9. RPC : Calcul automatique des suggestions de réapprovisionnement + meilleur grossiste B2B
CREATE OR REPLACE FUNCTION public.pharmacy_get_replenishment_suggestions(
  p_days integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_days integer := least(greatest(coalesce(p_days, 30), 7), 90);
  v_res jsonb;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.pharmacies WHERE id = v_uid) THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(s) ORDER BY s.priority_score DESC, s.current_qty ASC), '[]'::jsonb)
  INTO v_res
  FROM (
    SELECT
      ps.id AS stock_id,
      ps.product_name,
      coalesce(ps.dci, '') AS dci,
      coalesce(ps.quantity, 0) AS current_qty,
      coalesce(ps.min_threshold, 5) AS min_threshold,
      coalesce(ps.unit_price, 0) AS retail_price,
      coalesce(mv.sold_period, 0)::integer AS sold_period,
      round(coalesce(mv.sold_period, 0)::numeric / v_days, 2) AS avg_daily_sales,
      greatest(
        coalesce(ps.min_threshold, 5) * 2 - coalesce(ps.quantity, 0),
        ceil((coalesce(mv.sold_period, 0)::numeric / v_days) * 14)::integer - coalesce(ps.quantity, 0),
        5
      )::integer AS suggested_qty,
      CASE
        WHEN coalesce(ps.quantity, 0) = 0 OR ps.in_stock = false THEN 100
        WHEN coalesce(ps.quantity, 0) <= greatest(coalesce(ps.min_threshold, 5) / 2, 1) THEN 75
        ELSE 40
      END AS priority_score,
      best_wh.catalog_item_id,
      best_wh.wholesaler_id,
      best_wh.wholesaler_name,
      best_wh.wholesale_price,
      best_wh.product_name AS catalog_product_name
    FROM public.pharmacy_stock ps
    LEFT JOIN LATERAL (
      SELECT coalesce(sum(abs(m.qty_delta)), 0) AS sold_period
      FROM public.pharmacy_stock_movements m
      WHERE m.pharmacy_id = v_uid
        AND m.movement_type = 'sale'
        AND lower(m.product_name) = lower(ps.product_name)
        AND m.created_at >= now() - make_interval(days => v_days)
    ) mv ON true
    LEFT JOIN LATERAL (
      SELECT
        wc.id AS catalog_item_id,
        wc.wholesaler_id,
        w.company_name AS wholesaler_name,
        coalesce(wc.wholesale_price, wc.pharmacy_price, 0) AS wholesale_price,
        wc.product_name
      FROM public.wholesaler_catalog wc
      JOIN public.wholesalers w ON w.id = wc.wholesaler_id
      WHERE wc.in_stock = true
        AND (
          lower(wc.product_name) = lower(ps.product_name)
          OR (coalesce(ps.product_key, '') <> '' AND lower(coalesce(wc.product_key, '')) = lower(ps.product_key))
          OR lower(wc.product_name) LIKE '%' || lower(left(ps.product_name, 14)) || '%'
        )
      ORDER BY coalesce(wc.wholesale_price, wc.pharmacy_price, 9999999) ASC
      LIMIT 1
    ) best_wh ON true
    WHERE ps.pharmacy_id = v_uid
      AND (
        ps.in_stock = false
        OR coalesce(ps.quantity, 0) <= coalesce(ps.min_threshold, 5)
        OR coalesce(mv.sold_period, 0) > coalesce(ps.quantity, 0) * 2
      )
    LIMIT 100
  ) s;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_replenishment_suggestions(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_replenishment_suggestions(integer) TO authenticated, service_role;

-- A10. RPC : Bordereau Mensuel Tiers-Payant (CNPS / Assurances)
CREATE OR REPLACE FUNCTION public.pharmacy_get_third_party_bordereau(
  p_insurer text DEFAULT NULL,
  p_month text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_month text := coalesce(nullif(trim(coalesce(p_month, '')), ''), to_char(now(), 'YYYY-MM'));
  v_ins text := nullif(trim(coalesce(p_insurer, '')), '');
  v_rows jsonb;
  v_total_ins integer := 0;
  v_total_pat integer := 0;
  v_cnt integer := 0;
BEGIN
  IF v_uid IS NULL OR NOT EXISTS (SELECT 1 FROM public.pharmacies WHERE id = v_uid) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification pharmacie requise.');
  END IF;

  SELECT
    count(*)::integer,
    coalesce(sum(insurance_part_fcfa), 0)::integer,
    coalesce(sum(patient_due_fcfa), 0)::integer,
    coalesce(jsonb_agg(jsonb_build_object(
      'id', id,
      'sale_number', sale_number,
      'created_at', created_at,
      'customer_name', coalesce(customer_name, 'Patient assuré'),
      'insurer_name', insurer_name,
      'policy_number', coalesce(policy_number, ''),
      'pec_number', coalesce(pec_number, ''),
      'coverage_rate', coverage_rate,
      'subtotal_fcfa', subtotal_fcfa,
      'insurance_part_fcfa', insurance_part_fcfa,
      'patient_due_fcfa', patient_due_fcfa,
      'rx_code', coalesce(rx_code, '')
    ) ORDER BY created_at DESC), '[]'::jsonb)
  INTO v_cnt, v_total_ins, v_total_pat, v_rows
  FROM public.pharmacy_sales
  WHERE pharmacy_id = v_uid
    AND status = 'completed'
    AND insurer_name IS NOT NULL
    AND insurance_part_fcfa > 0
    AND to_char(created_at AT TIME ZONE 'Africa/Douala', 'YYYY-MM') = v_month
    AND (v_ins IS NULL OR lower(insurer_name) = lower(v_ins));

  RETURN jsonb_build_object(
    'ok', true,
    'month', v_month,
    'insurer', coalesce(v_ins, 'Tous assureurs'),
    'count', v_cnt,
    'total_insurance_fcfa', v_total_ins,
    'total_patient_fcfa', v_total_pat,
    'rows', v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pharmacy_get_third_party_bordereau(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pharmacy_get_third_party_bordereau(text, text) TO authenticated, service_role;


-- ============================================================================
-- PARTIE B : SIL LABORATOIRE COMPLET (PRÉLÈVEMENTS, CODE-BARRES, DOUBLE VALIDATION, FACTURATION)
-- ============================================================================

-- B1. Enrichissement de `lab_analysis_orders` (Validation 2 niveaux + QR vérification)
ALTER TABLE public.lab_analysis_orders
  ADD COLUMN IF NOT EXISTS specimen_code text,
  ADD COLUMN IF NOT EXISTS patient_sex text CHECK (patient_sex IS NULL OR patient_sex IN ('M', 'F', 'U')),
  ADD COLUMN IF NOT EXISTS patient_age integer,
  ADD COLUMN IF NOT EXISTS validation_stage text NOT NULL DEFAULT 'draft' CHECK (validation_stage IN ('draft', 'tech_validated', 'bio_validated', 'published')),
  ADD COLUMN IF NOT EXISTS tech_validator_name text,
  ADD COLUMN IF NOT EXISTS tech_validated_at timestamptz,
  ADD COLUMN IF NOT EXISTS bio_validator_name text,
  ADD COLUMN IF NOT EXISTS bio_validated_at timestamptz,
  ADD COLUMN IF NOT EXISTS verification_code text;

UPDATE public.lab_analysis_orders
SET validation_stage = 'published'
WHERE status = 'published' AND validation_stage = 'draft';

CREATE INDEX IF NOT EXISTS idx_lab_orders_stage
  ON public.lab_analysis_orders (facility_user_id, validation_stage, created_at DESC);

-- B2. Table `lab_specimens` (Dossiers Prélèvements & Tubes Code-Barres ECH-*)
CREATE TABLE IF NOT EXISTS public.lab_specimens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  specimen_code text UNIQUE NOT NULL,
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  lab_order_id uuid REFERENCES public.lab_analysis_orders(id) ON DELETE SET NULL,
  exam_order_id uuid,
  patient_name text NOT NULL,
  patient_code text,
  patient_phone text,
  patient_sex text NOT NULL DEFAULT 'U' CHECK (patient_sex IN ('M', 'F', 'U')),
  patient_age integer,
  requested_exams text NOT NULL,
  tube_type text NOT NULL DEFAULT 'EDTA (Mauve)',
  tube_count integer NOT NULL DEFAULT 1 CHECK (tube_count BETWEEN 1 AND 20),
  fasting_respected boolean NOT NULL DEFAULT true,
  collection_mode text NOT NULL DEFAULT 'on_site' CHECK (collection_mode IN ('on_site', 'home_sampling')),
  collector_name text,
  status text NOT NULL DEFAULT 'collected' CHECK (status IN ('registered', 'collected', 'received_bench', 'in_analysis', 'archived', 'rejected')),
  rejection_reason text,
  collected_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lab_specimens_fac_date
  ON public.lab_specimens (facility_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_lab_specimens_code
  ON public.lab_specimens (specimen_code);

ALTER TABLE public.lab_specimens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "lab_specimens_owner_all" ON public.lab_specimens;
CREATE POLICY "lab_specimens_owner_all" ON public.lab_specimens
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- B3. Table `lab_invoices` (Facturation & Reçus Patients Laboratoire)
CREATE TABLE IF NOT EXISTS public.lab_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text UNIQUE NOT NULL,
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  specimen_code text,
  lab_order_id uuid REFERENCES public.lab_analysis_orders(id) ON DELETE SET NULL,
  patient_name text NOT NULL,
  patient_code text,
  patient_phone text,
  insurer_name text,
  pec_number text,
  coverage_rate integer NOT NULL DEFAULT 0 CHECK (coverage_rate BETWEEN 0 AND 100),
  items_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  subtotal_fcfa integer NOT NULL CHECK (subtotal_fcfa >= 0),
  insurance_part_fcfa integer NOT NULL DEFAULT 0 CHECK (insurance_part_fcfa >= 0),
  patient_due_fcfa integer NOT NULL CHECK (patient_due_fcfa >= 0),
  paid_fcfa integer NOT NULL DEFAULT 0 CHECK (paid_fcfa >= 0),
  payment_method text NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'momo', 'om', 'card', 'insurance_only')),
  payment_status text NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('unpaid', 'partial', 'paid', 'refunded')),
  cashier_name text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lab_invoices_fac_date
  ON public.lab_invoices (facility_user_id, created_at DESC);

ALTER TABLE public.lab_invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "lab_invoices_owner_all" ON public.lab_invoices;
CREATE POLICY "lab_invoices_owner_all" ON public.lab_invoices
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- B4. RPC : Enregistrer un prélèvement + code-barres échantillon ECH-2026-XXXXXX
CREATE OR REPLACE FUNCTION public.lab_register_specimen(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_fac record;
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 140);
  v_exams text := left(trim(coalesce(p_payload->>'requested_exams', '')), 400);
  v_sex text := upper(trim(coalesce(p_payload->>'patient_sex', 'U')));
  v_mode text := lower(trim(coalesce(p_payload->>'collection_mode', 'on_site')));
  v_code text;
  v_spec public.lab_specimens%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT id, name INTO v_fac FROM public.health_facilities WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Établissement introuvable.');
  END IF;

  IF v_pat_name = '' OR v_exams = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Nom du patient et examens demandés requis.');
  END IF;

  IF v_sex NOT IN ('M', 'F', 'U') THEN v_sex := 'U'; END IF;
  IF v_mode NOT IN ('on_site', 'home_sampling') THEN v_mode := 'on_site'; END IF;

  v_code := 'ECH-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  INSERT INTO public.lab_specimens (
    specimen_code, facility_id, facility_user_id, exam_order_id,
    patient_name, patient_code, patient_phone, patient_sex, patient_age,
    requested_exams, tube_type, tube_count, fasting_respected,
    collection_mode, collector_name, status, notes
  ) VALUES (
    v_code, v_fac.id, v_uid,
    CASE WHEN coalesce(p_payload->>'exam_order_id', '') ~ '^[0-9a-fA-F\-]{36}$' THEN (p_payload->>'exam_order_id')::uuid ELSE NULL END,
    v_pat_name,
    nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), ''),
    nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 30), ''),
    v_sex,
    CASE WHEN coalesce(p_payload->>'patient_age', '') ~ '^\d{1,3}$' THEN (p_payload->>'patient_age')::integer ELSE NULL END,
    v_exams,
    left(trim(coalesce(p_payload->>'tube_type', 'EDTA (Mauve)')), 60),
    least(greatest(coalesce((p_payload->>'tube_count')::integer, 1), 1), 20),
    coalesce((p_payload->>'fasting_respected')::boolean, true),
    v_mode,
    left(trim(coalesce(p_payload->>'collector_name', 'Préleveur Labo')), 120),
    'collected',
    nullif(left(trim(coalesce(p_payload->>'notes', '')), 400), '')
  )
  RETURNING * INTO v_spec;

  RETURN jsonb_build_object('ok', true, 'specimen', row_to_json(v_spec));
END;
$$;

REVOKE ALL ON FUNCTION public.lab_register_specimen(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lab_register_specimen(jsonb) TO authenticated, service_role;

-- B5. RPC : Avancer le statut pré-analytique d'un échantillon
CREATE OR REPLACE FUNCTION public.lab_update_specimen_status(
  p_specimen_id uuid,
  p_status text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_st text := lower(trim(coalesce(p_status, '')));
  v_spec public.lab_specimens%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification requise.');
  END IF;
  IF v_st NOT IN ('registered', 'collected', 'received_bench', 'in_analysis', 'archived', 'rejected') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Statut prélèvement invalide.');
  END IF;

  UPDATE public.lab_specimens
  SET status = v_st,
      received_at = CASE WHEN v_st IN ('received_bench', 'in_analysis') AND received_at IS NULL THEN now() ELSE received_at END,
      rejection_reason = CASE WHEN v_st = 'rejected' THEN left(trim(coalesce(p_reason, 'Échantillon non conforme')), 300) ELSE rejection_reason END
  WHERE id = p_specimen_id AND facility_user_id = v_uid
  RETURNING * INTO v_spec;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Échantillon introuvable.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'specimen', row_to_json(v_spec));
END;
$$;

REVOKE ALL ON FUNCTION public.lab_update_specimen_status(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lab_update_specimen_status(uuid, text, text) TO authenticated, service_role;

-- B6. RPC : Double Validation Paillasse (Niveau 1 Technicien → Niveau 2 Biologiste + Publication DMP)
CREATE OR REPLACE FUNCTION public.lab_validate_stage(
  p_order_id uuid,
  p_stage text,
  p_validator_name text,
  p_conclusion text DEFAULT NULL,
  p_parameters jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_stage text := lower(trim(coalesce(p_stage, '')));
  v_val_name text := left(trim(coalesce(p_validator_name, '')), 120);
  v_fac record;
  v_ord public.lab_analysis_orders%ROWTYPE;
  v_now timestamptz := now();
  v_ver_code text;
  v_params jsonb;
  v_has_crit boolean := false;
  v_pub_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  IF v_stage NOT IN ('tech_validated', 'bio_validated', 'published') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Niveau de validation invalide (tech_validated, bio_validated ou published).');
  END IF;

  IF v_val_name = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Le nom du technicien ou biologiste validateur est requis.');
  END IF;

  SELECT id, name, facility_type, verification_status INTO v_fac
  FROM public.health_facilities
  WHERE user_id = v_uid
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Établissement introuvable.');
  END IF;

  SELECT * INTO v_ord
  FROM public.lab_analysis_orders
  WHERE id = p_order_id AND facility_user_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Dossier d''analyse introuvable.');
  END IF;

  v_params := CASE WHEN p_parameters IS NOT NULL AND jsonb_typeof(p_parameters) = 'array' THEN p_parameters ELSE coalesce(v_ord.parameters_json, '[]'::jsonb) END;
  SELECT EXISTS(
    SELECT 1 FROM jsonb_array_elements(v_params) elem
    WHERE lower(coalesce(elem->>'flag', '')) = 'critical'
  ) INTO v_has_crit;

  IF v_stage = 'tech_validated' THEN
    UPDATE public.lab_analysis_orders
    SET validation_stage = 'tech_validated',
        tech_validator_name = v_val_name,
        tech_validated_at = v_now,
        parameters_json = v_params,
        conclusion = coalesce(nullif(trim(coalesce(p_conclusion, '')), ''), conclusion),
        has_critical_flag = v_has_crit,
        updated_at = v_now
    WHERE id = v_ord.id
    RETURNING * INTO v_ord;

    RETURN jsonb_build_object('ok', true, 'stage', 'tech_validated', 'order', row_to_json(v_ord));
  END IF;

  -- Niveau 2 : Validation Biologique (et publication optionnelle au DMP + médecin prescripteur)
  IF v_stage = 'published' AND coalesce(v_fac.verification_status, 'pending') <> 'verified' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Agrément MINSANTE vérifié requis pour publier un résultat au patient.');
  END IF;

  v_ver_code := coalesce(
    v_ord.verification_code,
    'VER-' || upper(substr(encode(extensions.digest(v_ord.id::text || '::' || v_ord.order_code || '::' || v_now::text, 'sha256'), 'hex'), 1, 10))
  );

  UPDATE public.lab_analysis_orders
  SET validation_stage = v_stage,
      bio_validator_name = v_val_name,
      bio_validated_at = v_now,
      validator_name = v_val_name,
      verification_code = v_ver_code,
      parameters_json = v_params,
      conclusion = coalesce(nullif(trim(coalesce(p_conclusion, '')), ''), conclusion),
      has_critical_flag = v_has_crit,
      updated_at = v_now
  WHERE id = v_ord.id
  RETURNING * INTO v_ord;

  IF v_stage = 'published' THEN
    -- Déclencher la publication complète DMP + retour médecin via `facility_publish_lab_result`
    SELECT public.facility_publish_lab_result(jsonb_build_object(
      'order_code', v_ord.order_code,
      'patient_code', v_ord.patient_code,
      'patient_name', v_ord.patient_name,
      'patient_phone', v_ord.patient_phone,
      'exam_category', v_ord.exam_category,
      'exam_name', v_ord.exam_name,
      'exam_order_id', v_ord.exam_order_id,
      'status', 'published',
      'parameters', v_params,
      'conclusion', v_ord.conclusion,
      'validator_name', v_val_name,
      'source_system', coalesce(v_ord.source_system, 'SIL_WEB'),
      'integrity_hash', coalesce(v_ord.integrity_hash, encode(extensions.digest(v_ord.id::text || v_ver_code, 'sha256'), 'hex'))
    )) INTO v_pub_res;

    -- Archiver l'échantillon lié si existant
    IF v_ord.specimen_code IS NOT NULL THEN
      UPDATE public.lab_specimens
      SET status = 'archived'
      WHERE specimen_code = v_ord.specimen_code AND facility_user_id = v_uid;
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'stage', 'published',
      'verification_code', v_ver_code,
      'order', row_to_json(v_ord),
      'publish_result', v_pub_res
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'stage', 'bio_validated',
    'verification_code', v_ver_code,
    'order', row_to_json(v_ord)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.lab_validate_stage(uuid, text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lab_validate_stage(uuid, text, text, text, jsonb) TO authenticated, service_role;

-- B7. RPC : Facturation & Reçus Patients Laboratoire
CREATE OR REPLACE FUNCTION public.lab_create_invoice(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_fac record;
  v_items jsonb := coalesce(p_payload->'items', '[]'::jsonb);
  v_item jsonb;
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 140);
  v_insurer text := nullif(left(trim(coalesce(p_payload->>'insurer_name', '')), 120), '');
  v_cov integer := least(greatest(coalesce((p_payload->>'coverage_rate')::integer, 0), 0), 100);
  v_pay_method text := lower(trim(coalesce(p_payload->>'payment_method', 'cash')));
  v_subtotal integer := 0;
  v_ins_part integer := 0;
  v_pat_due integer := 0;
  v_paid integer := 0;
  v_pay_status text := 'paid';
  v_norm_items jsonb := '[]'::jsonb;
  v_inv_num text;
  v_inv public.lab_invoices%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT id, name INTO v_fac FROM public.health_facilities WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Établissement introuvable.');
  END IF;

  IF v_pat_name = '' OR jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Nom du patient et au moins un acte/examen requis.');
  END IF;

  IF v_pay_method NOT IN ('cash', 'momo', 'om', 'card', 'insurance_only') THEN
    v_pay_method := 'cash';
  END IF;
  IF v_insurer IS NULL THEN v_cov := 0; END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
    v_subtotal := v_subtotal + greatest(coalesce((v_item->>'qty')::integer, 1), 1) * greatest(coalesce((v_item->>'unit_price')::integer, 0), 0);
    v_norm_items := v_norm_items || jsonb_build_array(jsonb_build_object(
      'name', left(trim(coalesce(v_item->>'name', 'Examen')), 160),
      'qty', greatest(coalesce((v_item->>'qty')::integer, 1), 1),
      'unit_price', greatest(coalesce((v_item->>'unit_price')::integer, 0), 0),
      'line_total', greatest(coalesce((v_item->>'qty')::integer, 1), 1) * greatest(coalesce((v_item->>'unit_price')::integer, 0), 0)
    ));
  END LOOP;

  v_ins_part := CASE WHEN v_insurer IS NOT NULL AND v_cov > 0 THEN round((v_subtotal::numeric * v_cov) / 100.0)::integer ELSE 0 END;
  v_pat_due := greatest(v_subtotal - v_ins_part, 0);
  v_paid := greatest(coalesce((p_payload->>'paid_fcfa')::integer, v_pat_due), 0);

  IF v_pat_due = 0 OR v_paid >= v_pat_due THEN
    v_pay_status := 'paid';
  ELSIF v_paid > 0 THEN
    v_pay_status := 'partial';
  ELSE
    v_pay_status := 'unpaid';
  END IF;

  v_inv_num := 'FAC-LAB-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  INSERT INTO public.lab_invoices (
    invoice_number, facility_id, facility_user_id, specimen_code, lab_order_id,
    patient_name, patient_code, patient_phone, insurer_name, pec_number,
    coverage_rate, items_json, subtotal_fcfa, insurance_part_fcfa, patient_due_fcfa,
    paid_fcfa, payment_method, payment_status, cashier_name, notes
  ) VALUES (
    v_inv_num, v_fac.id, v_uid,
    nullif(upper(trim(coalesce(p_payload->>'specimen_code', ''))), ''),
    CASE WHEN coalesce(p_payload->>'lab_order_id', '') ~ '^[0-9a-fA-F\-]{36}$' THEN (p_payload->>'lab_order_id')::uuid ELSE NULL END,
    v_pat_name,
    nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), ''),
    nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 30), ''),
    v_insurer,
    nullif(left(trim(coalesce(p_payload->>'pec_number', '')), 80), ''),
    v_cov, v_norm_items, v_subtotal, v_ins_part, v_pat_due,
    v_paid, v_pay_method, v_pay_status,
    left(trim(coalesce(p_payload->>'cashier_name', 'Accueil / Caisse')), 120),
    nullif(left(trim(coalesce(p_payload->>'notes', '')), 400), '')
  )
  RETURNING * INTO v_inv;

  RETURN jsonb_build_object('ok', true, 'invoice', row_to_json(v_inv));
END;
$$;

REVOKE ALL ON FUNCTION public.lab_create_invoice(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lab_create_invoice(jsonb) TO authenticated, service_role;

-- ============================================================================
-- PARTIE C : PUBLICATION REALTIME
-- ============================================================================
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pharmacy_sales', 'pharmacy_cash_sessions', 'lab_specimens', 'lab_invoices'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
