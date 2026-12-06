-- ============================================================================
-- Pharma-Garde v31.0 — Gestion Intégrale Hôpital/Clinique (Mini-SIH)
--                       & Cabinet Médecin (DPI Longitudinal, Certificats, Créneaux)
-- ────────────────────────────────────────────────────────────────────────────
-- PARTIE A : MINI-SIH HÔPITAL / CLINIQUE
--   • `hospital_beds` (plan services & lits temps réel : libre/occupé/à désinfecter)
--   • `hospital_admissions` (accueil, tri urgences P1→P4, admissions, CRH → DMP)
--   • `hospital_vitals_and_care` (constantes vitales, plan de soins infirmiers, notes)
--   • `hospital_pui_stock` (pharmacie hospitalière interne PUI reliée aux grossistes)
--   • `hospital_stay_invoices` (facturation séjour, acomptes, PEC & Quitus de sortie)
--   • RPCs : `hospital_admit_patient`, `hospital_update_bed_status`,
--            `hospital_dispense_pui`, `hospital_record_stay_payment`,
--            `hospital_discharge_patient`
--
-- PARTIE B : CABINET MÉDECIN DPI COMPLET
--   • `doctor_dpi_records` (dossier patient longitudinal multi-visites SOAP & constantes)
--   • `doctor_certificates` (certificats médicaux & arrêts de travail signés)
--   • Anti-conflit créneaux (`doctor_appointments.duration_minutes` + `doctor_book_slot_safe`
--     + `doctor_get_booked_slots`)
--   • RPCs : `doctor_save_dpi_visit`, `doctor_issue_certificate`,
--            `doctor_book_slot_safe`, `doctor_get_booked_slots`
--
-- Rétro-compatible & idempotent.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- PARTIE A : MINI-SIH HÔPITAL / CLINIQUE
-- ============================================================================

-- A1. Plan des Services & Lits Temps Réel
CREATE TABLE IF NOT EXISTS public.hospital_beds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  ward_name text NOT NULL,
  bed_code text NOT NULL,
  room_category text NOT NULL DEFAULT 'Standard',
  daily_rate_fcfa integer NOT NULL DEFAULT 15000 CHECK (daily_rate_fcfa >= 0),
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'occupied', 'cleaning', 'reserved', 'maintenance')),
  current_admission_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (facility_id, bed_code)
);

CREATE INDEX IF NOT EXISTS idx_hosp_beds_fac
  ON public.hospital_beds (facility_user_id, ward_name, status);

ALTER TABLE public.hospital_beds ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hosp_beds_owner_all" ON public.hospital_beds;
CREATE POLICY "hosp_beds_owner_all" ON public.hospital_beds
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- A2. Accueil, Admissions & Tri Urgences (P1 -> P4)
CREATE TABLE IF NOT EXISTS public.hospital_admissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admission_code text UNIQUE NOT NULL,
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  bed_id uuid REFERENCES public.hospital_beds(id) ON DELETE SET NULL,
  ward_name text NOT NULL,
  bed_code text,
  patient_name text NOT NULL,
  patient_code text,
  patient_phone text,
  patient_age integer,
  patient_sex text NOT NULL DEFAULT 'U' CHECK (patient_sex IN ('M', 'F', 'U')),
  companion_name text,
  companion_phone text,
  triage_level text NOT NULL DEFAULT 'P3' CHECK (triage_level IN ('P1', 'P2', 'P3', 'P4')),
  chief_complaint text NOT NULL,
  attending_doctor text,
  status text NOT NULL DEFAULT 'admitted' CHECK (status IN ('triage', 'admitted', 'transferred', 'discharged')),
  discharge_diagnosis text,
  discharge_summary text,
  discharge_instructions text,
  discharge_quitus_ok boolean NOT NULL DEFAULT false,
  admitted_at timestamptz NOT NULL DEFAULT now(),
  discharged_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hosp_adm_fac_status
  ON public.hospital_admissions (facility_user_id, status, triage_level, admitted_at DESC);

