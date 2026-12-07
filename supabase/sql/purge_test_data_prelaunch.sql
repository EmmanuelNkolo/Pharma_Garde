-- ============================================================================
-- Pharma-Garde v33.0 — Script de Purge Propre des Données de Test Pré-Lancement
-- ────────────────────────────────────────────────────────────────────────────
-- Nettoie uniquement les enregistrements transactionnels issus des tests
-- (paiements, abonnements de test, demandes, réponses, réservations, dossiers
-- DMP de test, alertes stock, messages) sans supprimer les comptes auth ni les
-- référentiels. À exécuter une fois avant l'ouverture pilote.
-- ============================================================================

BEGIN;

-- 1. Flux recherches patients, réponses officines & réservations
DELETE FROM public.reservations;
DELETE FROM public.responses;
DELETE FROM public.requests;

-- 2. Enregistrements médicaux & audits DMP issus des tests
DELETE FROM public.patient_access_audit;
DELETE FROM public.patient_medical_records;

-- 3. Paiements & abonnements de test
DELETE FROM public.subscription_reminders_log;
DELETE FROM public.subscriptions;
DELETE FROM public.payments;

-- 4. Alertes de rupture & tickets support de test (si présents)
DELETE FROM public.stock_alerts;
DELETE FROM public.support_tickets;

-- 5. Réinitialiser les statuts d'abonnement de test sur les profils existants
UPDATE public.pharmacies
SET subscription_status = 'trial',
    subscription_plan = 'trial',
    subscription_expires_at = NULL
WHERE subscription_status IS DISTINCT FROM 'trial';

UPDATE public.delegates
SET subscription_status = 'trial',
    subscription_plan = 'trial',
    subscription_expires_at = NULL
WHERE subscription_status IS DISTINCT FROM 'trial';

COMMIT;
