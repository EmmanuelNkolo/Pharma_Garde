# CLAUDE.md — Règles permanentes pour l'agent (Pharma-Garde v34.0)

Ce fichier est lu à chaque session. Il décrit le projet, la stack, les conventions, la base de données Supabase et la procédure de déploiement. **En cas de conflit entre une demande ponctuelle et ce fichier, signale le conflit avant d'agir.**

---

## 1. Le projet

**Pharma-Garde** est une application web (PWA) nationale pour le **Cameroun** (58 départements) qui relie **six espaces** autour de la santé :

| Espace | Point d'entrée | Rôle |
|---|---|---|
| Patient / Client | `index.html` | Recherche de médicaments (Pass 24h), pharmacies/labos/hôpitaux sur carte multi-acteurs, téléconsultation 48h, Carnet Médical Numérique (DMP), SOS & rappels |
| Officine (Pharmacie) | `pharmacien.html` | Demandes patients (2h), stocks & connecteur officine, gardes automatisées (`pg_cron`), réservations 60 min, délégués & commandes B2B grossistes |
| Médecin (ONMC) | `medecin.html` | Téléconsultations 48h (2 600 F via NotchPay, 2 500 F reversés), ordonnances numériques PDF signées, RDV patients, accès DMP autorisé |
| Laboratoire / Hôpital / Clinique | `etablissement.html` | Catalogue d'examens, réservations & prélèvements à domicile, dépôt de résultats biologiques SIL/SIH avec auto-flagging vers le DMP |
| Délégué médical | `delegue.html` | Campagnes, demandes de visites, ruptures de stock officines en temps réel, tournées optimisées, échantillons & messagerie |
| Grossiste-répartiteur | `grossiste.html` | Catalogue HT B2B, commandes officines validées côté serveur (`create_b2b_order`), campagnes arrivages, pro-forma, encours & radar 58 départements |

Langue du produit : **français** (avec bascule FR / EN via `js/core/i18n.js`). Contexte : Cameroun (FCFA / `XAF`, Mobile Money MTN MoMo `650–654/67x/680–685` & Orange Money `655–659/686–689/69x`, numéros à 9 chiffres avec indicatif `237`).

---

## 2. Stack technique

- **Front-end** : HTML / CSS / JavaScript « vanilla » sans framework ; script de build de production `scripts/build-prod.mjs` (minification `terser`/`clean-css`, copie de `connecteur/` dans `dist/connecteur/`) et suite CI automatisée `node tests/run-all.mjs` (**24 suites**).
- **PWA** : `manifest.json`, `sw.js` (Service Worker `pharma-garde-v34.0`, stratégie Network-First + précache intégral `Promise.allSettled`).
- **UX sobre & continuité** : module `js/shared/pg-ux-polish.js` (charte « zéro émoji / zéro ! » sur tous les toasts et notifications, guide contextuel `? Guide` par espace) et mode **lecture seule** non bloquant à l'expiration d'abonnement Pro (`PGSubscription.applyReadOnlyMode`).
- **Cartographie / géo** : Leaflet 1.9.4 (SRI SHA-384) + OpenStreetMap, Nominatim (`zoom=18` quartier exact), Overpass unifié multi-acteurs (`fetchOsmUnified`), OSRM (itinéraires), référentiel national embarqué `js/data/health-facilities-cm.js` (1 644 pharmacies, laboratoires et hôpitaux/cliniques vérifiés sur les 10 régions), plus base hors-ligne des **58 départements camerounais** (`js/shared/pro-geolocation.js`).
- **Backend** : Supabase (PostgreSQL 17 + RLS + `pg_cron` + Realtime + 8 Edge Functions Deno, dont `pharmacy-stock-webhook` PUSH HTTPS). Projet unique : `Pharma_Garde` (`kcbcvdinuhckrpotngbw`, région `eu-west-1`).
- **Paiements** : Mobile Money (MTN MoMo / Orange Money) via **NotchPay** (`notchpay-payment`, `notchpay-webhook`, `subscription-payment`, `doctor-consultation-payment`). Les anciennes fonctions Campay ne sont plus utilisées.
- **Hébergement** : Vercel (`pharma-garde.vercel.app`), déploiement automatique depuis GitHub `EmmanuelNkolo/Pharma_Garde` (`main`).

---

## 3. Structure du dépôt

```text
index.html, pharmacien.html, medecin.html, etablissement.html, delegue.html, grossiste.html  # 6 espaces
sw.js, manifest.json, vercel.json          # PWA + CSP stricte par page
css/                                       # design-system.css (tokens) + feuilles par espace
js/core/                                   # supabaseClient.js, core.js, geolocation.js, i18n.js
js/data/                                   # référentiels embarqués (médicaments, pharmacies)
js/shared/                                 # modules transversaux (network, charts, reports, pg-connect, pg-messaging unifié & tickets support, pg-share QR local, subscription, push-notifications, patient-dmp, admin-portal)
js/client|pharmacie|medecin|etablissement|delegue|grossiste/   # code métier propre à chaque espace
connecteur/                                # connecteur universel de stock officine & SIL/SIH (Node.js)
scripts/build-prod.mjs                     # build minifié dist/ + copie connecteur/
tests/run-all.mjs                          # 21 suites d'audit statique, sécurité et runtime E2E
supabase/functions/                        # 7 Edge Functions Deno
supabase/sql/                              # schémas SQL versionnés (v1 → v31)
```