ALTER TABLE public.hospital_admissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hosp_adm_owner_all" ON public.hospital_admissions;
CREATE POLICY "hosp_adm_owner_all" ON public.hospital_admissions
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- A3. DPI Hospitalier : Constantes Vitales & Plan de Soins Infirmiers
CREATE TABLE IF NOT EXISTS public.hospital_vitals_and_care (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  admission_id uuid NOT NULL REFERENCES public.hospital_admissions(id) ON DELETE CASCADE,
  entry_type text NOT NULL CHECK (entry_type IN ('vitals', 'nursing_task', 'medical_note')),
  bp_systolic integer,
  bp_diastolic integer,
  heart_rate integer,
  temperature numeric(4,1),
  spo2 integer,
  glycemia numeric(5,2),
  weight_kg numeric(5,1),
  task_title text,
  task_status text NOT NULL DEFAULT 'done' CHECK (task_status IN ('scheduled', 'done', 'skipped')),
  notes text,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hosp_vitals_adm
  ON public.hospital_vitals_and_care (admission_id, recorded_at DESC);

ALTER TABLE public.hospital_vitals_and_care ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hosp_vitals_owner_all" ON public.hospital_vitals_and_care;
CREATE POLICY "hosp_vitals_owner_all" ON public.hospital_vitals_and_care
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- A4. Pharmacie Hospitalière Interne (PUI)
CREATE TABLE IF NOT EXISTS public.hospital_pui_stock (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL DEFAULT 'Médicament',
  batch_no text,
  expiry_date text,
  quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  min_threshold integer NOT NULL DEFAULT 10 CHECK (min_threshold >= 0),
  unit_price_fcfa integer NOT NULL DEFAULT 0 CHECK (unit_price_fcfa >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hosp_pui_fac
  ON public.hospital_pui_stock (facility_user_id, product_name);

ALTER TABLE public.hospital_pui_stock ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hosp_pui_owner_all" ON public.hospital_pui_stock;
CREATE POLICY "hosp_pui_owner_all" ON public.hospital_pui_stock
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- A5. Facturation Séjour, PEC & Quitus de Sortie
CREATE TABLE IF NOT EXISTS public.hospital_stay_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text UNIQUE NOT NULL,
  facility_id text NOT NULL,
  facility_user_id uuid NOT NULL,
  admission_id uuid REFERENCES public.hospital_admissions(id) ON DELETE SET NULL,
  patient_name text NOT NULL,
  patient_code text,
  insurer_name text,
  pec_number text,
  coverage_rate integer NOT NULL DEFAULT 0 CHECK (coverage_rate BETWEEN 0 AND 100),
  lines_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  subtotal_fcfa integer NOT NULL DEFAULT 0 CHECK (subtotal_fcfa >= 0),
  insurance_part_fcfa integer NOT NULL DEFAULT 0 CHECK (insurance_part_fcfa >= 0),
  patient_due_fcfa integer NOT NULL DEFAULT 0 CHECK (patient_due_fcfa >= 0),
  paid_fcfa integer NOT NULL DEFAULT 0 CHECK (paid_fcfa >= 0),
  payment_method text NOT NULL DEFAULT 'cash',
  quitus_granted boolean NOT NULL DEFAULT false,
  quitus_code text,
  quitus_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hosp_stay_inv_fac
  ON public.hospital_stay_invoices (facility_user_id, created_at DESC);

ALTER TABLE public.hospital_stay_invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "hosp_stay_inv_owner_all" ON public.hospital_stay_invoices;
CREATE POLICY "hosp_stay_inv_owner_all" ON public.hospital_stay_invoices
  FOR ALL TO authenticated
  USING (facility_user_id = (select auth.uid()))
  WITH CHECK (facility_user_id = (select auth.uid()));

-- A6. RPC : Admettre un patient (Tri P1-P4 + Verrouillage Lit + Facture Séjour)
CREATE OR REPLACE FUNCTION public.hospital_admit_patient(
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
  v_complaint text := left(trim(coalesce(p_payload->>'chief_complaint', '')), 400);
  v_triage text := upper(trim(coalesce(p_payload->>'triage_level', 'P3')));
  v_ward text := left(trim(coalesce(p_payload->>'ward_name', 'Urgences')), 80);
  v_sex text := upper(trim(coalesce(p_payload->>'patient_sex', 'U')));
  v_bed_id uuid := NULL;
  v_bed public.hospital_beds%ROWTYPE;
  v_adm_code text;
  v_adm public.hospital_admissions%ROWTYPE;
  v_inv_num text;
  v_inv public.hospital_stay_invoices%ROWTYPE;
  v_init_lines jsonb := '[]'::jsonb;
  v_init_sub integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT id, name INTO v_fac FROM public.health_facilities WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Établissement introuvable.');
  END IF;

  IF v_pat_name = '' OR v_complaint = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Nom du patient et motif d''admission requis.');
  END IF;
  IF v_triage NOT IN ('P1', 'P2', 'P3', 'P4') THEN v_triage := 'P3'; END IF;
  IF v_sex NOT IN ('M', 'F', 'U') THEN v_sex := 'U'; END IF;

  IF coalesce(p_payload->>'bed_id', '') ~ '^[0-9a-fA-F\-]{36}$' THEN
    v_bed_id := (p_payload->>'bed_id')::uuid;
    SELECT * INTO v_bed
    FROM public.hospital_beds
    WHERE id = v_bed_id AND facility_user_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Lit sélectionné introuvable.');
    END IF;
    IF v_bed.status NOT IN ('available', 'reserved') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Le lit ' || v_bed.bed_code || ' n''est pas disponible (statut : ' || v_bed.status || ').');
    END IF;
    v_ward := v_bed.ward_name;
    IF v_bed.daily_rate_fcfa > 0 THEN
      v_init_lines := jsonb_build_array(jsonb_build_object(
        'label', 'Forfait 1ère nuitée — ' || v_bed.ward_name || ' (Lit ' || v_bed.bed_code || ')',
        'category', 'stay',
        'qty', 1,
        'unit_price', v_bed.daily_rate_fcfa,
        'total', v_bed.daily_rate_fcfa,
        'ts', now()
      ));
      v_init_sub := v_bed.daily_rate_fcfa;
    END IF;
  END IF;

  v_adm_code := 'ADM-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));

  INSERT INTO public.hospital_admissions (
    admission_code, facility_id, facility_user_id, bed_id, ward_name, bed_code,
    patient_name, patient_code, patient_phone, patient_age, patient_sex,
    companion_name, companion_phone, triage_level, chief_complaint, attending_doctor, status
  ) VALUES (
    v_adm_code, v_fac.id, v_uid, v_bed_id, v_ward,
    CASE WHEN v_bed_id IS NOT NULL THEN v_bed.bed_code ELSE NULL END,
    v_pat_name,
    nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), ''),
    nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 30), ''),
    CASE WHEN coalesce(p_payload->>'patient_age', '') ~ '^\d{1,3}$' THEN (p_payload->>'patient_age')::integer ELSE NULL END,
    v_sex,
    nullif(left(trim(coalesce(p_payload->>'companion_name', '')), 120), ''),
    nullif(left(trim(coalesce(p_payload->>'companion_phone', '')), 30), ''),
    v_triage, v_complaint,
    nullif(left(trim(coalesce(p_payload->>'attending_doctor', '')), 120), ''),
    CASE WHEN v_bed_id IS NOT NULL THEN 'admitted' ELSE 'triage' END
  )
  RETURNING * INTO v_adm;

  IF v_bed_id IS NOT NULL THEN
    UPDATE public.hospital_beds
    SET status = 'occupied',
        current_admission_id = v_adm.id,
        updated_at = now()
    WHERE id = v_bed_id;
  END IF;

  -- Ouvrir automatiquement le dossier de facturation séjour
  v_inv_num := 'SEJ-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));
  INSERT INTO public.hospital_stay_invoices (
    invoice_number, facility_id, facility_user_id, admission_id,
    patient_name, patient_code, lines_json, subtotal_fcfa, patient_due_fcfa
  ) VALUES (
    v_inv_num, v_fac.id, v_uid, v_adm.id,
    v_pat_name, v_adm.patient_code, v_init_lines, v_init_sub, v_init_sub
  )
  RETURNING * INTO v_inv;

  RETURN jsonb_build_object('ok', true, 'admission', row_to_json(v_adm), 'invoice', row_to_json(v_inv));