---

## 4. Conventions de code & Sécurité

- **Zéro donnée factice / démo en production** : aucun profil démo, bouton 1-clic démo, graphique simulé ou stock pré-rempli fictif dans aucun des 6 espaces.
- **Sécurité front (obligatoire)** :
  - Échapper toute donnée dynamique insérée dans le DOM ou les popups (`PG.esc` / `escapeHtml`).
  - **Zéro gestionnaire inline** (`onclick=`, `onchange=`, `oninput=`, `onsubmit=`) dans tout le HTML et le JS : 100 % délégation `data-*`.
  - **Zéro PHI sur l'écran de verrouillage OS** : les notifications `PGNotify` n'exposent jamais noms de patients, médicaments ou diagnostics/examens.
  - **Zéro appel tiers pour les QR Codes** : génération SVG ISO/IEC 18004 100 % locale (`js/shared/pg-share.js`, `js/grossiste/wholesaler-pro.js`).
  - Tous les scripts CDN sont figés par version exacte et vérifiés par intégrité **SRI SHA-384** ; tous les `window.open` utilisent `'noopener,noreferrer'`.
  - Exports CSV protégés contre l'injection de formules (CWE-1236) et imports CSV tolérants aux champs entre guillemets.
- **Vérification avant commit** : `node tests/run-all.mjs` (23 suites, 0 échec) + `node scripts/build-prod.mjs` (0 fallback de minification).
- **Service Worker** : toute mise en production incrémente `CACHE_NAME` dans `sw.js` et `?v=XX.0` dans les 6 pages HTML.

---

## 5. Base de données Supabase & Edge Functions

- **PostgreSQL 17 + RLS 100 % activée** sur l'ensemble des ~63 tables du schéma `public` (dont ERP Pharmacie, SIL Laboratoire, Mini-SIH Hôpital `hospital_beds`/`hospital_admissions`/`hospital_vitals_and_care`/`hospital_pui_stock`/`hospital_stay_invoices` et Cabinet Médecin `doctor_dpi_records`/`doctor_certificates`), privilèges de colonnes restreints sur `requests` et `pharmacies`, RPC `SECURITY DEFINER` durcies (`hospital_admit_patient`, `hospital_dispense_pui`, `hospital_record_stay_payment`, `hospital_discharge_patient`, `doctor_save_dpi_visit`, `doctor_issue_certificate`, `doctor_book_slot_safe`, `pharmacy_record_pos_sale`, `lab_validate_stage`, `pg_open_conversation`, `create_b2b_order`, `pro_push_dmp_record`, `server_get_revenue_analytics`).
- **Automatisations `pg_cron` actives** :
  - `sync_scheduled_guard_status()` (toutes les 5 min : bascule auto ON + OFF des gardes planifiées)
  - `expire_overdue_reservations()` (toutes les 5 min : expiration automatique des réservations > 60 min)
  - `subscription-reminders` (tous les matins à 07h00 UTC / 08h00 Douala : rappels J-7/J-3/J-1 + expiration)
- **7 Edge Functions déployées** (`supabase/functions/`) :
  - `notchpay-payment`, `notchpay-webhook`, `subscription-payment`, `subscription-reminders`, `doctor-consultation-payment`, `admin-auth`, `delete-account`.
- **Règles SQL** :
  - Toute évolution = nouveau fichier versionné `supabase/sql/supabase_schema_vXX_<sujet>.sql`, appliqué en migration rétro-compatible.
  - Ne jamais exposer de secret/clé privée côté client ; les identifiants connecteur officine restent dans `pharmacy_private`.

---

## 6. Déploiement & Maintenance

- Après validation complète (`node tests/run-all.mjs` + `node scripts/build-prod.mjs`), les lots validés par l'utilisateur sont commités et poussés vers `origin/main` (auto-déploiement Vercel sur `pharma-garde.vercel.app`).
- **Actions externes recommandées (hors code)** : supprimer le projet Vercel doublon `pharma-garde-2zbt` et activer *Leaked Password Protection* dans Supabase Auth.
- Dernière mise à jour : **v33.0 — Durcissement Audit 7 Décembre (colonnes privées `pharmacies` verrouillées pour `authenticated`, retrait `pharmacy_dispensation` à la recherche, isolation Super-Admin dans `admin.html`, CSP sans `'unsafe-inline'` ni `192.168.*`, `sessionStorage` patient sans PII `localStorage`, correctif clinique `computeClinicalFlag`, liaison Pass 24h↔session + rate-limit `blocked`, plafonds téléphone/Pass sur `patient_create_request`, `REVOKE EXECUTE` sur `trg_*`, et connecteur officine PUSH HTTPS `pharmacy-stock-webhook` 10 min)**.