END;
$$;

REVOKE ALL ON FUNCTION public.hospital_admit_patient(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hospital_admit_patient(jsonb) TO authenticated, service_role;

-- A7. RPC : Changer le statut d'un lit (libre / à désinfecter / réservé / maintenance)
CREATE OR REPLACE FUNCTION public.hospital_update_bed_status(
  p_bed_id uuid,
  p_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_st text := lower(trim(coalesce(p_status, '')));
  v_bed public.hospital_beds%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification requise.');
  END IF;
  IF v_st NOT IN ('available', 'occupied', 'cleaning', 'reserved', 'maintenance') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Statut de lit invalide.');
  END IF;

  UPDATE public.hospital_beds
  SET status = v_st,
      current_admission_id = CASE WHEN v_st IN ('available', 'cleaning', 'maintenance') THEN NULL ELSE current_admission_id END,
      updated_at = now()
  WHERE id = p_bed_id AND facility_user_id = v_uid
  RETURNING * INTO v_bed;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Lit introuvable.');
  END IF;

  RETURN jsonb_build_object('ok', true, 'bed', row_to_json(v_bed));
END;
$$;

REVOKE ALL ON FUNCTION public.hospital_update_bed_status(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hospital_update_bed_status(uuid, text) TO authenticated, service_role;

-- A8. RPC : Dispensation PUI Nominative (Déduction stock PUI + Imputation auto Facture Séjour)
CREATE OR REPLACE FUNCTION public.hospital_dispense_pui(
  p_pui_id uuid,
  p_admission_id uuid,
  p_qty integer,
  p_operator text DEFAULT 'Pharmacien PUI'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_qty integer := greatest(coalesce(p_qty, 1), 1);
  v_item public.hospital_pui_stock%ROWTYPE;
  v_adm public.hospital_admissions%ROWTYPE;
  v_inv public.hospital_stay_invoices%ROWTYPE;
  v_line_total integer;
  v_new_lines jsonb;
  v_new_sub integer;
  v_new_ins integer;
  v_new_due integer;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT * INTO v_item
  FROM public.hospital_pui_stock
  WHERE id = p_pui_id AND facility_user_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Article PUI introuvable.');
  END IF;
  IF v_item.quantity < v_qty THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Stock PUI insuffisant (disponible : ' || v_item.quantity || ').');
  END IF;

  SELECT * INTO v_adm
  FROM public.hospital_admissions
  WHERE id = p_admission_id AND facility_user_id = v_uid;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Admission patient introuvable.');
  END IF;

  UPDATE public.hospital_pui_stock
  SET quantity = quantity - v_qty, updated_at = now()
  WHERE id = v_item.id
  RETURNING * INTO v_item;

  v_line_total := v_qty * coalesce(v_item.unit_price_fcfa, 0);

  INSERT INTO public.hospital_vitals_and_care (
    facility_id, facility_user_id, admission_id, entry_type,
    task_title, task_status, notes, recorded_by
  ) VALUES (
    v_adm.facility_id, v_uid, v_adm.id, 'nursing_task',
    'PUI : ' || v_item.product_name || ' × ' || v_qty,
    'done',
    coalesce('Lot ' || v_item.batch_no || ' · ', '') || v_line_total || ' FCFA imputé au séjour',
    left(trim(coalesce(p_operator, 'Pharmacien PUI')), 120)
  );

  SELECT * INTO v_inv
  FROM public.hospital_stay_invoices
  WHERE admission_id = v_adm.id AND facility_user_id = v_uid
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_new_lines := coalesce(v_inv.lines_json, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'label', 'PUI : ' || v_item.product_name || ' × ' || v_qty,
      'category', 'pui',
      'qty', v_qty,
      'unit_price', coalesce(v_item.unit_price_fcfa, 0),
      'total', v_line_total,
      'ts', now()
    ));
    v_new_sub := coalesce(v_inv.subtotal_fcfa, 0) + v_line_total;
    v_new_ins := CASE WHEN v_inv.insurer_name IS NOT NULL AND v_inv.coverage_rate > 0 THEN round((v_new_sub::numeric * v_inv.coverage_rate) / 100.0)::integer ELSE 0 END;
    v_new_due := greatest(v_new_sub - v_new_ins, 0);

    UPDATE public.hospital_stay_invoices
    SET lines_json = v_new_lines,
        subtotal_fcfa = v_new_sub,
        insurance_part_fcfa = v_new_ins,
        patient_due_fcfa = v_new_due,
        quitus_granted = (paid_fcfa >= v_new_due AND v_new_sub > 0),
        updated_at = now()
    WHERE id = v_inv.id
    RETURNING * INTO v_inv;
  END IF;

  RETURN jsonb_build_object('ok', true, 'pui_item', row_to_json(v_item), 'invoice', CASE WHEN v_inv.id IS NOT NULL THEN row_to_json(v_inv) ELSE NULL END);
END;
$$;

REVOKE ALL ON FUNCTION public.hospital_dispense_pui(uuid, uuid, integer, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hospital_dispense_pui(uuid, uuid, integer, text) TO authenticated, service_role;

-- A9. RPC : Facturation Séjour, PEC, Acompte & Délivrance Automatique du Quitus de Sortie
CREATE OR REPLACE FUNCTION public.hospital_record_stay_payment(
  p_invoice_id uuid,
  p_amount_fcfa integer DEFAULT 0,
  p_method text DEFAULT 'cash',
  p_insurer text DEFAULT NULL,
  p_pec text DEFAULT NULL,
  p_coverage integer DEFAULT NULL,
  p_extra_line jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_inv public.hospital_stay_invoices%ROWTYPE;
  v_lines jsonb;
  v_sub integer;
  v_ins text;
  v_cov integer;
  v_ins_part integer;
  v_due integer;
  v_paid integer;
  v_quitus boolean;
  v_qcode text;
  v_extra_total integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT * INTO v_inv
  FROM public.hospital_stay_invoices
  WHERE id = p_invoice_id AND facility_user_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Facture séjour introuvable.');
  END IF;

  v_lines := coalesce(v_inv.lines_json, '[]'::jsonb);
  v_sub := coalesce(v_inv.subtotal_fcfa, 0);

  IF p_extra_line IS NOT NULL AND coalesce(p_extra_line->>'label', '') <> '' THEN
    v_extra_total := greatest(coalesce((p_extra_line->>'qty')::integer, 1), 1) * greatest(coalesce((p_extra_line->>'unit_price')::integer, 0), 0);
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'label', left(trim(p_extra_line->>'label'), 160),
      'category', coalesce(p_extra_line->>'category', 'act'),
      'qty', greatest(coalesce((p_extra_line->>'qty')::integer, 1), 1),
      'unit_price', greatest(coalesce((p_extra_line->>'unit_price')::integer, 0), 0),
      'total', v_extra_total,
      'ts', now()
    ));
    v_sub := v_sub + v_extra_total;
  END IF;

  v_ins := CASE WHEN p_insurer IS NOT NULL THEN nullif(left(trim(p_insurer), 120), '') ELSE v_inv.insurer_name END;
  v_cov := CASE WHEN p_coverage IS NOT NULL THEN least(greatest(p_coverage, 0), 100) ELSE coalesce(v_inv.coverage_rate, 0) END;
  IF v_ins IS NULL THEN v_cov := 0; END IF;

  v_ins_part := CASE WHEN v_ins IS NOT NULL AND v_cov > 0 THEN round((v_sub::numeric * v_cov) / 100.0)::integer ELSE 0 END;
  v_due := greatest(v_sub - v_ins_part, 0);
  v_paid := coalesce(v_inv.paid_fcfa, 0) + greatest(coalesce(p_amount_fcfa, 0), 0);
  v_quitus := (v_paid >= v_due);
  v_qcode := CASE
    WHEN v_quitus THEN coalesce(v_inv.quitus_code, 'QUI-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6)))
    ELSE v_inv.quitus_code
  END;

  UPDATE public.hospital_stay_invoices
  SET lines_json = v_lines,
      subtotal_fcfa = v_sub,
      insurer_name = v_ins,
      pec_number = coalesce(nullif(left(trim(coalesce(p_pec, '')), 80), ''), pec_number),
      coverage_rate = v_cov,
      insurance_part_fcfa = v_ins_part,
      patient_due_fcfa = v_due,
      paid_fcfa = v_paid,
      payment_method = coalesce(nullif(lower(trim(coalesce(p_method, ''))), ''), payment_method),
      quitus_granted = v_quitus,
      quitus_code = v_qcode,
      quitus_at = CASE WHEN v_quitus AND quitus_at IS NULL THEN now() ELSE quitus_at END,
      updated_at = now()
  WHERE id = v_inv.id
  RETURNING * INTO v_inv;

  IF v_inv.admission_id IS NOT NULL THEN
    UPDATE public.hospital_admissions
    SET discharge_quitus_ok = v_quitus, updated_at = now()
    WHERE id = v_inv.admission_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'invoice', row_to_json(v_inv), 'quitus_granted', v_quitus, 'quitus_code', v_qcode);
END;
$$;

REVOKE ALL ON FUNCTION public.hospital_record_stay_payment(uuid, integer, text, text, text, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hospital_record_stay_payment(uuid, integer, text, text, text, integer, jsonb) TO authenticated, service_role;

-- A10. RPC : Sortie Hospitalière + Publication CRH automatique dans le DMP Patient + Lit « À désinfecter »
CREATE OR REPLACE FUNCTION public.hospital_discharge_patient(
  p_admission_id uuid,
  p_diagnosis text,
  p_summary text,
  p_instructions text DEFAULT NULL,
  p_doctor_name text DEFAULT NULL,
  p_force_without_quitus boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_fac record;
  v_adm public.hospital_admissions%ROWTYPE;
  v_diag text := left(trim(coalesce(p_diagnosis, '')), 300);
  v_sum text := left(trim(coalesce(p_summary, '')), 2000);
  v_inst text := left(trim(coalesce(p_instructions, '')), 1000);
  v_doc text := left(trim(coalesce(p_doctor_name, '')), 120);
  v_pat_uid uuid := NULL;
  v_pat_code text := NULL;
  v_dmp_id uuid := NULL;
  v_hash text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification établissement requise.');
  END IF;

  SELECT id, name, facility_type INTO v_fac FROM public.health_facilities WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Établissement introuvable.');
  END IF;

  SELECT * INTO v_adm
  FROM public.hospital_admissions
  WHERE id = p_admission_id AND facility_user_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Admission introuvable.');
  END IF;

  IF NOT v_adm.discharge_quitus_ok AND NOT coalesce(p_force_without_quitus, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'QUITUS_REQUIRED', 'error', 'Quitus de caisse non validé : soldez la facture séjour ou confirmez une sortie exceptionnelle.');
  END IF;

  IF v_diag = '' OR v_sum = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Diagnostic de sortie et résumé d''hospitalisation (CRH) requis.');
  END IF;

  UPDATE public.hospital_admissions
  SET status = 'discharged',
      discharge_diagnosis = v_diag,
      discharge_summary = v_sum,
      discharge_instructions = nullif(v_inst, ''),
      attending_doctor = coalesce(nullif(v_doc, ''), attending_doctor),
      discharged_at = now(),
      updated_at = now()
  WHERE id = v_adm.id
  RETURNING * INTO v_adm;

  IF v_adm.bed_id IS NOT NULL THEN
    UPDATE public.hospital_beds
    SET status = 'cleaning',
        current_admission_id = NULL,
        updated_at = now()
    WHERE id = v_adm.bed_id;
  END IF;

  -- Dépôt automatique du Compte-Rendu d'Hospitalisation (CRH) dans le DMP Patient si code DMP renseigné
  IF v_adm.patient_code IS NOT NULL AND trim(v_adm.patient_code) <> '' THEN
    SELECT patient_code, user_id INTO v_pat_code, v_pat_uid
    FROM public.patient_profiles
    WHERE patient_code = upper(trim(v_adm.patient_code))
    LIMIT 1;

    IF v_pat_code IS NOT NULL AND v_pat_uid IS NOT NULL THEN
      v_hash := encode(extensions.digest(v_adm.id::text || '::CRH::' || v_diag || '::' || now()::text, 'sha256'), 'hex');
      INSERT INTO public.patient_medical_records (
        patient_code, patient_user_id, category, title, summary,
        issuer_type, issuer_id, issuer_name, occurred_at,
        source_system, external_ref, content_json, integrity_hash, is_read, notified_at
      ) VALUES (
        v_pat_code, v_pat_uid, 'hospitalization',
        'CRH — ' || v_diag,
        left(v_sum, 400),
        coalesce(v_fac.facility_type, 'hospital'), v_fac.id, v_fac.name, now(),
        'SIH_WEB', v_adm.admission_code,
        jsonb_build_object(
          'admission_code', v_adm.admission_code,
          'ward_name', v_adm.ward_name,
          'admitted_at', v_adm.admitted_at,
          'discharged_at', v_adm.discharged_at,
          'diagnosis', v_diag,
          'summary', v_sum,
          'instructions', v_inst,
          'doctor', coalesce(nullif(v_doc, ''), v_adm.attending_doctor, 'Médecin Hospitalier')
        ),
        v_hash, false, now()
      )
      RETURNING id INTO v_dmp_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'admission', row_to_json(v_adm),
    'dmp_delivered', (v_dmp_id IS NOT NULL),
    'dmp_record_id', v_dmp_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.hospital_discharge_patient(uuid, text, text, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hospital_discharge_patient(uuid, text, text, text, text, boolean) TO authenticated, service_role;


-- ============================================================================
-- PARTIE B : CABINET MÉDECIN DPI COMPLET (SOAP, CERTIFICATS, CRÉNEAUX ANTI-CONFLIT)
-- ============================================================================

-- B1. Dossier Patient Longitudinal Multi-Visites (SOAP + Constantes + Antécédents)
CREATE TABLE IF NOT EXISTS public.doctor_dpi_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id text NOT NULL,
  doctor_user_id uuid NOT NULL,
  patient_code text,
  patient_name text NOT NULL,
  patient_phone text,
  patient_age integer,
  patient_sex text NOT NULL DEFAULT 'U' CHECK (patient_sex IN ('M', 'F', 'U')),
  antecedents text,
  allergies text,
  chronic_treatments text,
  vitals_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  soap_subjective text,
  soap_objective text,
  soap_assessment text,
  soap_plan text,
  pushed_to_dmp boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_dpi_owner_date
  ON public.doctor_dpi_records (doctor_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_doc_dpi_patient
  ON public.doctor_dpi_records (doctor_user_id, lower(patient_name));

ALTER TABLE public.doctor_dpi_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "doc_dpi_owner_all" ON public.doctor_dpi_records;
CREATE POLICY "doc_dpi_owner_all" ON public.doctor_dpi_records
  FOR ALL TO authenticated
  USING (doctor_user_id = (select auth.uid()))
  WITH CHECK (doctor_user_id = (select auth.uid()));

-- B2. Certificats Médicaux & Arrêts de Travail PDF Signés
CREATE TABLE IF NOT EXISTS public.doctor_certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cert_code text UNIQUE NOT NULL,
  doctor_id text NOT NULL,
  doctor_user_id uuid NOT NULL,
  doctor_name text NOT NULL,
  doctor_onmc text,
  cert_type text NOT NULL CHECK (cert_type IN ('sick_leave', 'medical_fitness', 'school_excuse', 'medical_report', 'vaccination')),
  patient_name text NOT NULL,
  patient_code text,
  patient_age integer,
  start_date date,
  days_count integer NOT NULL DEFAULT 0 CHECK (days_count >= 0 AND days_count <= 365),
  findings text NOT NULL,
  verification_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_doc_certs_owner_date
  ON public.doctor_certificates (doctor_user_id, created_at DESC);

ALTER TABLE public.doctor_certificates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "doc_certs_owner_all" ON public.doctor_certificates;
CREATE POLICY "doc_certs_owner_all" ON public.doctor_certificates
  FOR ALL TO authenticated
  USING (doctor_user_id = (select auth.uid()))
  WITH CHECK (doctor_user_id = (select auth.uid()));

-- B3. Anti-Conflit Créneaux sur `doctor_appointments`
ALTER TABLE public.doctor_appointments
  ADD COLUMN IF NOT EXISTS duration_minutes integer NOT NULL DEFAULT 30;

CREATE INDEX IF NOT EXISTS idx_doc_appt_slot_conflict
  ON public.doctor_appointments (doctor_id, scheduled_at)
  WHERE status IN ('pending', 'confirmed', 'rescheduled');

-- B4. RPC : Enregistrer une consultation DPI (SOAP + Constantes + Push DMP optionnel)
CREATE OR REPLACE FUNCTION public.doctor_save_dpi_visit(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_doc record;
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 140);
  v_pat_code text := nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), '');
  v_sex text := upper(trim(coalesce(p_payload->>'patient_sex', 'U')));
  v_push boolean := coalesce((p_payload->>'push_to_dmp')::boolean, false);
  v_rec public.doctor_dpi_records%ROWTYPE;
  v_pat_uid uuid := NULL;
  v_dmp_id uuid := NULL;
  v_hash text;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification médecin requise.');
  END IF;

  SELECT id, title, full_name, specialty, onmc_number INTO v_doc
  FROM public.doctors WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Profil médecin introuvable.');
  END IF;

  IF v_pat_name = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Nom du patient requis.');
  END IF;
  IF v_sex NOT IN ('M', 'F', 'U') THEN v_sex := 'U'; END IF;

  INSERT INTO public.doctor_dpi_records (
    doctor_id, doctor_user_id, patient_code, patient_name, patient_phone,
    patient_age, patient_sex, antecedents, allergies, chronic_treatments,
    vitals_json, soap_subjective, soap_objective, soap_assessment, soap_plan, pushed_to_dmp
  ) VALUES (
    v_doc.id, v_uid, v_pat_code, v_pat_name,
    nullif(left(trim(coalesce(p_payload->>'patient_phone', '')), 30), ''),
    CASE WHEN coalesce(p_payload->>'patient_age', '') ~ '^\d{1,3}$' THEN (p_payload->>'patient_age')::integer ELSE NULL END,
    v_sex,
    nullif(left(trim(coalesce(p_payload->>'antecedents', '')), 1000), ''),
    nullif(left(trim(coalesce(p_payload->>'allergies', '')), 500), ''),
    nullif(left(trim(coalesce(p_payload->>'chronic_treatments', '')), 800), ''),
    coalesce(p_payload->'vitals', '{}'::jsonb),
    nullif(left(trim(coalesce(p_payload->>'soap_subjective', '')), 1500), ''),
    nullif(left(trim(coalesce(p_payload->>'soap_objective', '')), 1500), ''),
    nullif(left(trim(coalesce(p_payload->>'soap_assessment', '')), 1000), ''),
    nullif(left(trim(coalesce(p_payload->>'soap_plan', '')), 1500), ''),
    false
  )
  RETURNING * INTO v_rec;

  IF v_push AND v_pat_code IS NOT NULL THEN
    SELECT user_id INTO v_pat_uid FROM public.patient_profiles WHERE patient_code = v_pat_code LIMIT 1;
    IF v_pat_uid IS NOT NULL THEN
      v_hash := encode(extensions.digest(v_rec.id::text || '::DPI::' || now()::text, 'sha256'), 'hex');
      INSERT INTO public.patient_medical_records (
        patient_code, patient_user_id, category, title, summary,
        issuer_type, issuer_id, issuer_name, occurred_at,
        source_system, external_ref, content_json, integrity_hash, is_read, notified_at
      ) VALUES (
        v_pat_code, v_pat_uid, 'consultation',
        'Consultation — ' || coalesce(v_rec.soap_assessment, v_doc.specialty, 'Médecine'),
        left(coalesce(v_rec.soap_plan, v_rec.soap_assessment, v_rec.soap_subjective, 'Compte-rendu de consultation'), 400),
        'doctor', v_doc.id, coalesce(v_doc.title, 'Dr') || ' ' || v_doc.full_name, now(),
        'DPI_CABINET', 'DPI-' || left(v_rec.id::text, 8),
        jsonb_build_object(
          'vitals', v_rec.vitals_json,
          'assessment', v_rec.soap_assessment,
          'plan', v_rec.soap_plan,
          'onmc', v_doc.onmc_number
        ),
        v_hash, false, now()
      )
      RETURNING id INTO v_dmp_id;

      UPDATE public.doctor_dpi_records SET pushed_to_dmp = true WHERE id = v_rec.id RETURNING * INTO v_rec;
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', true, 'record', row_to_json(v_rec), 'dmp_delivered', (v_dmp_id IS NOT NULL));
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_save_dpi_visit(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_save_dpi_visit(jsonb) TO authenticated, service_role;

-- B5. RPC : Délivrer un Certificat Médical ou Arrêt de Travail Signé
CREATE OR REPLACE FUNCTION public.doctor_issue_certificate(
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_doc record;
  v_ctype text := lower(trim(coalesce(p_payload->>'cert_type', 'sick_leave')));
  v_pat_name text := left(trim(coalesce(p_payload->>'patient_name', '')), 140);
  v_findings text := left(trim(coalesce(p_payload->>'findings', '')), 2000);
  v_days integer := least(greatest(coalesce((p_payload->>'days_count')::integer, 0), 0), 365);
  v_code text;
  v_ver text;
  v_cert public.doctor_certificates%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Authentification médecin requise.');
  END IF;

  SELECT id, title, full_name, onmc_number, verification_status INTO v_doc
  FROM public.doctors WHERE user_id = v_uid LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Profil médecin introuvable.');
  END IF;

  IF v_pat_name = '' OR v_findings = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Nom du patient et constatation/motif requis.');
  END IF;
  IF v_ctype NOT IN ('sick_leave', 'medical_fitness', 'school_excuse', 'medical_report', 'vaccination') THEN
    v_ctype := 'sick_leave';
  END IF;

  v_code := 'CERT-' || to_char(now(), 'YYYY') || '-' || upper(substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6));
  v_ver := 'ONMC-' || upper(substr(encode(extensions.digest(v_code || '::' || v_doc.id || '::' || now()::text, 'sha256'), 'hex'), 1, 10));

  INSERT INTO public.doctor_certificates (
    cert_code, doctor_id, doctor_user_id, doctor_name, doctor_onmc,
    cert_type, patient_name, patient_code, patient_age, start_date, days_count, findings, verification_code
  ) VALUES (
    v_code, v_doc.id, v_uid,
    coalesce(v_doc.title, 'Dr') || ' ' || v_doc.full_name,
    v_doc.onmc_number,
    v_ctype, v_pat_name,
    nullif(upper(trim(coalesce(p_payload->>'patient_code', ''))), ''),
    CASE WHEN coalesce(p_payload->>'patient_age', '') ~ '^\d{1,3}$' THEN (p_payload->>'patient_age')::integer ELSE NULL END,
    CASE WHEN coalesce(p_payload->>'start_date', '') ~ '^\d{4}-\d{2}-\d{2}$' THEN (p_payload->>'start_date')::date ELSE current_date END,
    v_days, v_findings, v_ver
  )
  RETURNING * INTO v_cert;

  RETURN jsonb_build_object('ok', true, 'certificate', row_to_json(v_cert));
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_issue_certificate(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doctor_issue_certificate(jsonb) TO authenticated, service_role;

-- B6. RPC : Réservation de créneau RDV avec contrôle anti-conflit serveur atomique
CREATE OR REPLACE FUNCTION public.doctor_book_slot_safe(
  p_doctor_id text,
  p_doctor_name text,
  p_patient_name text,
  p_patient_phone text,
  p_scheduled_at timestamptz,
  p_duration_minutes integer DEFAULT 30,
  p_mode text DEFAULT 'cabinet',
  p_reason text DEFAULT NULL,
  p_session_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_uid uuid := (select auth.uid());
  v_dur integer := least(greatest(coalesce(p_duration_minutes, 30), 10), 180);
  v_end timestamptz := p_scheduled_at + make_interval(mins => v_dur);
  v_conflict record;
  v_id text;
  v_row public.doctor_appointments%ROWTYPE;
BEGIN
  IF coalesce(trim(p_doctor_id), '') = '' OR coalesce(trim(p_patient_name), '') = '' OR p_scheduled_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Médecin, patient et date/heure de créneau requis.');
  END IF;

  -- Verrou consultatif par médecin pour empêcher deux réservations concurrentes sur le même créneau
  PERFORM pg_advisory_xact_lock(hashtext('doc_slot_' || p_doctor_id));

  SELECT id, scheduled_at, coalesce(duration_minutes, 30) AS dur
  INTO v_conflict
  FROM public.doctor_appointments
  WHERE doctor_id = p_doctor_id
    AND status IN ('pending', 'confirmed', 'rescheduled')
    AND scheduled_at < v_end
    AND (scheduled_at + make_interval(mins => coalesce(duration_minutes, 30))) > p_scheduled_at
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', false,
      'code', 'SLOT_CONFLICT',
      'conflict_at', v_conflict.scheduled_at,
      'error', 'Créneau déjà occupé : un rendez-vous existe déjà à ' || to_char(v_conflict.scheduled_at AT TIME ZONE 'Africa/Douala', 'DD/MM HH24:MI') || '.'
    );
  END IF;

  v_id := 'appt_' || to_char(now(), 'YYYYMMDDHH24MISS') || '_' || substr(encode(extensions.gen_random_bytes(3), 'hex'), 1, 6);

  INSERT INTO public.doctor_appointments (
    id, doctor_id, doctor_name, patient_session_id, patient_user_id,
    patient_name, patient_phone, mode, scheduled_at, duration_minutes, reason, status
  ) VALUES (
    v_id, p_doctor_id, left(trim(coalesce(p_doctor_name, 'Médecin')), 140),
    nullif(trim(coalesce(p_session_id, '')), ''), v_uid,
    left(trim(p_patient_name), 140),
    left(trim(coalesce(p_patient_phone, '')), 30),
    CASE WHEN lower(coalesce(p_mode, 'cabinet')) IN ('cabinet', 'teleconsultation') THEN lower(p_mode) ELSE 'cabinet' END,
    p_scheduled_at, v_dur,
    left(trim(coalesce(p_reason, 'Consultation cabinet')), 300),
    'confirmed'
  )
  RETURNING * INTO v_row;

  RETURN jsonb_build_object('ok', true, 'appointment', row_to_json(v_row));
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_book_slot_safe(text, text, text, text, timestamptz, integer, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.doctor_book_slot_safe(text, text, text, text, timestamptz, integer, text, text, text) TO anon, authenticated, service_role;

-- B7. RPC : Consulter les créneaux déjà occupés d'un médecin pour un jour donné (Zéro PII)
CREATE OR REPLACE FUNCTION public.doctor_get_booked_slots(
  p_doctor_id text,
  p_date date DEFAULT current_date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_res jsonb;
BEGIN
  IF coalesce(trim(p_doctor_id), '') = '' THEN
    RETURN '[]'::jsonb;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'scheduled_at', scheduled_at,
    'duration_minutes', coalesce(duration_minutes, 30),
    'status', status
  ) ORDER BY scheduled_at ASC), '[]'::jsonb)
  INTO v_res
  FROM public.doctor_appointments
  WHERE doctor_id = p_doctor_id
    AND status IN ('pending', 'confirmed', 'rescheduled')
    AND (scheduled_at AT TIME ZONE 'Africa/Douala')::date = coalesce(p_date, current_date);

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.doctor_get_booked_slots(text, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.doctor_get_booked_slots(text, date) TO anon, authenticated, service_role;

-- ============================================================================
-- PARTIE C : PUBLICATION REALTIME
-- ============================================================================
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['hospital_beds', 'hospital_admissions', 'hospital_stay_invoices', 'doctor_dpi_records', 'doctor_certificates'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;
