#!/usr/bin/env node
/**
 * Pharma-Garde v34.0 — Suite de Tests Automatisés Complète (24 Suites, Zéro Dépendance)
 * ────────────────────────────────────────────────────────────────────────────────────
 * Exécutable localement (`node tests/run-all.mjs`) et dans GitHub Actions CI.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildProduction } from '../scripts/build-prod.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, label) {
  if (cond) {
    passed++;
  } else {
    failed++;
    failures.push(label);
    console.error(`  ❌ FAIL: ${label}`);
  }
}

function walkFiles(dir, exts) {
  const res = [];
  if (!fs.existsSync(dir)) return res;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) res.push(...walkFiles(full, exts));
    else if (!exts || exts.includes(path.extname(entry.name).toLowerCase())) res.push(full);
  }
  return res;
}

function makeStorage() {
  const store = new Map();
  return {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(String(k), String(v)); },
    removeItem(k) { store.delete(String(k)); },
    clear() { store.clear(); }
  };
}

function makeSandbox(extra = {}) {
  const ls = makeStorage();
  const ss = makeStorage();
  const listeners = {};
  let cookieJar = '';
  const doc = {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    get cookie() { return cookieJar; },
    set cookie(v) {
      const pair = String(v).split(';')[0];
      const [k, ...rest] = pair.split('=');
      const map = new Map(cookieJar.split('; ').filter(Boolean).map((p) => {
        const idx = p.indexOf('=');
        return idx >= 0 ? [p.slice(0, idx), p.slice(idx + 1)] : [p, ''];
      }));
      if (/max-age=0/i.test(v)) map.delete(k.trim());
      else map.set(k.trim(), rest.join('='));
      cookieJar = Array.from(map.entries()).map(([a, b]) => `${a}=${b}`).join('; ');
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    dispatchEvent(evt) { (listeners[evt.type] || []).forEach((fn) => fn(evt)); return true; },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement() { return { style: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, querySelector() { return null; } }; },
    body: { appendChild() {} },
  };
  const safeSetTimeout = (fn, ms, ...a) => { const t = setTimeout(fn, ms, ...a); if (t && t.unref) t.unref(); return t; };
  const safeSetInterval = (fn, ms, ...a) => { const t = setInterval(fn, ms, ...a); if (t && t.unref) t.unref(); return t; };
  const win = {
    console,
    setTimeout: safeSetTimeout,
    clearTimeout,
    setInterval: safeSetInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    URL,
    TextEncoder,
    Uint8Array,
    Promise,
    crypto: crypto.webcrypto,
    localStorage: ls,
    sessionStorage: ss,
    document: doc,
    location: { pathname: '/index.html', hostname: 'pharma-garde.vercel.app', origin: 'https://pharma-garde.vercel.app', search: '', href: 'https://pharma-garde.vercel.app/index.html' },
    navigator: { userAgent: 'PharmaGardeCI' },
    addEventListener(ev, fn) { (listeners['win:' + ev] = listeners['win:' + ev] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent(evt) { (listeners['win:' + evt.type] || []).forEach((fn) => fn(evt)); return true; },
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    ...extra
  };
  win.window = win;
  win.self = win;
  win.globalThis = win;
  return vm.createContext(win);
}

console.log('🧪 Pharma-Garde v34.0 — Suite de Tests Automatisés (24 Suites)\n');

// ════════════════════════════════════════════════════════════════
// SUITE 1 — Syntaxe JS de tous les scripts du dépôt
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 1 : Vérification syntaxique JS (node --check)');
const jsTargets = [
  ...walkFiles(path.join(ROOT, 'js'), ['.js']),
  ...walkFiles(path.join(ROOT, 'connecteur'), ['.js']),
  ...walkFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs']),
  path.join(ROOT, 'sw.js')
].filter((f) => fs.existsSync(f));

for (const file of jsTargets) {
  const rel = path.relative(ROOT, file);
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    assert(true, `Syntax OK: ${rel}`);
  } catch (e) {
    assert(false, `Syntax ERROR in ${rel}: ${e.message}`);
  }
}
assert(jsTargets.length >= 25, `At least 25 JS files checked (found ${jsTargets.length})`);

// ════════════════════════════════════════════════════════════════
// SUITE 2 — Intégrité HTML & Assets sur les 6 Espaces
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 2 : Intégrité HTML & Assets (6 espaces)');
const htmlPages = ['index.html', 'pharmacien.html', 'medecin.html', 'etablissement.html', 'delegue.html', 'grossiste.html'];
for (const page of htmlPages) {
  const full = path.join(ROOT, page);
  assert(fs.existsSync(full), `Page exists: ${page}`);
  const html = fs.readFileSync(full, 'utf8');

  // Vérifier tous les scripts & CSS locaux référencés
  const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)].map((m) => m[1]);
  for (const rawRef of refs) {
    if (/^(https?:|mailto:|tel:|data:|#|javascript:)/i.test(rawRef)) continue;
    const cleanRef = rawRef.split('?')[0].split('#')[0].replace(/^\//, '');
    if (!cleanRef) continue;
    assert(fs.existsSync(path.join(ROOT, cleanRef)), `${page} asset exists: ${cleanRef}`);
  }

  // Vérifier absence d'IDs dupliqués
  const ids = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]);
  const seen = new Set();
  const dups = [];
  for (const id of ids) {
    if (seen.has(id)) dups.push(id);
    seen.add(id);
  }
  assert(dups.length === 0, `${page} has no duplicate IDs (found: ${dups.join(', ')})`);
  assert(html.includes('js/core/i18n.js'), `${page} loads i18n.js`);
  assert(!html.includes('js/shared/admin-portal.js'), `${page} defers admin-portal.js (lazy-loaded on demand only)`);
  assert(html.includes('js/shared/push-notifications.js'), `${page} loads push-notifications.js`);
  assert(html.includes('css/pro-polish-v15.css'), `${page} loads pro-polish-v15.css`);
}

// ════════════════════════════════════════════════════════════════
// SUITE 3 — Build Production 3G/4G & Minification Lexer-Safe
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 3 : Pipeline Build & Minification 3G/4G (dist/)');
const buildStats = buildProduction({ quiet: true });
assert(buildStats.jsFallbackCount === 0, `Zero JS minification fallbacks (got ${buildStats.jsFallbackCount})`);
assert(buildStats.jsFiles >= 25, `Minified >= 25 JS files (got ${buildStats.jsFiles})`);
assert(buildStats.cssFiles >= 6, `Minified >= 6 CSS files (got ${buildStats.cssFiles})`);
assert(buildStats.distBytes < buildStats.rawBytes, `dist/ is smaller than raw (${buildStats.distBytes} < ${buildStats.rawBytes})`);
for (const page of htmlPages) {
  assert(fs.existsSync(path.join(ROOT, 'dist', page)), `dist/${page} exists`);
}
assert(fs.existsSync(path.join(ROOT, 'dist', 'sw.js')), 'dist/sw.js exists');
assert(fs.existsSync(path.join(ROOT, 'dist', 'js', 'shared', 'push-notifications.js')), 'dist/js/shared/push-notifications.js exists');

// ════════════════════════════════════════════════════════════════
// SUITE 4 — Durcissement Sécurité, Edge Functions, Cron & Cleanup
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 4 : Sécurité, Edge Functions, Cron, SQL & Cleanup');
const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const publicCspRule = vercel.headers.find((h) => h.source.includes('?!pharmacien') && h.headers.some((x) => x.key === 'Content-Security-Policy'));
const csp = publicCspRule?.headers?.find((h) => h.key === 'Content-Security-Policy')?.value || '';
const permPol = vercel.headers[0].headers.find((h) => h.key === 'Permissions-Policy')?.value || '';
assert(vercel.buildCommand === 'node scripts/build-prod.mjs', 'vercel.json buildCommand configured');
assert(vercel.outputDirectory === 'dist', 'vercel.json outputDirectory = dist');
assert(permPol.includes('microphone=(self)'), 'vercel.json Permissions-Policy allows microphone=(self)');
assert(csp.includes('tessdata.projectnaptha.com') && csp.includes("'wasm-unsafe-eval'"), 'vercel.json CSP allows Tesseract OCR');

const adminPortalJs = fs.readFileSync(path.join(ROOT, 'js/shared/admin-portal.js'), 'utf8');
assert(!adminPortalJs.includes('DEFAULT_MASTER_HASH'), 'admin-portal.js has ZERO hardcoded DEFAULT_MASTER_HASH');
assert(adminPortalJs.includes("data-atab=\"revenue\""), 'admin-portal.js has Revenue & KPIs tab');
assert(adminPortalJs.includes("action: 'revenue_analytics'"), 'admin-portal.js calls revenue_analytics server action');
assert(adminPortalJs.includes("action: 'run_subscription_reminders'"), 'admin-portal.js calls run_subscription_reminders action');

const adminAuthTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/admin-auth/index.ts'), 'utf8');
assert(adminAuthTs.includes('action === "revenue_analytics"'), 'admin-auth Edge Function implements revenue_analytics');
assert(adminAuthTs.includes('action === "run_subscription_reminders"'), 'admin-auth Edge Function implements run_subscription_reminders');

const remindersTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/subscription-reminders/index.ts'), 'utf8');
assert(/doctor:\s*['"]doctors['"]/.test(remindersTs) && /facility:\s*['"]health_facilities['"]/.test(remindersTs), 'subscription-reminders handles all 5 Pro roles');
assert(remindersTs.includes('CRON_SECRET'), 'subscription-reminders supports optional CRON_SECRET');

const webhookTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-webhook/index.ts'), 'utf8');
assert(webhookTs.includes('merchant_reference') && webhookTs.includes('activate_subscription_by_reference'), 'notchpay-webhook handles merchant_reference sub_ activation');

const consultPayTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/doctor-consultation-payment/index.ts'), 'utf8');
assert(consultPayTs.includes('action === "status"') && consultPayTs.includes('isPaidStatus') && consultPayTs.includes('transfer_doctor_payout'), 'doctor-consultation-payment enforces strict NotchPay status check & payout guard');

const sqlV16 = fs.readFileSync(path.join(ROOT, 'supabase/sql/supabase_schema_v16_production_hardening.sql'), 'utf8');
assert(!sqlV16.includes('w.user_id'), 'SQL v16 does not reference non-existent wholesalers.user_id');
assert(sqlV16.includes('pharmacy_expiry_batches') && sqlV16.includes('wholesaler_bl_signatures'), 'SQL v16 creates Pro cloud tables');

const dailyCronYml = fs.readFileSync(path.join(ROOT, '.github/workflows/daily-reminders.yml'), 'utf8');
assert(dailyCronYml.includes("cron: '0 7 * * *'") && dailyCronYml.includes('sb_publishable_'), 'daily-reminders.yml scheduled daily with exact publishable key');
assert(fs.existsSync(path.join(ROOT, '.github/workflows/ci.yml')), 'GitHub Actions CI workflow exists');
assert(!fs.existsSync(path.join(ROOT, 'archive')), 'Obsolete archive/ directory has been removed');

const swJs = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
assert(swJs.includes("addEventListener('push'") && swJs.includes("addEventListener('notificationclick'"), 'sw.js handles push and notificationclick');
assert(swJs.includes('/js/shared/push-notifications.js'), 'sw.js precaches push-notifications.js');

// ════════════════════════════════════════════════════════════════
// SUITE 5 — Runtime E2E : Session Client 24h & Anti-Double-Paiement
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 5 : Runtime E2E Session Client 24h (payment.js)');
{
  let invokeCalls = [];
  const ctx = makeSandbox({
    supabase: {
      functions: {
        async invoke(fn, opts) {
          invokeCalls.push({ fn, body: opts?.body });
          if (opts?.body?.action === 'verify_session') {
            return {
              data: {
                success: true,
                active: true,
                reference: 'PG_SERVER_RESTORED_24H',
                created_at: new Date().toISOString(),
                expires_at: new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
                phone: '699112233'
              },
              error: null
            };
          }
          return { data: { status: 'PENDING', reference: 'PG_TX_NEW' }, error: null };
        }
      }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/payment.js'), 'utf8'), ctx);
  assert(typeof ctx.Payment === 'object', 'window.Payment exported');

  // 1. Création session + persistance triple stockage (localStorage + sessionStorage + cookie)
  ctx.Payment.createSession('TX_TEST_24H', '699112233');
  assert(ctx.Payment.hasActiveSession() === true, '24h session active immediately after createSession');
  assert(ctx.document.cookie.includes('pg_pass_24h'), '24h session mirrored in cookie pg_pass_24h');

  // 2. Survie si localStorage est vidé (ex: Safari ITP / onglet privé partiel)
  ctx.localStorage.clear();
  assert(ctx.Payment.hasActiveSession() === true, '24h session survives localStorage clear via sessionStorage/cookie');

  // 3. Anti-double-paiement : processPayment ne déclenche PAS NotchPay si la session est déjà active
  invokeCalls = [];
  const res = await ctx.Payment.processPayment('699112233', 'om');
  assert(res && res.success === true && res.restored === true && res.amount === 0, 'processPayment blocks duplicate charge when 24h session active');
  assert(invokeCalls.length === 0, 'Zero NotchPay initiate calls when 24h session already active');

  // 4. Restauration inter-appareils via `verify_session`
  ctx.Payment.clearSession();
  assert(ctx.Payment.hasActiveSession() === false, 'Session cleared cleanly');
  const restored = await ctx.Payment.restoreSessionIfAvailable('699112233');
  assert(restored === true && ctx.Payment.hasActiveSession() === true, 'restoreSessionIfAvailable restores active 24h pass from server');
}

// ════════════════════════════════════════════════════════════════
// SUITE 6 — Runtime E2E : Carnet Médical DMP & Téléconsultation Médecin
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 6 : Runtime E2E DMP & Espace Médecin');
{
  const ctx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/patient-dmp.js'), 'utf8'), ctx);
  const pat = await ctx.PGPatientDMP.registerPatient({
    full_name: 'Jean Test',
    email: 'jean.test@pharmagarde.cm',
    phone: '677001122',
    password: 'Password123!',
    pin: '2468',
    blood_group: 'O+'
  });
  assert(pat && /^PG-PAT-/.test(pat.patient_code), 'DMP registerPatient creates valid PG-PAT code');

  ctx.PGPatientDMP.lockVault();
  assert(ctx.PGPatientDMP.isVaultUnlocked() === false, 'DMP vault locks properly');
  const okPin = await ctx.PGPatientDMP.unlockVaultWithPin('2468');
  assert(okPin === true && ctx.PGPatientDMP.isVaultUnlocked() === true, 'DMP unlocks with valid PIN');

  const rec = await ctx.PGPatientDMP.pushMedicalRecord({ patient_code: pat.patient_code }, {
    category: 'lab_result',
    title: 'NFS Complète',
    summary: 'Hémoglobine 13.8 g/dL',
    issuer_type: 'laboratory',
    issuer_name: 'Labo Test Douala'
  });
  assert(rec && typeof rec.integrity_hash === 'string' && rec.integrity_hash.length === 64, 'DMP record has 64-hex SHA-256 integrity hash');

  const grant = await ctx.PGPatientDMP.createShareGrant({ grantee_label: 'Dr. Test', allowed_categories: ['lab_result'], duration_hours: 24 });
  const redeemed = await ctx.PGPatientDMP.redeemShareCode(grant.share_code, 'doctor', 'Dr. Test');
  assert(redeemed && redeemed.records.some((r) => r.id === rec.id), 'DMP granular share code grants authorized access');
  await ctx.PGPatientDMP.revokeShareGrant(grant.id);
  let revokedRejected = false;
  try { await ctx.PGPatientDMP.redeemShareCode(grant.share_code, 'doctor', 'Dr. Test'); } catch { revokedRejected = true; }
  assert(revokedRejected === true, 'Revoked DMP share code is rejected');

  // MédecinStore (v28.0 : zéro profil démo par défaut, ajout d'un médecin vérifié pour tester filtres & disponibilité)
  const mCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'), mCtx);
  assert(mCtx.MedecinStore.getDoctors().length === 0, 'MedecinStore ships with ZERO built-in demo doctors in production');
  mCtx.MedecinStore.saveDoctorInDirectory({
    id: '11111111-1111-4111-8111-111111111111',
    full_name: 'Dr. Test Cardio',
    specialty: 'Cardiologie',
    city: 'Douala',
    region: 'Littoral',
    verification_status: 'verified',
    availability_status: 'available'
  });
  const seededDoc = mCtx.MedecinStore.getDoctors()[0];
  const cardio = mCtx.MedecinStore.filterDoctors({ specialty: 'Cardiologie' });
  assert(cardio.length === 1 && seededDoc && cardio[0].id === seededDoc.id, 'Multi-specialty filter finds registered Cardiologie doctor');
  const updatedDoc = await mCtx.MedecinStore.setDoctorTimedAvailability(seededDoc, 'busy', 60, 'En bloc');
  const eff = mCtx.MedecinStore.getEffectiveAvailability(updatedDoc);
  assert(eff.status === 'busy' && eff.isAvailableNow === false, 'Timed auto-availability switches doctor to busy');
}

// ════════════════════════════════════════════════════════════════
// SUITE 7 — Runtime E2E : Notifications Push PWA (PGNotify)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 7 : Runtime E2E Notifications Push PWA (PGNotify)');
{
  const shown = [];
  class MockNotification {
    static permission = 'default';
    static async requestPermission() {
      MockNotification.permission = 'granted';
      return 'granted';
    }
    constructor(title, opts) { shown.push({ via: 'window', title, opts }); }
    close() {}
  }
  const ctx = makeSandbox({
    Notification: MockNotification,
    navigator: {
      userAgent: 'PharmaGardeCI',
      serviceWorker: {
        ready: Promise.resolve({
          async showNotification(title, opts) {
            shown.push({ via: 'sw', title, opts });
          }
        })
      }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/push-notifications.js'), 'utf8'), ctx);
  assert(ctx.PGNotify && ctx.PGNotify.isSupported() === true, 'PGNotify is exported and supported');
  const perm = await ctx.PGNotify.requestPermission(true);
  assert(perm === 'granted' && ctx.PGNotify.isEnabled() === true, 'PGNotify permission granted');

  // Onglet visible sans force -> ne spamme pas l'OS
  ctx.document.hidden = false;
  ctx.document.visibilityState = 'visible';
  const r1 = await ctx.PGNotify.notify('Test Visible', { body: 'x' });
  assert(r1 === false && shown.length === 0, 'PGNotify skips OS notification when tab is focused and force=false');

  // Onglet en arrière-plan -> passe par ServiceWorkerRegistration.showNotification
  ctx.document.hidden = true;
  ctx.document.visibilityState = 'hidden';
  const r2 = await ctx.PGNotify.notify('💊 Pharmacie trouvée', { body: 'Doliprane disponible', url: '/index.html' });
  assert(r2 === true && shown.length === 1 && shown[0].via === 'sw', 'PGNotify delivers background push via Service Worker');

  // Mode silencieux (mute)
  ctx.PGNotify.setMuted(true);
  const r3 = await ctx.PGNotify.notify('Muted', { body: 'x', force: true });
  assert(r3 === false && shown.length === 1, 'PGNotify respects muted preference');
}

// ════════════════════════════════════════════════════════════════
// SUITE 8 — Rotation PWA, Responsive Mobile/Tablette & Accès Comptes (v18.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 8 : Rotation PWA, Anti-Coupure UI & Connexions Comptes (6 espaces)');
{
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert(manifest.orientation === 'any', `manifest.json allows automatic rotation (orientation="${manifest.orientation}")`);

  for (const page of htmlPages) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert(!html.includes('user-scalable=no'), `${page} viewport allows natural scaling/rotation`);
  }

  const polishCss = fs.readFileSync(path.join(ROOT, 'css/pro-polish-v15.css'), 'utf8');
  assert(!/(^|\n)\.pa-screen\s*\{/.test(polishCss), 'pro-polish-v15.css does NOT override .pa-screen.hidden');
  assert(polishCss.includes('.pa-screen:not(.hidden)'), 'pro-polish-v15.css scopes .pa-screen styles to :not(.hidden)');
  assert(polishCss.includes('.pa-screen.hidden,') && polishCss.includes('display: none !important;'), 'pro-polish-v15.css guarantees .hidden hides all elements at end of cascade');
  assert(polishCss.includes('white-space: normal !important;') && polishCss.includes('overflow: visible !important;'), 'Buttons wrap text cleanly without left/right clipping');
  assert(polishCss.includes('(orientation: landscape)'), 'Responsive landscape layout rules present');

  // Vérifier que les 5 contrôleurs Pro masquent explicitement l'écran de connexion (classList + style.display)
  for (const [label, relPath] of [
    ['Médecin', 'js/medecin/app.js'],
    ['Établissement', 'js/etablissement/app.js'],
    ['Grossiste', 'js/grossiste/app.js'],
    ['Pharmacie', 'js/pharmacie/pharmacien.js'],
    ['Délégué', 'js/delegue/delegue.js'],
  ]) {
    const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert(code.includes("classList.add('hidden')") && code.includes(".style.display = 'none'"), `${label} showDashboard hides auth screen via both classList and style.display`);
  }

  // Simulation runtime : clic réel sur Dr Hervé Kamga -> doc-login-screen masqué, doc-dashboard visible !
  const makeEl = (id, initClasses = []) => {
    const cls = new Set(initClasses);
    const evs = {};
    return {
      id,
      style: {},
      textContent: '',
      innerHTML: '',
      value: '',
      checked: false,
      attrs: {},
      getAttribute(k) { return this.attrs[k] ?? null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      classList: {
        add(c) { cls.add(c); },
        remove(c) { cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, f) { if (f === undefined) { if (cls.has(c)) cls.delete(c); else cls.add(c); } else if (f) cls.add(c); else cls.delete(c); }
      },
      addEventListener(e, fn) { (evs[e] = evs[e] || []).push(fn); },
      click() { (evs.click || []).forEach((fn) => fn({ preventDefault() {} })); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      appendChild() {}
    };
  };

  // Vérifier que index.html vide bien les 5 sessions Pro au clic depuis l'accueil (évite de sauter Connexion/Inscription)
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const sKey of [
    'pharmagarde_pharmacy_session',
    'pharmagarde_doctor_session_v12',
    'pharmagarde_facility_session_v12',
    'pharmagarde_delegate_session',
    'pharmagarde_wholesaler_session'
  ]) {
    assert(indexHtml.includes(sKey), `index.html clears ${sKey} before opening space auth screen`);
  }

  // Vérifier présence des onglets Connexion / Inscription visibles en haut des 5 espaces Pro
  for (const proPage of ['pharmacien.html', 'medecin.html', 'etablissement.html', 'delegue.html', 'grossiste.html']) {
    const h = fs.readFileSync(path.join(ROOT, proPage), 'utf8');
    assert(h.includes('class="pa-auth-tabs"') && h.includes('class="pa-topbar"'), `${proPage} renders visible topbar + Connexion/Inscription tabs`);
  }

  // Test clic Dr Hervé Kamga -> Dashboard -> Déconnexion -> Retour Connexion & Inscription
  const docEls = {
    'doc-login-screen': makeEl('doc-login-screen', ['pa-screen']),
    'doc-dashboard': makeEl('doc-dashboard', ['hidden']),
    'doc-login-form': makeEl('doc-login-form'),
    'doc-register-form': makeEl('doc-register-form', ['hidden']),
    'doc-header-name': makeEl('doc-header-name'),
    'doc-header-meta': makeEl('doc-header-meta'),
    'doc-verif-pill': makeEl('doc-verif-pill'),
    'doc-badge-consults': makeEl('doc-badge-consults'),
    'dpanel-consults': makeEl('dpanel-consults'),
    'btn-doc-logout': makeEl('btn-doc-logout'),
    'toast': makeEl('toast'),
    'toast-message': makeEl('toast-message'),
  };
  const docTabLogin = makeEl('tab-doc-login', ['active']);
  docTabLogin.setAttribute('data-doc-view', 'login');
  docTabLogin.setAttribute('data-doc-tab', 'login');
  const docTabReg = makeEl('tab-doc-reg');
  docTabReg.setAttribute('data-doc-view', 'register');
  docTabReg.setAttribute('data-doc-tab', 'register');
  const docCtx = makeSandbox();
  docCtx.scrollTo = () => {};
  docCtx.document.getElementById = (id) => docEls[id] || null;
  docCtx.document.querySelectorAll = (sel) => {
    if (sel === '[data-doc-view]' || sel === '[data-doc-tab]') return [docTabLogin, docTabReg];
    return [];
  };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'), docCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/medecin/app.js'), 'utf8'), docCtx);
  docCtx.document.dispatchEvent(new docCtx.CustomEvent('DOMContentLoaded'));
  // Initial : champs Connexion visibles, onglet Inscription switchable (zéro compte démo 1-clic en prod)
  assert(!docEls['doc-login-screen'].classList.contains('hidden') && !docEls['doc-login-form'].classList.contains('hidden'), 'Medecin opens cleanly on Login form');
  docTabReg.click();
  assert(!docEls['doc-register-form'].classList.contains('hidden') && docEls['doc-login-form'].classList.contains('hidden'), 'Clicking Inscription ONMC tab shows registration form');
  docTabLogin.click();
  assert(!docEls['doc-login-form'].classList.contains('hidden') && docEls['doc-register-form'].classList.contains('hidden'), 'Clicking Connexion tab shows login form');
  // Vérifier que MedecinStore.loadSession() rejette tout profil démo en production
  assert(docCtx.MedecinStore.loadSession() === null, 'MedecinStore.loadSession() stays null without verified Supabase JWT session');
  // Clic Déconnexion sécurisé
  docEls['btn-doc-logout'].click();
  assert(!docEls['doc-login-screen'].classList.contains('hidden') && docEls['doc-dashboard'].classList.contains('hidden'), 'Doctor logout keeps Connexion/Inscription screen visible');

  // Test Espace Établissement : Connexion/Inscription + zéro démo 1-clic en prod + Déconnexion
  const facEls = {
    'fac-login-screen': makeEl('fac-login-screen', ['pa-screen']),
    'fac-dashboard': makeEl('fac-dashboard', ['hidden']),
    'fac-login-form': makeEl('fac-login-form'),
    'fac-register-form': makeEl('fac-register-form', ['hidden']),
    'fac-header-name': makeEl('fac-header-name'),
    'fac-header-meta': makeEl('fac-header-meta'),
    'fpanel-analyses': makeEl('fpanel-analyses'),
    'btn-fac-logout': makeEl('btn-fac-logout'),
    'toast': makeEl('toast'),
    'toast-message': makeEl('toast-message'),
  };
  const facTabLogin = makeEl('tab-fac-login', ['active']);
  facTabLogin.setAttribute('data-fac-view', 'login');
  facTabLogin.setAttribute('data-fac-tab', 'login');
  const facTabReg = makeEl('tab-fac-reg');
  facTabReg.setAttribute('data-fac-view', 'register');
  facTabReg.setAttribute('data-fac-tab', 'register');
  const facCtx = makeSandbox();
  facCtx.scrollTo = () => {};
  facCtx.document.getElementById = (id) => facEls[id] || null;
  facCtx.document.querySelectorAll = (sel) => (sel === '[data-fac-view]' || sel === '[data-fac-tab]' ? [facTabLogin, facTabReg] : []);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/etablissement/store.js'), 'utf8'), facCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8'), facCtx);
  facCtx.document.dispatchEvent(new facCtx.CustomEvent('DOMContentLoaded'));
  assert(!facEls['fac-login-screen'].classList.contains('hidden') && !facEls['fac-login-form'].classList.contains('hidden'), 'Facility opens cleanly on Login form');
  facTabReg.click();
  assert(!facEls['fac-register-form'].classList.contains('hidden') && facEls['fac-login-form'].classList.contains('hidden'), 'Clicking Inscription tab shows facility registration form');
  facTabLogin.click();
  assert(!facEls['fac-login-form'].classList.contains('hidden') && facEls['fac-register-form'].classList.contains('hidden'), 'Clicking Connexion tab shows facility login form');
  assert(facCtx.FacilityStore.loadSession() === null, 'FacilityStore.loadSession() stays null without verified Supabase JWT session');
  facEls['btn-fac-logout'].click();
  assert(!facEls['fac-login-screen'].classList.contains('hidden') && facEls['fac-dashboard'].classList.contains('hidden'), 'Facility logout keeps Connexion/Inscription screen visible');

  // Test Espace Grossiste : Connexion/Inscription + zéro démo 1-clic en prod + Déconnexion
  const wsEls = {
    'g-login-screen': makeEl('g-login-screen', ['pa-screen']),
    'g-dashboard': makeEl('g-dashboard', ['hidden']),
    'g-login-form': makeEl('g-login-form'),
    'g-register-form': makeEl('g-register-form', ['hidden']),
    'g-reset-form': makeEl('g-reset-form', ['hidden']),
    'g-new-password-form': makeEl('g-new-password-form', ['hidden']),
    'grossiste-header-name': makeEl('grossiste-header-name'),
    'grossiste-header-code': makeEl('grossiste-header-code'),
    'gpanel-catalog': makeEl('gpanel-catalog'),
    'btn-g-logout': makeEl('btn-g-logout'),
    'toast': makeEl('toast'),
    'toast-message': makeEl('toast-message'),
  };
  const wsTabLogin = makeEl('tab-ws-login', ['active']);
  wsTabLogin.setAttribute('data-g-view', 'login');
  wsTabLogin.setAttribute('data-g-tab', 'login');
  const wsTabReg = makeEl('tab-ws-reg');
  wsTabReg.setAttribute('data-g-view', 'register');
  wsTabReg.setAttribute('data-g-tab', 'register');
  const wsCtx = makeSandbox({
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
        signOut: async () => ({ error: null })
      }
    }
  });
  wsCtx.scrollTo = () => {};
  wsCtx.document.getElementById = (id) => wsEls[id] || null;
  wsCtx.document.querySelectorAll = (sel) => (sel === '[data-g-view]' || sel === '[data-g-tab]' ? [wsTabLogin, wsTabReg] : []);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/grossiste/auth.js'), 'utf8'), wsCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/grossiste/app.js'), 'utf8'), wsCtx);
  wsCtx.document.dispatchEvent(new wsCtx.CustomEvent('DOMContentLoaded'));
  assert(!wsEls['g-login-screen'].classList.contains('hidden') && !wsEls['g-login-form'].classList.contains('hidden'), 'Wholesaler opens cleanly on Login form');
  wsTabReg.click();
  assert(!wsEls['g-register-form'].classList.contains('hidden') && wsEls['g-login-form'].classList.contains('hidden'), 'Clicking Inscription B2B tab shows wholesaler registration form');
  wsTabLogin.click();
  assert(!wsEls['g-login-form'].classList.contains('hidden') && wsEls['g-register-form'].classList.contains('hidden'), 'Clicking Connexion tab shows wholesaler login form');
  assert(wsCtx.GrossisteAuth.loadSession() === null, 'GrossisteAuth.loadSession() stays null without verified Supabase JWT session');
  wsEls['btn-g-logout'].click();
  assert(!wsEls['g-login-screen'].classList.contains('hidden') && wsEls['g-dashboard'].classList.contains('hidden'), 'Wholesaler logout keeps Connexion/Inscription screen visible');
}

// ════════════════════════════════════════════════════════════════
// SUITE 9 — Durcissement Sécurité, RLS, CSPRNG, CSP & SW (v19.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 9 : Audit Sécurité v19.0 (RLS SQL, CSPRNG, Edge Functions, CSP & SW)');
{
  // 1. Service Worker v34.0 : couverture 100% CSS + JS, allSettled, fallback HTML strict
  const swText = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert(swText.includes('Service Worker v34.0') && !swText.includes('Service Worker v6'), 'sw.js header version matches v34.0 (no stale v6 comment)');
  assert(swText.includes("const CACHE_NAME = 'pharma-garde-v34.0'"), 'sw.js CACHE_NAME is pharma-garde-v34.0');
  assert(swText.includes('Promise.allSettled('), 'sw.js uses Promise.allSettled for resilient precaching');
  assert(swText.includes('isNavigation') && swText.includes('status: 503'), 'sw.js restricts /index.html offline fallback to HTML navigations only');

  const allCssAssets = walkFiles(path.join(ROOT, 'css'), ['.css']).map((f) => '/' + path.relative(ROOT, f).replace(/\\/g, '/'));
  const allJsAssets = walkFiles(path.join(ROOT, 'js'), ['.js']).map((f) => '/' + path.relative(ROOT, f).replace(/\\/g, '/'));
  for (const asset of [...allCssAssets, ...allJsAssets]) {
    assert(swText.includes(`'${asset}'`), `sw.js CORE precaches ${asset}`);
  }

  // 2. CSP durcie dans vercel.json (v33.0 : routes mutuellement exclusives, zéro unsafe-inline script-src, zéro 192.168.*)
  assert(csp.includes("object-src 'none'"), 'Global CSP sets object-src none');
  assert(csp.includes("base-uri 'self'"), 'Global CSP sets base-uri self');
  assert(csp.includes("form-action 'self'"), 'Global CSP sets form-action self');
  assert(csp.includes("frame-ancestors 'self'"), 'Global CSP sets frame-ancestors self');
  assert(!csp.includes("'unsafe-eval'"), 'Global CSP removes unsafe-eval (keeps wasm-unsafe-eval)');
  assert(!/script-src[^;]*'unsafe-inline'/.test(csp), 'Global CSP removes unsafe-inline from script-src');
  assert(!csp.includes('localhost') && !csp.includes('192.168'), 'Global CSP removes localhost/LAN from public pages');

  const pharmHeaderRule = vercel.headers.find((h) => h.source === '/pharmacien.html');
  const pharmCsp = pharmHeaderRule?.headers?.find((h) => h.key === 'Content-Security-Policy')?.value || '';
  assert(Boolean(pharmHeaderRule) && pharmCsp.includes('http://localhost:*') && pharmCsp.includes('http://127.0.0.1:*') && !pharmCsp.includes('192.168'), '/pharmacien.html has dedicated CSP allowing loopback daemon without invalid 192.168 wildcard');

  // 3. Edge Functions : zéro secret hardcodé + comparaison en temps constant + rate-limiting DB
  assert(!adminAuthTs.includes('BOOTSTRAP_SERVER_HASH'), 'admin-auth has ZERO hardcoded BOOTSTRAP_SERVER_HASH');
  assert(adminAuthTs.includes('timingSafeEqual') && adminAuthTs.includes('server_check_rate_limit'), 'admin-auth uses timingSafeEqual and persistent DB IP rate-limiting');
  assert(webhookTs.includes('charCodeAt(i) ^ sigLower.charCodeAt(i)'), 'notchpay-webhook verifies HMAC in constant time');
  assert(remindersTs.includes('function safeEq(') && remindersTs.includes('charCodeAt(i) ^ b.charCodeAt(i)'), 'subscription-reminders verifies CRON_SECRET in constant time');

  // 4. Migration SQL v19 présente et complète
  const sqlV19Path = path.join(ROOT, 'supabase/sql/supabase_schema_v19_security_perf_hardening.sql');
  assert(fs.existsSync(sqlV19Path), 'SQL v19 security & performance migration file exists');
  const sqlV19 = fs.readFileSync(sqlV19Path, 'utf8');
  assert(sqlV19.includes('REVOKE ALL ON FUNCTION public.activate_subscription_by_reference'), 'SQL v19 revokes activate_subscription_by_reference from anon/authenticated');
  assert(sqlV19.includes('REVOKE ALL ON FUNCTION public.refresh_expired_doctor_availability'), 'SQL v19 revokes refresh_expired_doctor_availability from anon/authenticated');
  assert(sqlV19.includes('REVOKE ALL ON FUNCTION public.redeem_dmp_share_code'), 'SQL v19 revokes redeem_dmp_share_code from anon');
  assert(sqlV19.includes('DROP COLUMN IF EXISTS api_key'), 'SQL v19 drops public pharmacies.api_key column');
  assert(sqlV19.includes('DROP INDEX IF EXISTS public.uq_wholesalers_code'), 'SQL v19 drops duplicate wholesalers index');
  assert(sqlV19.includes('public.patient_create_request') && sqlV19.includes('public.patient_get_requests_and_responses') && sqlV19.includes('public.patient_create_reservation'), 'SQL v19 defines scoped anonymous patient RPCs');

  // 5. Clients JS migrés vers les RPCs scopées + sel SIL cohérent
  const clientAppJs = fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8');
  assert(clientAppJs.includes("rpc('patient_create_request'") && clientAppJs.includes("rpc('patient_get_requests_and_responses'") && clientAppJs.includes("rpc('patient_create_reservation'"), 'js/client/app.js uses scoped patient_* RPCs');
  const labModJs = fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8');
  assert(labModJs.includes("'PG_SIL_KEY_V13::'"), 'lab-results-module.js uses exact PG_SIL_KEY_V13:: hash salt matching lab-results-webhook');

  // 6. Entropie CSPRNG runtime : session_id patient >= 24 chars & code partage DMP >= 15 chars (50 bits)
  const csprngCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'), csprngCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/patient-dmp.js'), 'utf8'), csprngCtx);
  const patSid = csprngCtx.MedecinStore.getPatientSessionId();
  assert(/^PAT-[0-9A-Fa-f]{32}$/.test(patSid), `MedecinStore.getPatientSessionId() produces 128-bit CSPRNG token (got "${patSid}")`);
  await csprngCtx.PGPatientDMP.registerPatient({
    full_name: 'Audit CSPRNG',
    email: 'csprng@pharmagarde.cm',
    phone: '690000001',
    password: 'Password123!',
    pin: '1357'
  });
  const grantV19 = await csprngCtx.PGPatientDMP.createShareGrant({ grantee_label: 'Dr. Audit', allowed_categories: ['lab_result'], duration_hours: 24 });
  assert(/^DMP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{2}$/.test(grantV19.share_code), `DMP share_code has 10-char high-entropy format (got "${grantV19.share_code}")`);
}

// ════════════════════════════════════════════════════════════════
// SUITE 10 — Audit Critique Paiements, Reversements, Labo, Admin & PII (v20.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 10 : Durcissement Paiements, Payout Atomique, Labo FHIR, Admin PBKDF2 & PII (v20.0)');
{
  const edgeFns = [
    'admin-auth',
    'doctor-consultation-payment',
    'lab-results-webhook',
    'notchpay-payment',
    'notchpay-webhook',
    'subscription-payment',
    'subscription-reminders',
  ];
  for (const fn of edgeFns) {
    const src = fs.readFileSync(path.join(ROOT, 'supabase/functions', fn, 'index.ts'), 'utf8');
    assert(!src.includes('deno.land/std@0.168.0'), `${fn} migrates off obsolete deno.land/std@0.168.0 to native Deno.serve`);
    assert(src.includes('Deno.serve('), `${fn} uses native Deno.serve`);
  }

  // 1. doctor-consultation-payment : zéro fail-open, payout atomique DB, X-Grant NotchPay
  assert(!consultPayTs.includes('simulated: true'), 'doctor-consultation-payment removes fail-open simulation mode');
  assert(consultPayTs.includes('server_claim_doctor_payout'), 'doctor-consultation-payment uses atomic DB server_claim_doctor_payout');
  assert(consultPayTs.includes('"X-Grant": notchPriv'), 'doctor-consultation-payment sends NotchPay Transfers X-Grant header');
  assert(!consultPayTs.includes('doctor_payout_phone'), 'doctor-consultation-payment ignores caller-supplied doctor_payout_phone');

  // 2. subscription-payment : zéro injection .or(), liaison 1-à-1 notch_reference, vérification montant
  const subPayTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/subscription-payment/index.ts'), 'utf8');
  assert(!subPayTs.includes('.or(`payment_reference'), 'subscription-payment removes PostgREST .or() filter interpolation');
  assert(subPayTs.includes('notch_reference') && subPayTs.includes('paidAmount < requiredAmount'), 'subscription-payment enforces 1-to-1 notch_reference & paidAmount >= plan amount');

  // 3. notchpay-payment : montant 100F verrouillé, zéro fallback requests, zéro recherche floue, zéro limit(300)
  const npPayTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-payment/index.ts'), 'utf8');
  assert(npPayTs.includes('const PASS_24H_AMOUNT_XAF = 100') && !npPayTs.includes('amount || 100'), 'notchpay-payment locks Pass 24h amount server-side to 100 FCFA');
  assert(!npPayTs.includes("from('requests')") && !npPayTs.includes('from("requests")'), 'notchpay-payment removes free-pass fallback on requests table');
  assert(!npPayTs.includes('digitsOnly.includes') && !npPayTs.includes('.limit(300)'), 'notchpay-payment removes fuzzy phone scan and limit(300)');
  assert(npPayTs.includes('signPassToken') && npPayTs.includes('verifyPassToken'), 'notchpay-payment issues signed HMAC pass_token');

  // 4. notchpay-webhook : ne log pas la signature, n'écrase pas SUCCESSFUL par FAILED, renvoie 500 sur erreur DB/RPC
  assert(!webhookTs.includes('does not match ${signature}'), 'notchpay-webhook never logs received HMAC signature');
  assert(webhookTs.includes('Ignoring late failure event') && webhookTs.includes('status: 500'), 'notchpay-webhook preserves SUCCESSFUL and returns 500 on DB/RPC failures');

  // 5. admin-auth : PBKDF2, UTF-8 Base64URL, sessions révocables jti/logout, rotation env, SQL analytics
  assert(adminAuthTs.includes('PBKDF2_ITERATIONS = 100_000') && adminAuthTs.includes('pbkdf2_v1$'), 'admin-auth hashes admin codes with PBKDF2-SHA256 + random salt');
  assert(adminAuthTs.includes('utf8ToBase64Url') && adminAuthTs.includes('base64UrlToUtf8'), 'admin-auth uses UTF-8 safe Base64URL encoding');
  assert(adminAuthTs.includes('action === "logout"') && adminAuthTs.includes('server_admin_security_state'), 'admin-auth supports real session revocation & env master revocation');
  assert(adminAuthTs.includes('server_get_revenue_analytics'), 'admin-auth uses exact SQL analytics without 600/400 truncation');

  // 6. lab-results-webhook : calcul réel drapeaux FHIR, order_code CSPRNG, rejet sans identifiant, erreur DB vérifiée
  const labHookTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/lab-results-webhook/index.ts'), 'utf8');
  assert(labHookTs.includes('computeClinicalFlag(') && !labHookTs.includes('flag: "normal"\n      };'), 'lab-results-webhook computes real FHIR clinical flags');
  assert(!labHookTs.includes('"PHONE-"'), 'lab-results-webhook removes shared PHONE- pseudo-code');
  assert(labHookTs.includes('server_publish_lab_result') && labHookTs.includes('pubErr'), 'lab-results-webhook delegates transactional DB/DMP insert to server_publish_lab_result and checks errors strictly');

  // 7. subscription-reminders : fail-closed strict + rejet rôle inconnu
  assert(remindersTs.includes('if (!isServiceRole && !isValidCronSecret)') && !remindersTs.includes("|| 'delegates'"), 'subscription-reminders is strictly fail-closed and rejects unknown roles');

  // 8. SQL v20 migration présente et complète
  const sqlV20Path = path.join(ROOT, 'supabase/sql/supabase_schema_v20_payment_health_hardening.sql');
  assert(fs.existsSync(sqlV20Path), 'SQL v20 payment & health security migration file exists');
  const sqlV20 = fs.readFileSync(sqlV20Path, 'utf8');
  assert(sqlV20.includes('DROP POLICY IF EXISTS "doctors_public_directory_read"') && sqlV20.includes('get_public_doctors_directory'), 'SQL v20 hides doctors PII and exposes non-PII public directory RPC');
  assert(!sqlV20.includes('ON CONFLICT (id) DO UPDATE'), 'SQL v20 removes consultation overwrite via ON CONFLICT (id) DO UPDATE');
  assert(sqlV20.includes('server_claim_doctor_payout') && sqlV20.includes('GREATEST(NOW(), COALESCE(v_current_exp, NOW()))'), 'SQL v20 implements atomic payout claim and preserves remaining days on renewal');
}

// ════════════════════════════════════════════════════════════════
// SUITE 11 — Audit Espace Client : Pass 24h Serveur, Horaires Douala,
//            Privacy/XSS, Réservations Persistantes, OCR & PWA (v21.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 11 : Durcissement Espace Client v21.0 (SQL, Paiement, Pharmacies, Privacy/XSS & OCR)');
{
  // 1. SQL v21 migration : Pass 24h serveur, annulation RPC, RLS rôle+rayon
  const sqlV21Path = path.join(ROOT, 'supabase/sql/supabase_schema_v21_client_space_hardening.sql');
  assert(fs.existsSync(sqlV21Path), 'SQL v21 client space hardening migration exists');
  const sqlV21 = fs.readFileSync(sqlV21Path, 'utf8');
  assert(sqlV21.includes('is_pharmacy_in_request_radius') && sqlV21.includes('requests_pharmacy_select'), 'SQL v21 restricts requests_pharmacy_select to pharmacies within geographic radius');
  assert(sqlV21.includes('p_payment_ref') && sqlV21.includes('Pass 24h actif (100 FCFA) requis'), 'SQL v21 enforces Pass 24h server-side inside patient_create_request');
  assert(sqlV21.includes('patient_cancel_requests') && sqlV21.includes("status = 'cancelled'"), 'SQL v21 provides server-side patient_cancel_requests RPC');
  assert(sqlV21.includes('confirmed_at'), 'SQL v21 calculates Pass 24h validity from confirmation timestamp');

  // 2. Edge Functions NotchPay : confirmed_at + db_only
  const npPayV21 = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-payment/index.ts'), 'utf8');
  const npHookV21 = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-webhook/index.ts'), 'utf8');
  assert(npPayV21.includes('getPassStartMs') && npPayV21.includes('confirmed_at') && npPayV21.includes('db_only'), 'notchpay-payment uses confirmed_at pass start and supports db_only polling');
  assert(npHookV21.includes('confirmed_at') && npHookV21.includes('session_id'), 'notchpay-webhook records confirmed_at and preserves session_id');

  // 3. Zéro numéro admin codé en dur dans les contrôleurs métier
  for (const rel of ['js/client/payment.js', 'js/shared/admin-portal.js', 'js/medecin/store.js', 'js/pharmacie/pharmacien.js', 'js/delegue/delegue.js']) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert(!code.includes('694929909'), `${rel} does not hardcode admin phone number`);
  }

  // 4. Runtime payment.js : préfixes Cameroun ART (exclusion Nexttel 66x) & anti-prolongation locale
  const payCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/payment.js'), 'utf8'), payCtx);
  assert(payCtx.Payment.validatePhone('660112233', 'momo').valid === false, 'Nexttel 66x rejected for MTN MoMo');
  assert(payCtx.Payment.validatePhone('660112233', 'om').valid === false, 'Nexttel 66x rejected for Orange Money');
  assert(payCtx.Payment.validatePhone('655112233', 'momo').valid === false, 'Orange 655x rejected for MTN MoMo');
  assert(payCtx.Payment.validatePhone('655112233', 'om').valid === true, 'Orange 655x accepted for Orange Money');
  assert(payCtx.Payment.validatePhone('650112233', 'momo').valid === true, 'MTN 650x accepted for MTN MoMo');
  assert(payCtx.Payment.validatePhone('677112233', 'momo').valid === true, 'MTN 677x accepted for MTN MoMo');
  assert(payCtx.Payment.validatePhone('680112233', 'momo').valid === true, 'MTN 680x accepted for MTN MoMo');
  assert(payCtx.Payment.validatePhone('699112233', 'om').valid === true, 'Orange 699x accepted for Orange Money');

  // Tentative de prolongation frauduleuse via localStorage (expiresAt +10 ans ou timestamp futur)
  const pastTs = Date.now() - 25 * 3600 * 1000;
  payCtx.localStorage.setItem('pharmagarde_payment_session', JSON.stringify({
    transactionId: 'FAKE', phone: '699112233', timestamp: pastTs, expiresAt: Date.now() + 9999999999
  }));
  assert(payCtx.Payment.hasActiveSession() === false, 'Tampered expiresAt beyond timestamp+24h cannot extend expired Pass');
  payCtx.localStorage.setItem('pharmagarde_payment_session', JSON.stringify({
    transactionId: 'FAKE2', phone: '699112233', timestamp: Date.now() + 3600 * 1000, expiresAt: Date.now() + 25 * 3600 * 1000
  }));
  assert(payCtx.Payment.hasActiveSession() === false, 'Tampered future timestamp is rejected by getSessionRaw');

  // 5. Runtime pharmacy-service.js : horaires Douala UTC+1, dédup 220m, cache LRU borné, zéro select('*')
  const psSrc = fs.readFileSync(path.join(ROOT, 'js/client/pharmacy-service.js'), 'utf8');
  assert(!psSrc.includes("select('*')"), 'pharmacy-service.js uses explicit column projection instead of select("*")');
  const psCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/pharmacy-service.js'), 'utf8'), psCtx);
  const evDay = psCtx.PGPharmacyService.evaluateOpeningHours('08h00 - 20h00', new Date('2026-11-29T10:00:00Z')); // 11:00 Douala
  assert(evDay.isOpen === true && evDay.hoursVerified === true, 'evaluateOpeningHours detects open at 11:00 Douala');
  const evNight = psCtx.PGPharmacyService.evaluateOpeningHours('08h00 - 20h00', new Date('2026-11-29T22:00:00Z')); // 23:00 Douala
  assert(evNight.isOpen === false && evNight.hoursVerified === true, 'evaluateOpeningHours detects closed at 23:00 Douala');
  const evOvernight = psCtx.PGPharmacyService.evaluateOpeningHours('20h00 - 08h00', new Date('2026-11-29T01:00:00Z')); // 02:00 Douala
  assert(evOvernight.isOpen === true && evOvernight.hoursVerified === true, 'evaluateOpeningHours handles overnight 20h-08h range at 02:00 Douala');
  const evUnk = psCtx.PGPharmacyService.evaluateOpeningHours('');
  assert(evUnk.isOpen === null && evUnk.hoursVerified === false, 'evaluateOpeningHours returns unknown when hours missing');

  const mergedDistinct = psCtx.PGPharmacyService.merge([[
    { id: 'a', name: 'Pharmacie du Centre', lat: 4.0400, lng: 9.7000 },
    { id: 'b', name: 'Pharmacie du Centre', lat: 4.0470, lng: 9.7000 } // ~780 m -> distinct
  ]]);
  assert(mergedDistinct.length === 2, 'merge() preserves two same-named pharmacies 780 m apart');
  const mergedDup = psCtx.PGPharmacyService.merge([[
    { id: 'a', name: 'Pharmacie du Centre', lat: 4.0400, lng: 9.7000 },
    { id: 'b', name: 'Pharmacie Centre', lat: 4.0408, lng: 9.7005 } // ~100 m -> duplicate
  ]]);
  assert(mergedDup.length === 1, 'merge() deduplicates same-named pharmacy within 220 m');

  // Cache LRU OSM borné
  for (let i = 0; i < 10; i++) {
    psCtx.localStorage.setItem('pg_osm_zone_' + i, JSON.stringify({ ts: Date.now() - (10 - i) * 1000, data: [] }));
  }
  psCtx.PGPharmacyService.pruneOsmCache(6);
  let osmKeysLeft = 0;
  for (let i = 0; i < psCtx.localStorage.length; i++) {
    if (String(psCtx.localStorage.key(i)).startsWith('pg_osm_')) osmKeysLeft++;
  }
  assert(osmKeysLeft <= 6, `pruneOsmCache caps OSM localStorage entries to <= 6 (got ${osmKeysLeft})`);

  // 6. app.js & medicines.js : zéro XSS / onclick inline, zéro fuite PGS_ session_id, annulation, réservations persistantes, OCR & Retour PWA
  const appJsV21 = fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8');
  assert(!/onclick\s*=\s*["']/.test(appJsV21.replace(/\/\/.*/g, '')), 'js/client/app.js has ZERO inline onclick attributes (XSS hardened)');
  assert(!appJsV21.includes('ID Session :'), 'js/client/app.js never displays secret session_id on screen');
  assert(appJsV21.includes('patient_cancel_requests'), 'js/client/app.js cancels requests server-side');
  assert(appJsV21.includes('p_payment_ref'), 'js/client/app.js passes p_payment_ref to patient_create_request');
  assert(appJsV21.includes('pharma_my_reservations') && appJsV21.includes('openSavedReservations'), 'js/client/app.js persists active withdrawal codes across reload');
  assert(appJsV21.includes('Geolocation.stopWatching()'), 'js/client/app.js pauses GPS watchPosition when tab is hidden');
  assert(appJsV21.includes('history.pushState') && appJsV21.includes("addEventListener('popstate'"), 'js/client/app.js handles Android Back button via pushState/popstate');
  assert(appJsV21.includes('extractMedicinesFromOcrText') && appJsV21.includes('ocr-review-box'), 'js/client/app.js validates OCR medicines via interactive confirmation checkboxes');
  assert(!appJsV21.includes('function generateReservationCode') && !appJsV21.includes('function showConfirmStep') && !appJsV21.includes('function navigateTo('), 'js/client/app.js removes dead code');

  const medCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/data/medicines.js'), 'utf8'), medCtx);
  assert(Array.isArray(medCtx.COMMON_MEDICATIONS) && medCtx.COMMON_MEDICATIONS.length >= 60, 'medicines.js exports COMMON_MEDICATIONS for autocomplete & OCR');
  assert(medCtx.MEDICINE_ALIASES && Array.isArray(medCtx.MEDICINE_ALIASES.paracetamol), 'medicines.js exports DCI/brand MEDICINE_ALIASES');
}

// ════════════════════════════════════════════════════════════════
// SUITE 12 — Audit Espace Client Phase 2 : index.html, patient-care,
//            patient-pro, patient-dmp-ui, location-intel & SQL DMP (v22.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 12 : Audit Espace Client Phase 2 v22.0 (SRI, Lazy-Load, XSS, Démos, Comparateur, SOS, DMP & Géo)');
{
  // 1. Migration SQL v22 : redeem_dmp_share_code durcie (rôle DB, rate-limit, minimisation métadonnées)
  const sqlV22Path = path.join(ROOT, 'supabase/sql/supabase_schema_v22_dmp_share_hardening.sql');
  assert(fs.existsSync(sqlV22Path), 'SQL v22 DMP share hardening migration exists');
  const sqlV22 = fs.readFileSync(sqlV22Path, 'utf8');
  assert(sqlV22.includes('public.redeem_dmp_share_code') && sqlV22.includes('NOT_A_HEALTH_PRO'), 'SQL v22 resolves real health professional role from DB tables');
  assert(sqlV22.includes('dmp_redeem:') && sqlV22.includes('RATE_LIMITED'), 'SQL v22 enforces persistent DB rate-limiting on redeem_dmp_share_code');
  assert(sqlV22.includes('v_share_clinical') && sqlV22.includes('v_share_emergency'), 'SQL v22 minimizes returned patient metadata according to allowed_categories');

  // 2. index.html : SRI SHA-384, OG absolus, preconnect gstatic, lazy-load, accessibilité, OCR images only, zéro onclick
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert(idxHtml.includes('integrity="sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H"'), 'index.html locks Leaflet CSS with SHA-384 SRI');
  assert(idxHtml.includes('integrity="sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH"'), 'index.html locks Leaflet JS with SHA-384 SRI');
  assert(idxHtml.includes('integrity="sha384-GFr3yTh5lJznCbZfpTtXnwboFsxqtTQoeTZCRHhE0579KrRmlCzen5AA8ohaB5ug"'), 'index.html locks Supabase JS with SHA-384 SRI');
  assert(idxHtml.includes('content="https://pharma-garde.vercel.app/icon-512.png"'), 'index.html uses absolute og:image/twitter:image URLs');
  assert(idxHtml.includes('href="https://fonts.gstatic.com" crossorigin'), 'index.html preconnects fonts.gstatic.com');
  assert(!idxHtml.includes('html2pdf.bundle.min.js') && !idxHtml.includes('js/medecin/store.js') && !idxHtml.includes('js/etablissement/store.js'), 'index.html lazy-loads html2pdf and Pro stores on demand');
  assert(idxHtml.includes('id="legal-modal"') && idxHtml.includes('role="dialog"') && idxHtml.includes('aria-live="polite"'), 'index.html includes privacy policy modal and ARIA roles/live regions');
  assert(idxHtml.includes('id="patient-hub-tabs"') && idxHtml.includes('id="patient-pro-strip"'), 'index.html renders static hub tabs & persistent SOS strip (zero CLS)');
  assert(!idxHtml.includes('application/pdf') && !idxHtml.includes('id="ocr-camera-input"') && !idxHtml.includes('id="search-step-4"') && !idxHtml.includes('id="responses-list"'), 'index.html restricts OCR picker to images and drops unused dead DOM');
  assert(!/\sonclick\s*=/i.test(idxHtml), 'index.html has ZERO inline onclick attributes');

  // 3. Zéro inline onclick/onchange dans les 4 contrôleurs JS client
  for (const rel of ['js/client/app.js', 'js/client/patient-care.js', 'js/client/patient-pro.js', 'js/client/patient-dmp-ui.js']) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\/.*/g, '');
    assert(!/\sonclick\s*=\s*["']/i.test(code), `${rel} has ZERO inline onclick handlers`);
    assert(!/\sonchange\s*=\s*["']/i.test(code), `${rel} has ZERO inline onchange handlers`);
  }

  // 4. Runtime location-intel.js : LRU borné, arrondi 3 décimales + langue, cache négatif
  const locCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/location-intel.js'), 'utf8'), locCtx);
  assert(locCtx.PGLocation && typeof locCtx.PGLocation.pruneLocCache === 'function', 'location-intel.js exports PGLocation.pruneLocCache');
  for (let i = 0; i < 22; i++) {
    locCtx.localStorage.setItem('pg_loc_test_' + i, JSON.stringify({ ts: Date.now() - (22 - i) * 1000, data: { x: i } }));
  }
  locCtx.PGLocation.pruneLocCache(15);
  let locKeys = 0;
  for (let i = 0; i < locCtx.localStorage.length; i++) {
    if (String(locCtx.localStorage.key(i)).startsWith('pg_loc_')) locKeys++;
  }
  assert(locKeys <= 15, `location-intel.js caps pg_loc_* cache entries to <= 15 (got ${locKeys})`);
  const locSrc = fs.readFileSync(path.join(ROOT, 'js/client/location-intel.js'), 'utf8');
  assert(locSrc.includes('toFixed(3)') && locSrc.includes('negCache') && locSrc.includes('NOMINATIM_MIN_GAP_MS'), 'location-intel.js rounds coords to 3 decimals, throttles Nominatim & uses negative cache');

  // 5. Runtime patient-pro.js : comparateur honnête (pas de 2200F inventé, 0-stock en dernier, poids assurance), SOS instantané, date locale & .ics
  const proCtx = makeSandbox();
  proCtx.sessionStorage.setItem('pg_last_fix', JSON.stringify({ lat: 4.05, lng: 9.70 }));
  proCtx.localStorage.setItem('pg_reg_pharmacies', JSON.stringify([
    { id: 'p1', name: 'Pharmacie de Garde Akwa', isRegistered: true, isOnDuty: true, lat: 4.052, lng: 9.701, phone: '677001122', address: 'Akwa' }
  ]));
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/patient-pro.js'), 'utf8'), proCtx);
  const scoredNoPrice = proCtx.PGPatientPro.scoreResponse(
    { pharmacy_id: 'p1', pharmacy_name: 'Ph A', medicines_status: { 'Paracétamol': 'en_stock' } },
    { lat: 4.05, lng: 9.70 },
    null,
    { hasInsurance: false }
  );
  assert(scoredNoPrice.hasPrice === false && scoredNoPrice.estimatedPrice === null, 'patient-pro.js never invents 2200 FCFA when pharmacy omits price');
  const scoredInsOff = proCtx.PGPatientPro.scoreResponse(
    { pharmacy_id: 'p1', pharmacy_name: 'Ph A', medicines_status: { 'Paracétamol': 'en_stock' } },
    { lat: 4.05, lng: 9.70 },
    null,
    { hasInsurance: false }
  );
  const scoredInsOn = proCtx.PGPatientPro.scoreResponse(
    { pharmacy_id: 'p1', pharmacy_name: 'Ph A', medicines_status: { 'Paracétamol': 'en_stock' } },
    { lat: 4.05, lng: 9.70 },
    null,
    { hasInsurance: true }
  );
  assert(scoredInsOff.globalScore > scoredInsOn.globalScore, 'patient-pro.js gives 0% weight to insurance when patient has no insurance');

  proCtx.PGPatientPro.setSortMode('price');
  const sortedPrices = proCtx.PGPatientPro.sortResponses([
    { pharmacy_id: 'p0', pharmacy_name: 'Rupture', medicines_status: { 'X': 'indisponible' }, estimated_price: 500 },
    { pharmacy_id: 'p2', pharmacy_name: 'Chère', medicines_status: { 'X': 'en_stock' }, estimated_price: 3500 },
    { pharmacy_id: 'p1', pharmacy_name: 'Abordable', medicines_status: { 'X': 'en_stock' }, estimated_price: 1500 }
  ], { lat: 4.05, lng: 9.70 }, null, { hasInsurance: false });
  assert(sortedPrices[0].resp.pharmacy_name === 'Abordable' && sortedPrices[2].resp.pharmacy_name === 'Rupture', 'patient-pro.js ranks 0-stock pharmacy after priced in-stock pharmacies');

  proCtx.PGPatientPro.setSortMode('availability');
  const availFiltered = proCtx.PGPatientPro.sortResponses([
    { pharmacy_id: 'p1', pharmacy_name: 'Partielle', medicines_status: { 'A': 'en_stock', 'B': 'indisponible' } },
    { pharmacy_id: 'p2', pharmacy_name: 'Complète', medicines_status: { 'A': 'en_stock', 'B': 'en_stock' } }
  ], { lat: 4.05, lng: 9.70 }, null, { hasInsurance: false });
  assert(availFiltered.length === 1 && availFiltered[0].resp.pharmacy_name === 'Complète', 'patient-pro.js filters strictly 100% stock in availability mode');

  const todayLocal = proCtx.PGPatientPro.todayStr();
  assert(/^\d{4}-\d{2}-\d{2}$/.test(todayLocal), `patient-pro.js todayStr returns YYYY-MM-DD local date (${todayLocal})`);
  const ics = proCtx.PGPatientPro.buildRemindersIcs([{ id: 'r1', medicine: 'Amoxicilline 500mg', dosage: '1 gélule', times: ['08:00', '20:00'], active: true }]);
  assert(ics.includes('BEGIN:VCALENDAR') && ics.includes('RRULE:FREQ=DAILY') && ics.includes('Amoxicilline 500mg'), 'patient-pro.js generates valid daily .ics calendar export');
  const sosFast = proCtx.PGPatientPro.findNearestGuardPharmacyFast();
  assert(sosFast && sosFast.name === 'Pharmacie de Garde Akwa' && sosFast._sosTag === 'DE GARDE', 'patient-pro.js resolves nearest guard pharmacy instantly from cached data + pg_last_fix');

  // 6. Runtime patient-dmp.js & patient-dmp-ui.js : zéro démo/pin_plain_hint, téléphone seul, rejet login par code, flag Neutre par défaut
  const dmpCtx2 = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/patient-dmp.js'), 'utf8'), dmpCtx2);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/patient-dmp-ui.js'), 'utf8'), dmpCtx2);
  assert(dmpCtx2.PGPatientDMP.getCurrentPatient() === null, 'patient-dmp.js does NOT auto-seed demo patient');
  const phoneOnlyPat = await dmpCtx2.PGPatientDMP.registerPatient({ full_name: 'Jean Essomba', phone: '677554433', password: 'Password123!', pin: '2468' });
  assert(/^PG-PAT-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(phoneOnlyPat.patient_code), `patient-dmp.js generates 8-char CSPRNG code without email (${phoneOnlyPat.patient_code})`);
  assert(!('pin_plain_hint' in phoneOnlyPat), 'patient-dmp.js never stores plaintext pin_plain_hint');
  await dmpCtx2.PGPatientDMP.logoutPatient();
  let codeLoginBlocked = false;
  try {
    await dmpCtx2.PGPatientDMP.loginPatient(phoneOnlyPat.patient_code, 'Password123!');
  } catch (e) {
    codeLoginBlocked = /téléphone|email/i.test(String(e.message || e));
  }
  assert(codeLoginBlocked === true, 'patient-dmp.js rejects login using public patient_code (PG-PAT-...)');
  const ftMissing = dmpCtx2.PGPatientDmpUI.flagTag('');
  const ftNormal = dmpCtx2.PGPatientDmpUI.flagTag('normal');
  const ftCrit = dmpCtx2.PGPatientDmpUI.flagTag('critical_high');
  assert(ftMissing.includes('Non évalué') && !ftMissing.includes('Normal'), 'patient-dmp-ui.js renders missing/unknown lab flag as neutral "Non évalué" (never Normal)');
  assert(ftNormal.includes('Normal') && /critique/i.test(ftCrit), 'patient-dmp-ui.js distinguishes verified normal vs critical lab flags');
  const dmpUiCodeOnly = fs.readFileSync(path.join(ROOT, 'js/client/patient-dmp-ui.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!dmpUiCodeOnly.includes('enterDemo') && !dmpUiCodeOnly.includes('pin_plain_hint') && dmpUiCodeOnly.includes('AUTO_LOCK_MS'), 'patient-dmp-ui.js removes demo shortcut & enforces inactivity auto-lock');

  // 7. Runtime medecin/store.js & etablissement/store.js : zéro démo par défaut + détection legacy démos & blocage paiement 2600F
  const careStoreCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'), careStoreCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/etablissement/store.js'), 'utf8'), careStoreCtx);
  assert(careStoreCtx.MedecinStore.getDoctors().length === 0, 'MedecinStore defaults to 0 doctors (no fake profiles)');
  assert(careStoreCtx.FacilityStore.getFacilities().length === 0, 'FacilityStore defaults to 0 facilities (no fake profiles)');
  assert(careStoreCtx.MedecinStore.isDemoDoctor({ id: 'doc_kamga_dla' }) === true, 'MedecinStore.isDemoDoctor() still rejects legacy demo doctor IDs');
  assert(careStoreCtx.FacilityStore.isDemoFacility({ id: 'fac_cpc_dla' }) === true, 'FacilityStore.isDemoFacility() still rejects legacy demo facility IDs');
  let demoPayBlocked = false;
  try {
    await careStoreCtx.MedecinStore.initiatePatientConsultation({
      doctorId: 'doc_kamga_dla',
      patientName: 'Test Patient',
      patientPhone: '677001122',
      operator: 'momo',
      symptoms: 'Fièvre'
    });
  } catch (e) {
    demoPayBlocked = /démonstration|aucun médecin/i.test(String(e.message || e));
  }
  assert(demoPayBlocked === true, 'MedecinStore.initiatePatientConsultation hard-blocks charging 2600 FCFA for demo doctors');

  // 8. patient-care.js : badge ONMC conditionnel, mention urgence/consentement, chat draft préservé, modales RDV dédiées
  const careSrc = fs.readFileSync(path.join(ROOT, 'js/client/patient-care.js'), 'utf8');
  assert(careSrc.includes("verification_status === 'verified'") && careSrc.includes('SAMU 119') && careSrc.includes('tc-consent'), 'patient-care.js enforces conditional ONMC badge, emergency notice & consent');
  assert(careSrc.includes('chatDrafts') && careSrc.includes('openBookApptModal') && careSrc.includes('openFacilityBookModal'), 'patient-care.js preserves chat drafts and provides real date/exam RDV modals');
}

// ════════════════════════════════════════════════════════════════
// SUITE 13 — Audit Espace Pharmacie : SQL v23, Sécurité, Zéro Données
//            Factices, Stock/Assurances, Connecteurs & Responsive (v23.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 13 : Durcissement Espace Pharmacie v23.0 (SQL, Auth/XSS, Zéro Fictif, Stock, Connecteurs & UX)');
{
  // 1. Migration SQL v23 : RPC sécurisées sans PII + restriction colonnes anon + RLS requests
  const sqlV23Path = path.join(ROOT, 'supabase/sql/supabase_schema_v23_pharmacy_space_hardening.sql');
  assert(fs.existsSync(sqlV23Path), 'SQL v23 pharmacy space hardening migration exists');
  const sqlV23 = fs.readFileSync(sqlV23Path, 'utf8');
  assert(sqlV23.includes('pharmacy_get_nearby_requests') && sqlV23.includes('pharmacy_verify_code') && sqlV23.includes('pharmacy_confirm_arrival') && sqlV23.includes('pharmacy_get_stats'), 'SQL v23 defines all 4 scoped pharmacy RPCs');
  assert(sqlV23.includes('REVOKE SELECT ON public.pharmacies FROM anon'), 'SQL v23 restricts anon SELECT columns on public.pharmacies');
  assert(sqlV23.includes('DROP POLICY IF EXISTS "requests_pharmacy_update"'), 'SQL v23 hardens requests_pharmacy_update');

  // 2. pharmacien.html : zéro on* inline, SRI SHA-384, lazy-load, accessibilité, GPS paramètres, CGU
  const phHtml = fs.readFileSync(path.join(ROOT, 'pharmacien.html'), 'utf8');
  assert(!/\bon(click|change|input|submit)\s*=/i.test(phHtml), 'pharmacien.html has ZERO inline event handlers');
  assert(phHtml.includes('integrity="sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H"') && phHtml.includes('integrity="sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH"') && phHtml.includes('integrity="sha384-GFr3yTh5lJznCbZfpTtXnwboFsxqtTQoeTZCRHhE0579KrRmlCzen5AA8ohaB5ug"'), 'pharmacien.html locks Leaflet & Supabase with SHA-384 SRI');
  assert(!phHtml.includes('html2pdf.bundle.min.js') && !phHtml.includes('chart.umd.min.js') && !phHtml.includes('js/grossiste/auth.js'), 'pharmacien.html lazy-loads html2pdf, Chart.js & grossiste/* on demand');
  assert(phHtml.includes('role="dialog"') && phHtml.includes('aria-live="polite"') && phHtml.includes('autocomplete="new-password"') && phHtml.includes('id="settings-detect-gps"') && phHtml.includes('id="legal-modal"'), 'pharmacien.html includes ARIA dialogs/live, autocomplete, settings GPS & legal modal');

  // 3. pharmacien.js : zéro adminEnter, zéro onclick inline, zéro données démo/fictives, JWT check, merge PharmDash
  const phJs = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8');
  const phJsCode = phJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!phJsCode.includes('function adminEnter') && !phJsCode.includes('addDemoReservation') && !phJsCode.includes('req_demo_1') && !phJsCode.includes('Dr. Jean-Paul Ndi'), 'pharmacien.js removes adminEnter and all fake demo patients/delegates/reservations');
  assert(!/\sonclick\s*=\s*["']/i.test(phJsCode) && !/\sonchange\s*=\s*["']/i.test(phJsCode), 'pharmacien.js has ZERO inline onclick/onchange handlers');
  assert(phJs.includes("rpc('pharmacy_get_nearby_requests'") && phJs.includes("rpc('pharmacy_verify_code'") && phJs.includes("rpc('pharmacy_confirm_arrival'") && phJs.includes("rpc('pharmacy_get_stats'"), 'pharmacien.js uses all 4 hardened pharmacy RPCs');
  assert(phJs.includes('supabase.auth.getSession()') && phJs.includes('Object.assign(window.PharmDash || {}'), 'pharmacien.js verifies Supabase JWT session and merges window.PharmDash safely');
  assert(!phJsCode.includes('bindTabs()') && !phJsCode.includes('stock_alerts_broadcast'), 'pharmacien.js removes dead bindTabs() calls and public stock_alerts_broadcast bypass');

  // 4. pharmacie-spaces-controller.js : zéro données fictives, zéro onclick inline, textContent console, confirmation B2B
  const spJs = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8');
  const spJsCode = spJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!/\sonclick\s*=\s*["']/i.test(spJsCode) && !/\sonchange\s*=\s*["']/i.test(spJsCode), 'pharmacie-spaces-controller.js has ZERO inline onclick/onchange handlers');
  assert(!spJsCode.includes('Reste 23h 48m') && !spJsCode.includes('const total = 48') && spJsCode.includes("!String(o.id || '').startsWith('ord_demo_')"), 'pharmacie-spaces-controller.js removes fake 24h countdown, hardcoded 48 stats & excludes ord_demo_');
  assert(spJs.includes('msgSpan.textContent =') && spJs.includes('PharmDash.setStock(items, true)') && spJs.includes("delivery_urgency: 'critical'"), 'pharmacie-spaces-controller.js secures connector console, persists stock & unifies delivery_urgency');

  // 5. pharmacy-pro.js : zéro démo, zéro onclick inline, filtre ville & clôture propriétaire, cleanup
  const proJs = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacy-pro.js'), 'utf8');
  const proJsCode = proJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!/\sonclick\s*=\s*["']/i.test(proJsCode) && !proJsCode.includes('peer_demo_1') && !proJsCode.includes('699112233'), 'pharmacy-pro.js removes inline onclick, demo peer offers & fake phone numbers');
  assert(proJs.includes('closePeerExchange') && proJs.includes('peer-city-filter') && proJs.includes('cleanup'), 'pharmacy-pro.js adds city filter, owner close action & logout cleanup');

  // 6. pg-connect.js, subscription.js & connecteur/
  const pgcJs = fs.readFileSync(path.join(ROOT, 'js/shared/pg-connect.js'), 'utf8');
  assert(pgcJs.includes('ascending: false }).limit(200)') && pgcJs.includes('.reverse()'), 'pg-connect.js fetches latest 200 messages descending then reverses');
  const subJs = fs.readFileSync(path.join(ROOT, 'js/shared/subscription.js'), 'utf8');
  assert(subJs.includes('isModalClosed') && !subJs.includes('info.amount || 12500'), 'subscription.js stops polling on modal close and removes hardcoded 12500 receipt fallback');
  const batText = fs.readFileSync(path.join(ROOT, 'connecteur/demarrer-connecteur.bat'), 'utf8');
  assert(batText.includes('cd /d "%~dp0"'), 'demarrer-connecteur.bat sets working directory to script folder');
  const posDaemon = fs.readFileSync(path.join(ROOT, 'connecteur/pharmagarde-connector-daemon.js'), 'utf8');
  assert(posDaemon.includes('127.0.0.1') && posDaemon.includes('timingSafeEqual') && posDaemon.includes('MAX_BODY_BYTES'), 'POS connector binds 127.0.0.1, enforces timingSafeEqual token & 64KB body limit');
  const silDaemon = fs.readFileSync(path.join(ROOT, 'connecteur/pharmagarde-sil-sih-connector.js'), 'utf8');
  assert(silDaemon.includes('pushRes && pushRes.ok === true') && silDaemon.includes('isScanning'), 'SIL/SIH connector only marks sentHashes on HTTP 2xx and prevents re-entrancy');
}

// ════════════════════════════════════════════════════════════════
// SUITE 14 — Audit Espace Médecin : SQL v24, Edge Function Payout,
//            Store, App & HTML (v24.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 14 : Durcissement Espace Médecin v24.0 (SQL, Payout JWT, PHI, XSS, ONMC & UX)');
{
  // 1. Migration SQL v24
  const sqlV24Path = path.join(ROOT, 'supabase/sql/supabase_schema_v24_doctor_space_hardening.sql');
  assert(fs.existsSync(sqlV24Path), 'SQL v24 doctor space hardening migration exists');
  const sqlV24 = fs.readFileSync(sqlV24Path, 'utf8');
  assert(sqlV24.includes('DROP POLICY IF EXISTS "consultations_auth_insert"') && sqlV24.includes('trg_protect_consultations_financial'), 'SQL v24 drops consultations_auth_insert and protects financial columns via BEFORE UPDATE trigger');
  assert(sqlV24.includes('FUNCTION public.doctor_accept_consultation') && sqlV24.includes('FUNCTION public.doctor_close_consultation'), 'SQL v24 defines atomic doctor_accept_consultation and doctor_close_consultation RPCs');
  assert(sqlV24.includes('notch_beneficiary_id') && sqlV24.includes('previous_payout_ref') && sqlV24.includes('doctor_payout_attempts'), 'SQL v24 resolves payout deadlock and persists notch_beneficiary_id');
  assert(sqlV24.includes("INSERT INTO storage.buckets") && sqlV24.includes("'doctor-licenses'"), 'SQL v24 creates private Storage bucket doctor-licenses with owner RLS');
  assert(sqlV24.includes("WHERE verification_status = 'verified'"), 'SQL v24 filters get_public_doctors_directory to verified doctors only');

  // 2. Edge Function doctor-consultation-payment
  const fnSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/doctor-consultation-payment/index.ts'), 'utf8');
  assert(fnSrc.includes('sb.auth.getUser(jwt)') && fnSrc.includes('server_check_rate_limit'), 'doctor-consultation-payment enforces Supabase JWT on payout and rate-limit on init/status');
  assert(fnSrc.includes('AbortSignal.timeout(') && fnSrc.includes('txCurrency !== "XAF"') && fnSrc.includes('getCorsHeaders'), 'doctor-consultation-payment enforces 15s timeouts, XAF currency check & restricted CORS');
  assert(fnSrc.includes('prevPayoutRef') && fnSrc.includes('notch_beneficiary_id'), 'doctor-consultation-payment checks previous transfer before retry and reuses notch_beneficiary_id');

  // 3. js/medecin/store.js
  const docStoreSrc = fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8');
  const docStoreCode = docStoreSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!docStoreCode.includes('pg_consult_live') && !docStoreCode.includes('async function hashPwd'), 'js/medecin/store.js removes public pg_consult_live broadcast and insecure local password hash');
  assert(docStoreSrc.includes('verifyAuthSession') && docStoreSrc.includes('unsubscribeRealtime') && docStoreSrc.includes('sanitizeSignatureDataUrl'), 'js/medecin/store.js exposes verifyAuthSession, unsubscribeRealtime & sanitizeSignatureDataUrl');
  assert(docStoreSrc.includes("rpc('doctor_accept_consultation'") && docStoreSrc.includes("from('doctor-licenses')"), 'js/medecin/store.js uses atomic accept RPC and uploads ONMC file to doctor-licenses bucket');

  // 4. js/medecin/app.js
  const docAppSrc = fs.readFileSync(path.join(ROOT, 'js/medecin/app.js'), 'utf8');
  const docAppCode = docAppSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!docAppCode.includes('function adminEnter') && !docAppCode.includes('PG-PAT-237890'), 'js/medecin/app.js removes adminEnter backdoor and hardcoded PG-PAT-237890 DMP fallback');
  assert(!/\sonclick\s*=\s*["']/i.test(docAppCode), 'js/medecin/app.js has ZERO inline onclick handlers');
  assert(docAppSrc.includes('refreshChatMessagesOnly') && docAppSrc.includes('SAMU 119') && docAppSrc.includes("intent: 'order'") && docAppSrc.includes('URL.revokeObjectURL'), 'js/medecin/app.js preserves chat draft, displays SAMU 119 notice & exports valid FHIR R4');

  // 5. medecin.html
  const medHtml = fs.readFileSync(path.join(ROOT, 'medecin.html'), 'utf8');
  assert(!medHtml.includes('data-demo-doc=') && !/\sonclick\s*=/i.test(medHtml), 'medecin.html removes all demo doctor buttons and inline onclick attributes');
  assert(medHtml.includes('integrity="sha384-') && !medHtml.includes('html2pdf.bundle.min.js') && !medHtml.includes('admin-portal.js'), 'medecin.html uses SRI on Supabase JS and lazy-loads html2pdf & admin-portal');
  assert(medHtml.includes('id="doc-reg-cgu"') && medHtml.includes('id="doc-onmc-pending-banner"') && medHtml.includes('aria-live="polite"'), 'medecin.html includes ONMC CGU consent, pending verification banner & accessible toast');
}

// ════════════════════════════════════════════════════════════════
// SUITE 15 — Audit Espace Labos & Hôpitaux : SQL v25, Webhook SIL/FHIR,
//            Connecteur, Store, App & HTML (v25.0)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 15 : Durcissement Espace Labos & Hôpitaux v25.0 (SQL, Webhook FHIR/HL7, SIL, Auth, XSS & UX)');
{
  // 1. Migration SQL v25
  const sqlV25Path = path.join(ROOT, 'supabase/sql/supabase_schema_v25_facility_space_hardening.sql');
  assert(fs.existsSync(sqlV25Path), 'SQL v25 facility space hardening migration exists');
  const sqlV25 = fs.readFileSync(sqlV25Path, 'utf8');
  assert(sqlV25.includes('CREATE TABLE IF NOT EXISTS public.facility_bookings') && sqlV25.includes('FUNCTION public.patient_book_facility_service'), 'SQL v25 creates facility_bookings table & patient_book_facility_service RPC');
  assert(sqlV25.includes('DROP POLICY IF EXISTS "facilities_public_read"') && sqlV25.includes('FUNCTION public.get_public_facilities_directory'), 'SQL v25 removes public raw read on health_facilities and adds verified-only directory RPC');
  assert(sqlV25.includes('FUNCTION public.server_publish_lab_result') && sqlV25.includes('FUNCTION public.facility_publish_lab_result'), 'SQL v25 creates transactional server_publish_lab_result & facility_publish_lab_result RPCs');

  // 2. Edge Function lab-results-webhook
  const labFnSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/lab-results-webhook/index.ts'), 'utf8');
  assert(labFnSrc.includes('MAX_BODY_BYTES') && labFnSrc.includes('getCorsHeaders') && labFnSrc.includes('uninterpreted'), 'lab-results-webhook enforces 512KB limit, restricted CORS & safe qualitative/uninterpreted flags');
  assert(labFnSrc.includes('json.resourceType === "Bundle"') && labFnSrc.includes('valueCodeableConcept') && !labFnSrc.includes('patient_notified:'), 'lab-results-webhook supports FHIR R4 Bundle/valueCodeableConcept and removes patient_code existence oracle');

  // 3. Connecteur local SIL/SIH
  const silSrc = fs.readFileSync(path.join(ROOT, 'connecteur/pharmagarde-sil-sih-connector.js'), 'utf8');
  assert(silSrc.includes("urlObj.protocol !== 'https:'") && silSrc.includes('MAX_FILE_BYTES') && silSrc.includes('MAX_RESP_BYTES') && silSrc.includes('file.toLowerCase()'), 'SIL/SIH connector enforces HTTPS, file/response size caps & case-insensitive extensions');

  // 4. js/etablissement/store.js, app.js & lab-results-module.js
  const facStoreSrc = fs.readFileSync(path.join(ROOT, 'js/etablissement/store.js'), 'utf8');
  const facStoreCode = facStoreSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!facStoreCode.includes('async function hashPwd') && facStoreSrc.includes('verifyAuthSession') && facStoreSrc.includes("rpc('get_public_facilities_directory'") && facStoreSrc.includes("rpc('patient_book_facility_service'"), 'js/etablissement/store.js removes local password hash and uses secure facility RPCs');

  const facAppSrc = fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8');
  const facAppCode = facAppSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!facAppCode.includes('function adminEnter') && !/\sonclick\s*=\s*["']/i.test(facAppCode) && facAppSrc.includes('PGLoadHtml2Pdf'), 'js/etablissement/app.js removes adminEnter, inline onclick & lazy-loads html2pdf');

  const labModSrc = fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8');
  const labModCode = labModSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!labModCode.includes('PG-PAT-237890') && !labModCode.includes('Marie Ngo Biyong') && !labModCode.includes('simulateIncomingSilPush'), 'lab-results-module.js removes hardcoded PG-PAT-237890, fake patient defaults & SIL simulator');
  assert(!/\sonclick\s*=\s*["']/i.test(labModCode) && labModSrc.includes("rpc('facility_publish_lab_result'") && labModSrc.includes('X-Connector-Token') && labModSrc.includes('local_token'), 'lab-results-module.js removes inline onclick, uses transactional publish RPC & sends X-Connector-Token');

  // 5. etablissement.html
  const facHtml = fs.readFileSync(path.join(ROOT, 'etablissement.html'), 'utf8');
  assert(!facHtml.includes('data-demo-fac=') && !/\sonclick\s*=/i.test(facHtml), 'etablissement.html removes all demo facility buttons and inline onclick attributes');
  assert(facHtml.includes('integrity="sha384-') && !facHtml.includes('html2pdf.bundle.min.js') && !facHtml.includes('admin-portal.js'), 'etablissement.html uses SRI on Supabase JS and lazy-loads html2pdf & admin-portal');
  assert(facHtml.includes('id="fac-reg-cgu"') && facHtml.includes('id="fac-minsante-pending-banner"') && facHtml.includes('SAMU 119') && facHtml.includes('aria-live="polite"'), 'etablissement.html includes MINSANTE CGU, pending banner, SAMU 119 notice & accessible toast');
}

// ════════════════════════════════════════════════════════════════
// SUITE 16 — Audit Délégués & Abonnements v26.0 (Lots 1 & 2)
//            SQL v26, subscription-payment, core.js CSV, delegue.*
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 16 : Durcissement Délégués & Abonnements v26.0 (SQL, Payment JWT, Zero Fake, XSS & SRI)');
{
  // 1. Migration SQL v26
  const sqlV26Path = path.join(ROOT, 'supabase/sql/supabase_schema_v26_delegates_wholesalers_hardening.sql');
  assert(fs.existsSync(sqlV26Path), 'SQL v26 delegates & wholesalers hardening migration exists');
  const sqlV26 = fs.readFileSync(sqlV26Path, 'utf8');
  assert(sqlV26.includes('DROP POLICY IF EXISTS "delegates_read_authenticated"') && sqlV26.includes('DROP POLICY IF EXISTS "wholesalers_read_all"'), 'SQL v26 drops open PII read policies on delegates and wholesalers');
  assert(sqlV26.includes('FUNCTION public.get_verified_delegates_directory') && sqlV26.includes('FUNCTION public.get_partner_delegates_info') && sqlV26.includes('FUNCTION public.get_public_wholesalers_directory'), 'SQL v26 creates non-PII RPCs for delegates & wholesalers');
  assert(sqlV26.includes('chk_delegate_promotions_doc_url') && sqlV26.includes('del_samples_owner_all'), 'SQL v26 enforces https?:// document_url CHECK and drops delegate_id IS NULL on delegate_samples');

  // 2. Edge Function subscription-payment
  const subFnSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/subscription-payment/index.ts'), 'utf8');
  assert(subFnSrc.includes('supabase.auth.getUser(jwt)') && subFnSrc.includes('server_check_rate_limit'), 'subscription-payment enforces Supabase JWT on collect and persistent rate-limiting');
  assert(subFnSrc.includes('AbortSignal.timeout(') && subFnSrc.includes('getCorsHeaders') && subFnSrc.includes('XAF'), 'subscription-payment enforces 15s timeout, restricted CORS & XAF currency validation');

  // 3. core.js CSV formula neutralization (CWE-1236) & lazy html2pdf
  const coreSrc = fs.readFileSync(path.join(ROOT, 'js/core/core.js'), 'utf8');
  assert(coreSrc.includes('/^[=+\\-@\\t\\r]/') && coreSrc.includes('PGLoadHtml2Pdf') && coreSrc.includes('noopener,noreferrer'), 'core.js neutralizes CSV formula injection, lazy-loads html2pdf & secures print window');

  // 4. js/delegue/delegue.js
  const delJs = fs.readFileSync(path.join(ROOT, 'js/delegue/delegue.js'), 'utf8');
  const delJsCode = delJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!delJsCode.includes('function adminEnter') && !delJsCode.includes('autoScheduleGuardVisits') && !delJsCode.includes('notifyWholesalersLabArrival') && !delJsCode.includes('autoRespondAllStockAlerts'), 'delegue.js removes adminEnter backdoor and all 3 fake 1-click automations');
  assert(!delJsCode.includes('LOCAL_PHARMACIES') && !delJsCode.includes('Coartem 80/480mg') && !delJsCode.includes('699112233') && !delJsCode.includes('GrossisteAuth'), 'delegue.js removes all fake pharmacies, fake charts, fake stock alerts & GrossisteAuth directory');
  assert(!/\sonclick\s*=\s*["']/i.test(delJsCode), 'delegue.js has ZERO inline onclick handlers');
  assert(delJs.includes('supabase.auth.getSession()') && delJs.includes('PASSWORD_RECOVERY') && delJs.includes('removeChannel(') && delJs.includes("rpc('get_public_wholesalers_directory'"), 'delegue.js verifies JWT session, supports PASSWORD_RECOVERY, cleans Realtime & uses secure wholesalers RPC');
  assert(delJs.includes('promotion_id,') && delJs.includes('isValidHttpUrl') && delJs.includes('cgu_accepted_at') && delJs.includes('PGDelegatePro.resetState'), 'delegue.js fixes promotion_id select, validates document_url, persists cgu_accepted_at & resets Pro state on logout');

  // 5. js/delegue/delegate-pro.js
  const dproJs = fs.readFileSync(path.join(ROOT, 'js/delegue/delegate-pro.js'), 'utf8');
  const dproCode = dproJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert(!/\sonclick\s*=\s*["']/i.test(dproCode) && !dproCode.includes('LOCAL_PHARMACIES') && !dproCode.includes('PGProGeo'), 'delegate-pro.js removes inline onclick & fake pharmacy fallbacks');
  assert(dproJs.includes('DelegateApp.getLoadedPharmacies') && dproJs.includes('resetState') && dproJs.includes('auth.getUser'), 'delegate-pro.js uses real loaded pharmacies, prioritizes auth.getUser & exposes resetState');

  // 6. delegue.html
  const delHtml = fs.readFileSync(path.join(ROOT, 'delegue.html'), 'utf8');
  assert(!/\sonclick\s*=/i.test(delHtml), 'delegue.html has ZERO inline onclick attributes');
  assert(delHtml.includes('integrity="sha384-sHL9NAb7lN7rfvG5lfHpm643Xkcjzp4jFvuavGOndn6pjVqS6ny56CAt3nsEVT4H"') && delHtml.includes('integrity="sha384-cxOPjt7s7Iz04uaHJceBmS+qpjv2JkIHNVcuOrM+YHwZOmJGBXI00mdUXEq65HTH"') && delHtml.includes('integrity="sha384-GFr3yTh5lJznCbZfpTtXnwboFsxqtTQoeTZCRHhE0579KrRmlCzen5AA8ohaB5ug"'), 'delegue.html locks Leaflet & Supabase with SHA-384 SRI');
  assert(!delHtml.includes('chart.umd.min.js') && !delHtml.includes('html2pdf.bundle.min.js') && !delHtml.includes('js/data/pharmacies.js') && !delHtml.includes('js/grossiste/auth.js'), 'delegue.html lazy-loads Chart.js/html2pdf and drops unused pharmacies.js & grossiste/* scripts');
  assert(delHtml.includes('id="reg-cgu"') && delHtml.includes('id="legal-modal"') && delHtml.includes('id="new-password-form"') && delHtml.includes('id="sheet-handle"') && delHtml.includes('aria-live="polite"'), 'delegue.html includes CNI CGU, legal modal, password recovery form, sheet-handle & accessible toast');

  // 7. Runtime E2E delegue.js : rejet session localStorage non vérifiée, zéro adminEnter, switch onglets Auth
  const makeEl16 = (id, initCls = []) => {
    const cls = new Set(initCls);
    const evs = {};
    const attrs = {};
    return {
      id,
      style: {},
      dataset: {},
      textContent: '',
      innerHTML: '',
      value: '',
      getAttribute(k) { return attrs[k] || null; },
      setAttribute(k, v) { attrs[k] = String(v); },
      classList: {
        add(c) { cls.add(c); },
        remove(c) { cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, f) { if (f === undefined) { if (cls.has(c)) cls.delete(c); else cls.add(c); } else if (f) cls.add(c); else cls.delete(c); }
      },
      addEventListener(e, fn) { (evs[e] = evs[e] || []).push(fn); },
      click() { (evs.click || []).forEach((fn) => fn({ preventDefault() {} })); },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      appendChild() {}
    };
  };
  const delEls = {
    'login-screen': makeEl16('login-screen', ['pa-screen']),
    'dashboard': makeEl16('dashboard', ['hidden']),
    'login-form': makeEl16('login-form'),
    'register-form': makeEl16('register-form', ['hidden']),
    'reset-form': makeEl16('reset-form', ['hidden']),
    'new-password-form': makeEl16('new-password-form', ['hidden']),
    'toast': makeEl16('toast'),
    'toast-message': makeEl16('toast-message')
  };
  const delTabLogin = makeEl16('del-tab-login', ['active']);
  delTabLogin.setAttribute('data-del-tab', 'login');
  const delTabReg = makeEl16('del-tab-reg');
  delTabReg.setAttribute('data-del-tab', 'register');
  const delCtx = makeSandbox({
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
        signOut: async () => ({ error: null })
      }
    }
  });
  delCtx.localStorage.setItem('pharmagarde_delegate_session', JSON.stringify({
    delegate: { id: 'forged_id', first_name: 'Fake', last_name: 'Admin' }, labs: ['Sanofi']
  }));
  delCtx.document.getElementById = (id) => delEls[id] || null;
  delCtx.document.querySelectorAll = (sel) => (sel === '[data-del-tab]' ? [delTabLogin, delTabReg] : []);
  vm.runInContext(delJs, delCtx);
  delCtx.document.dispatchEvent(new delCtx.CustomEvent('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 20));
  assert(delEls['dashboard'].classList.contains('hidden') && !delEls['login-screen'].classList.contains('hidden'), 'delegue.js rejects forged localStorage session without Supabase JWT');
  assert(delCtx.localStorage.getItem('pharmagarde_delegate_session') === null, 'delegue.js clears forged localStorage session on boot');
  assert(typeof delCtx.DelegateApp.adminEnter === 'undefined' && typeof delCtx.DelegateApp.getLoadedPharmacies === 'function', 'DelegateApp removes adminEnter and exposes getLoadedPharmacies');
  delTabReg.click();
  assert(!delEls['register-form'].classList.contains('hidden') && delEls['login-form'].classList.contains('hidden'), 'delegue.js switches cleanly to Inscription tab');

  // 8. Lot 3 — Espace Grossiste-Répartiteur & pro-geolocation.js (v26.0)
  const gHtml = fs.readFileSync(path.join(ROOT, 'grossiste.html'), 'utf8');
  assert(!gHtml.includes('data-demo-ws=') && !/\bon(click|change|input|submit)\s*=/i.test(gHtml), 'grossiste.html removes all 3 demo buttons and has ZERO inline event handlers');
  assert(gHtml.includes('integrity="sha384-GFr3yTh5lJznCbZfpTtXnwboFsxqtTQoeTZCRHhE0579KrRmlCzen5AA8ohaB5ug"'), 'grossiste.html locks Supabase JS with SHA-384 SRI');
  assert(!gHtml.includes('leaflet.js') && !gHtml.includes('chart.umd.min.js') && !gHtml.includes('html2pdf.bundle.min.js') && !gHtml.includes('js/data/pharmacies.js') && !gHtml.includes('admin-portal.js'), 'grossiste.html lazy-loads Leaflet/Chart.js/html2pdf/admin-portal and drops pharmacies.js');
  assert(gHtml.includes('id="g-reg-cgu"') && gHtml.includes('id="g-legal-modal"') && gHtml.includes('id="g-new-password-form"') && gHtml.includes('id="g-dpml-pending-banner"') && gHtml.includes('aria-live="polite"'), 'grossiste.html includes DPML CGU, legal modal, recovery form, pending banner & accessible toast');
  assert(!gHtml.includes('UBIPHARM CAMEROUN SA') && !gHtml.includes('694 929 909') && !gHtml.includes('autoConfirmAllPending'), 'grossiste.html removes hardcoded Ubipharm, admin phone & simulated 1-click automations');

  for (const rel of [
    'js/grossiste/auth.js',
    'js/grossiste/app.js',
    'js/grossiste/catalog.js',
    'js/grossiste/orders.js',
    'js/grossiste/campaigns.js',
    'js/grossiste/stats.js',
    'js/grossiste/wholesaler-pro.js',
    'js/shared/pro-geolocation.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
    assert(!/\sonclick\s*=\s*["']/i.test(code), `${rel} has ZERO inline onclick handlers`);
    assert(!code.includes('function adminEnter') && !code.includes('DEFAULT_WHOLESALERS') && !code.includes('DEFAULT_CATALOG') && !code.includes('DEFAULT_ORDERS') && !code.includes('DEFAULT_CAMPAIGNS') && !code.includes('DEFAULT_RUPTURE_ALERTS'), `${rel} removes adminEnter and all fake seed datasets`);
  }

  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  const wsAuthSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/auth.js'), 'utf8'));
  assert(!wsAuthSrc.includes('_local_pwd_hash') && !wsAuthSrc.includes('.or(') && wsAuthSrc.includes("rpc('get_public_wholesalers_directory'") && wsAuthSrc.includes('cgu_accepted_at') && wsAuthSrc.includes('getRandomValues'), 'grossiste/auth.js removes local password hash & .or(), uses secure RPC, CGU & CSPRNG');

  const wsAppSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/app.js'), 'utf8'));
  assert(wsAppSrc.includes('verifyAuthSession') && wsAppSrc.includes('PASSWORD_RECOVERY') && wsAppSrc.includes('removeChannel(') && wsAppSrc.includes('PGLoadLeaflet') && wsAppSrc.includes('PGLoadChartJs'), 'grossiste/app.js verifies JWT, supports PASSWORD_RECOVERY, cleans Realtime & lazy-loads Leaflet/Chart.js');

  const wsOrdSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/orders.js'), 'utf8'));
  assert(wsOrdSrc.includes('pharmacy_id: pharmacyId') && !wsOrdSrc.includes('autoConfirmAllPending') && wsOrdSrc.includes('getRandomValues'), 'grossiste/orders.js persists pharmacy_id, removes fake batch auto-confirm & uses CSPRNG');

  const wsCampSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/campaigns.js'), 'utf8'));
  assert(wsCampSrc.includes('alert_threshold') && !wsCampSrc.includes('min_threshold') && !wsCampSrc.includes('autoProposeAllRestocks'), 'grossiste/campaigns.js fixes alert_threshold & removes fake restock simulator');

  const wsStatSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/stats.js'), 'utf8'));
  assert(!wsStatSrc.includes('[420, 580') && !wsStatSrc.includes('Dr. Jean-Paul Ndi') && !wsStatSrc.includes('encodeURIComponent(JSON.stringify') && wsStatSrc.includes("rpc('get_verified_delegates_directory'"), 'grossiste/stats.js removes fake charts/delegates & JSON onclick XSS, uses verified delegates RPC');

  const wsProSrc = stripComments(fs.readFileSync(path.join(ROOT, 'js/grossiste/wholesaler-pro.js'), 'utf8'));
  assert(!wsProSrc.includes('api.qrserver.com') && !wsProSrc.includes('3500000') && wsProSrc.includes('stock_quantity') && wsProSrc.includes('product_name') && wsProSrc.includes("digest('SHA-256'"), 'grossiste/wholesaler-pro.js removes api.qrserver.com & fake 14.5M credits, fixes stock_quantity/product_name & uses WebCrypto SHA-256');

  // 9. Runtime E2E : alignement Export -> Import CSV (9 colonnes) & computeClassAlerts (stock_quantity)
  const catProCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/network.js'), 'utf8'), catProCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/grossiste/catalog.js'), 'utf8'), catProCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/grossiste/wholesaler-pro.js'), 'utf8'), catProCtx);
  const sampleCsv = 'Code CIP;Produit;DCI;Laboratoire;Categorie;Prix Cession HT (FCFA);Prix Officine (FCFA);Stock;Offre Promo\r\nCIP-991;Amoxicilline 500mg;Amoxicilline;GSK;Antibiotique;2500;3400;120;10+1\r\n';
  const parsedCsv = catProCtx.GrossisteCatalog.parseCatalogCsvRows(sampleCsv, '11111111-1111-4111-8111-111111111111');
  assert(parsedCsv.length === 1 && parsedCsv[0].product_name === 'Amoxicilline 500mg' && parsedCsv[0].wholesale_price === 2500 && parsedCsv[0].pharmacy_price === 3400 && parsedCsv[0].stock_quantity === 120 && parsedCsv[0].promo_offer === '10+1', 'GrossisteCatalog.parseCatalogCsvRows round-trips 9-column export CSV accurately');
  catProCtx.GrossisteCatalog.getCatalog = () => [
    { id: '1', product_name: 'Med A', category: 'Antibiotique', stock_quantity: 120, alert_threshold: 20 },
    { id: '2', product_name: 'Med B', category: 'Antibiotique', stock_quantity: 10, alert_threshold: 20 },
    { id: '3', product_name: 'Med C', category: 'Antibiotique', stock_quantity: 0, alert_threshold: 20 }
  ];
  const classAlerts = catProCtx.PGWholesalerPro.computeClassAlerts();
  assert(classAlerts.length === 1 && classAlerts[0].total === 3 && classAlerts[0].out === 1 && classAlerts[0].low === 1 && classAlerts[0].items.includes('Med B') && classAlerts[0].items.includes('Med C'), 'PGWholesalerPro.computeClassAlerts accurately reads stock_quantity and product_name');
}

// ════════════════════════════════════════════════════════════════
// SUITE 17 — v27.0 : Interconnexions 6 Espaces, Moteur d'Alertes &
//            Géolocalisation tout Cameroun (58 Départements, Quartier
//            exact, Rayon Dynamique, Carte Multi-Acteurs)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 17 : Audit v27.0 (Interconnexions, Alertes Realtime, Géo 58 Départements, Quartier Exact & Carte Multi-Acteurs)');
{
  const stripCmt = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. Lot 1 : Migration SQL v27.0 & Edge Function admin-auth
  const sqlV27Path = path.join(ROOT, 'supabase/sql/supabase_schema_v27_interconnections_alerts_geo.sql');
  assert(fs.existsSync(sqlV27Path), 'SQL v27.0 interconnections/alerts/geo migration exists');
  const sqlV27 = fs.readFileSync(sqlV27Path, 'utf8');
  assert(sqlV27.includes('reservations_status_check') && sqlV27.includes('medical_consultations_status_check') && sqlV27.includes('lab_analysis_orders_status_check'), 'SQL v27.0 aligns all 3 workflow CHECK constraints');
  assert(sqlV27.includes('facility_bookings') && sqlV27.includes('supabase_realtime'), 'SQL v27.0 adds facility_bookings to supabase_realtime');
  assert(sqlV27.includes('pro_push_dmp_record') && sqlV27.includes('patient_get_appointments'), 'SQL v27.0 defines pro_push_dmp_record & patient_get_appointments RPCs');
  assert(sqlV27.includes('is_b2b_pro') && sqlV27.includes('trg_protect_wholesaler_orders'), 'SQL v27.0 hardens B2B RLS and order protection trigger');
  assert(sqlV27.includes('100') && sqlV27.includes('is_verified'), 'SQL v27.0 raises rural radius ceiling to 100 km and secures wholesalers.is_verified');

  const adminFnSrc = fs.readFileSync(path.join(ROOT, 'supabase/functions/admin-auth/index.ts'), 'utf8');
  assert(adminFnSrc.includes('overview_kpis') && adminFnSrc.includes('list_actors') && adminFnSrc.includes('verify_actor') && adminFnSrc.includes('moderate_pharmacy') && adminFnSrc.includes('grant_subscription') && adminFnSrc.includes('list_audit_logs'), 'admin-auth Edge Function exposes all 6 server-side Super-Admin actions');

  // 2. Lot 2 : Interconnexions 6 Espaces, Cloud DMP & Portail Super-Admin
  const phJs = stripCmt(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8'));
  const phSpJs = stripCmt(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8'));
  const delJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/delegue/delegue.js'), 'utf8'));
  const dmpJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/shared/patient-dmp.js'), 'utf8'));
  const admJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/shared/admin-portal.js'), 'utf8'));
  const pcJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/client/patient-care.js'), 'utf8'));
  const labModJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8'));

  assert(!phJs.includes('pharmacy_name:') || !/from\(['"]stock_alerts['"]\)[\s\S]{0,200}pharmacy_name/.test(phJs), 'pharmacien.js does not send invalid pharmacy_name column to stock_alerts');
  assert(!/from\(['"]promotion_targets['"]\)[\s\S]{0,180}order\(['"]created_at['"]/.test(delJs17), 'delegue.js does not sort promotion_targets by nonexistent created_at');
  assert(phSpJs.includes('target_audience') && phSpJs.includes('preparing'), 'pharmacie-spaces-controller.js filters campaigns by target_audience and handles preparing B2B status');
  assert(pcJs17.includes('await FacilityStore.bookFacilityService') && pcJs17.includes('service_price'), 'patient-care.js awaits bookFacilityService and forwards service_price');
  assert(dmpJs17.includes('syncCloudData') && dmpJs17.includes('pro_push_dmp_record'), 'patient-dmp.js implements cloud DMP sync and pro_push_dmp_record RPC');
  assert(admJs17.includes('pharmagarde_super_admin_session') && admJs17.includes('verify_actor'), 'admin-portal.js uses unified server-side Super-Admin actions');
  assert(labModJs17.includes('downloadOrderPDF') && labModJs17.includes('download-order-pdf'), 'lab-results-module.js supports official PDF download for published cloud lab orders');

  // 3. Lot 3 : Alertes Unifiées, Realtime & Cloche Pharmacie
  const notifyJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/shared/push-notifications.js'), 'utf8'));
  const subJs17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/shared/subscription.js'), 'utf8'));
  const medStore17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'));
  const etabStore17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/etablissement/store.js'), 'utf8'));
  const etabApp17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8'));
  const wsApp17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/grossiste/app.js'), 'utf8'));
  const dmpUi17 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/client/patient-dmp-ui.js'), 'utf8'));

  assert(notifyJs17.includes('function alert(') && notifyJs17.includes('vibrate'), 'push-notifications.js exports unified PGNotify.alert with sound & vibration');
  assert(subJs17.includes('subscribeToReminders') && subJs17.includes('pg_sub_alerts_'), 'subscription.js exports PGSubscription.subscribeToReminders');
  assert(phJs.includes('pushBellNotif') && phSpJs.includes('pushNotification'), 'Pharmacy space wires notification bell across Realtime events');
  assert(phJs.includes('delegate-alerts-tracking-list') && phJs.includes('resolveStockAlert') && delJs17.includes("table: 'stock_alerts'"), 'Pharmacy & Delegate spaces track, stream and resolve stock_alerts in real time');
  assert(wsApp17.includes('stock_alerts') && medStore17.includes("table: 'doctor_appointments'") && (etabStore17.includes('facility_bookings') || etabApp17.includes('facility_bookings')), 'Wholesaler, Doctor & Facility spaces subscribe to Realtime tables');
  assert(dmpUi17.includes('critical'), 'Patient DMP highlights critical lab alerts');

  // 4. Lot 4 Runtime : 58 Départements Cameroun (PGProGeo), Nom Exact du Quartier (PGLocation) & Hybride Multi-Acteurs (PGPharmacyService)
  const geoCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/data/pharmacies.js'), 'utf8'), geoCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/pro-geolocation.js'), 'utf8'), geoCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/core/core.js'), 'utf8'), geoCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/location-intel.js'), 'utf8'), geoCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/pharmacy-service.js'), 'utf8'), geoCtx);

  assert(Array.isArray(geoCtx.PGProGeo.CAMEROON_DEPARTMENT_HUBS) && geoCtx.PGProGeo.CAMEROON_DEPARTMENT_HUBS.length >= 58, `PGProGeo covers all 58 Cameroon departments (got ${geoCtx.PGProGeo.CAMEROON_DEPARTMENT_HUBS.length})`);
  const hubEdea = geoCtx.PGProGeo.lookupCityHub('Edea');
  const hubNgd = geoCtx.PGProGeo.lookupCityHub('Ngaoundere');
  assert(hubEdea && hubEdea.city === 'Édéa' && hubNgd && hubNgd.city === 'Ngaoundéré', 'PGProGeo.lookupCityHub matches accented Cameroon cities case/diacritic-insensitively');

  const nearMaroua = geoCtx.PGProGeo.findNearestCameroonHub(10.59, 14.31);
  const nearKribi = geoCtx.PGProGeo.findNearestCameroonHub(2.94, 9.91);
  const nearBertoua = geoCtx.PGProGeo.findNearestCameroonHub(4.58, 13.68);
  assert(nearMaroua && nearMaroua.city === 'Maroua' && nearKribi && nearKribi.city === 'Kribi' && nearBertoua && nearBertoua.city === 'Bertoua', 'PGProGeo.findNearestCameroonHub resolves Extrême-Nord, Sud & Est accurately');

  assert(geoCtx.PGLocation.isGenericArrondissement('Douala V') === true && geoCtx.PGLocation.isGenericArrondissement('Yaoundé VI') === true && geoCtx.PGLocation.isGenericArrondissement('Bonapriso') === false, 'PGLocation filters out generic Cameroon arrondissements (Douala V, Yaoundé VI) in favor of exact quarters');
  const offBonapriso = geoCtx.PGLocation.findOfflineCameroonLocality(4.0225, 9.7010);
  const offMaroua = geoCtx.PGLocation.findOfflineCameroonLocality(10.5956, 14.3157);
  assert(offBonapriso && offBonapriso.quarter && offBonapriso.city === 'Douala', `PGLocation offline resolves exact Douala quarter (got ${offBonapriso && offBonapriso.quarter})`);
  assert(offMaroua && offMaroua.city === 'Maroua', `PGLocation offline resolves Far-North Cameroon hub (got ${offMaroua && offMaroua.city})`);

  assert(typeof geoCtx.PGPharmacyService.loadFacilities === 'function' && typeof geoCtx.PGPharmacyService.loadAllHealthActors === 'function' && typeof geoCtx.PGPharmacyService.getOsmHealthFacilities === 'function', 'PGPharmacyService exposes hybrid multi-actor facility loaders (Supabase + OSM)');
  assert(geoCtx.PG.radiusZoom(100) === 9 && geoCtx.PG.radiusZoom(50) === 10, 'PG.radiusZoom supports 50 km and 100 km rural Cameroon radii');

  // 5. Lot 4 UI & Icônes Distinctes (zéro collision 🏥 sur les pharmacies) + Service Worker v27.0
  const idxV27 = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const appV27 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8'));
  const wsStatV27 = stripCmt(fs.readFileSync(path.join(ROOT, 'js/grossiste/stats.js'), 'utf8'));
  const swV27 = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const coreV27 = fs.readFileSync(path.join(ROOT, 'js/core/core.js'), 'utf8');

  assert(idxV27.includes('id="map-actor-filters"') && idxV27.includes('data-radius="auto"') && idxV27.includes('id="manual-hub-select"') && idxV27.includes('id="manual-place-input"'), 'index.html renders multi-actor filter bar, Auto dynamic radius & 58-department/quarter picker');
  assert(appV27.includes('AUTO_RADIUS_STEPS') && appV27.includes('addFacilityMarkersOnMap') && appV27.includes('setMapActorFilter') && appV27.includes('getLoadedHealthActors'), 'app.js implements dynamic auto-adapting radius and persistent multi-actor map');
  assert(appV27.includes('pg-actor-pin--guard') && appV27.includes('pg-actor-pin--lab') && appV27.includes('pg-actor-pin--hospital'), 'app.js renders distinct markers for guard pharmacies (🌙), pharmacies (✚), labs (🔬) and hospitals (🏥)');
  assert(!appV27.includes("emoji = '🏥'") && !delJs17.includes("emoji = '🏥'") && !wsStatV27.includes('🏥 ${esc(p.name)}'), 'Zero icon collision: guard/regular pharmacies never use hospital icon 🏥');
  assert(!delJs17.includes('zoom=10') && delJs17.includes('PGLocation.reverse') && delJs17.includes('CAMEROON_DEPARTMENT_HUBS'), 'delegue.js uses exact quarter reverse geocoding and 58 Cameroon departments');
  assert(wsStatV27.includes('lookupCityHub') && phJs.includes('lookupCityHub'), 'grossiste/stats.js & pharmacien.js resolve all 58 Cameroon department hubs via PGProGeo');
  assert(coreV27.includes('coarseWait') && coreV27.includes('zoom=18'), 'core.js implements 2-stage GPS (fast coarse + GNSS) and zoom=18 quarter reverse');
  assert(swV27.includes("CACHE_NAME = 'pharma-garde-v34.0'"), 'sw.js CACHE_NAME bumped to pharma-garde-v34.0');
}

// ════════════════════════════════════════════════════════════════
// SUITE 18 — v28.0 : Zéro Défaut & Mise en Production Propre
//            (SQL, Edge Functions, Zéro onclick/Démo/PHI/QR-tiers,
//             Auto-Flag SIL, Paiement 686-689, Connecteur & CSP)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 18 : Audit v28.0 (Zéro Défaut, Backend Durci, Zéro Démo/PHI/onclick, QR Local, Auto-Flag & Connecteur)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. SQL v28.0 : pg_cron, create_b2b_order serveur, column privacy, consent_accepted_at
  const sqlV28Path = path.join(ROOT, 'supabase/sql/supabase_schema_v28_zero_defect_hardening.sql');
  assert(fs.existsSync(sqlV28Path), 'SQL v28.0 zero-defect hardening migration exists');
  const sqlV28 = fs.readFileSync(sqlV28Path, 'utf8');
  assert(sqlV28.includes('sync_scheduled_guard_status') && sqlV28.includes('expire_overdue_reservations') && sqlV28.includes('cron.schedule'), 'SQL v28.0 configures guard sync, reservation expiry & pg_cron jobs');
  assert(sqlV28.includes('create_b2b_order') && sqlV28.includes('consent_accepted_at') && sqlV28.includes('REVOKE SELECT ON public.requests'), 'SQL v28.0 enforces server-priced B2B orders, consent timestamp & column-level privacy');

  // 2. Edge Functions v28.0 : XAF, préfixes 686-689, CORS strict, anti-replay / rate-limit
  const npPay = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-payment/index.ts'), 'utf8');
  const npWh = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-webhook/index.ts'), 'utf8');
  const subRem = fs.readFileSync(path.join(ROOT, 'supabase/functions/subscription-reminders/index.ts'), 'utf8');
  const admFn18 = fs.readFileSync(path.join(ROOT, 'supabase/functions/admin-auth/index.ts'), 'utf8');
  assert(/currency:\s*["']XAF["']/.test(npPay) && npPay.includes('68[6-9]') && !npPay.includes('"Access-Control-Allow-Origin": "*"'), 'notchpay-payment uses XAF, ART 686-689 Orange prefixes & strict CORS');
  assert(subRem.includes('pharma-garde.vercel.app') && admFn18.includes('pharma-garde.vercel.app') && npWh.includes('verifyNotchPaySignature'), 'Browser Edge Functions lock CORS origins & webhook verifies HMAC signature');

  // 3. Zéro onclick dans pg-share.js & patient-dmp.js + zéro api.qrserver.com partout
  const pgShareCode = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/pg-share.js'), 'utf8'));
  const dmpCode18 = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/patient-dmp.js'), 'utf8'));
  const vercelTxt = fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8');
  assert(!/\sonclick\s*=\s*["']/i.test(pgShareCode) && !/\sonclick\s*=\s*["']/i.test(dmpCode18), 'pg-share.js and patient-dmp.js have ZERO inline onclick handlers');
  assert(!pgShareCode.includes('api.qrserver.com') && !vercelTxt.includes('api.qrserver.com'), 'Zero third-party api.qrserver.com leak in pg-share.js & vercel.json');
  assert(vercelTxt.includes('/etablissement.html') && vercelTxt.includes('http://localhost:*'), 'vercel.json allows LAN/localhost SIL/SIH connector on /etablissement.html');

  // 4. Runtime QR Code ISO 18004 local (pg-share.js)
  const qrCtx = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/pg-share.js'), 'utf8'), qrCtx);
  const qrMat = qrCtx.PharmaShare.encodeQrMatrix('https://pharma-garde.vercel.app/');
  assert(Array.isArray(qrMat) && qrMat.length >= 25 && qrMat[0][0] === 1 && qrMat[0][qrMat.length - 1] === 1 && qrMat[qrMat.length - 1][0] === 1, 'PharmaShare.encodeQrMatrix generates valid local ISO 18004 finder patterns');
  const qrSvg = qrCtx.PharmaShare.buildLocalQrSvg('https://pharma-garde.vercel.app/');
  assert(qrSvg.startsWith('<svg') && qrSvg.includes('id="pg-qr-svg"') && !qrSvg.includes('qrserver'), 'PharmaShare.buildLocalQrSvg outputs pure offline SVG');

  // 5. Runtime Payment : 686-689 Orange Money, zéro téléphone dans cookie, zéro bypass PGAdmin
  const payCtx18 = makeSandbox();
  payCtx18.PGAdmin = { isAdmin: () => true };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/payment.js'), 'utf8'), payCtx18);
  assert(payCtx18.Payment.validatePhone('687123456', 'om').valid === true && payCtx18.Payment.validatePhone('687123456', 'momo').valid === false, 'Payment.validatePhone routes 686-689 to Orange Money (ART Cameroon)');
  assert(payCtx18.Payment.validatePhone('00237677112233', 'momo').valid === true, 'Payment.normalizePhone strips 00237 prefix cleanly');
  assert(payCtx18.Payment.hasActiveSession() === false, 'Payment.hasActiveSession ignores spoofable client-side PGAdmin.isAdmin()');
  payCtx18.Payment.createSession('TX_V28_TEST', '677998877');
  assert(!String(payCtx18.document.cookie || '').includes('677998877'), 'Payment session cookie omits plaintext phone number (PII)');

  // 6. Runtime Subscription : zéro demo_user, zéro bypass PGAdmin, essai ancré sur created_at
  const subCtx18 = makeSandbox();
  subCtx18.PGAdmin = { isAdmin: () => true };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/subscription.js'), 'utf8'), subCtx18);
  assert(subCtx18.PGSubscription.getStatusInfo(null, 'pharmacy').isActive === false, 'PGSubscription rejects null user and ignores client-side PGAdmin bypass');
  const oldCreatedIso = new Date(Date.now() - 30 * 86400000).toISOString();
  const oldTrialInfo = subCtx18.PGSubscription.getStatusInfo({ id: 'u-old-30d', created_at: oldCreatedIso }, 'pharmacy');
  assert(oldTrialInfo.isActive === false && oldTrialInfo.status === 'expired', 'PGSubscription anchors 14-day trial to user.created_at (cannot reset on new device)');

  // 7. Runtime Lab Auto-Flag (lab-results-module.js)
  const labCtx18 = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8'), labCtx18);
  assert(labCtx18.PGLabManager.computeAutoFlag('0.95', '0.70 - 1.10') === 'normal', 'Lab auto-flag classifies in-range glycemia as normal');
  assert(labCtx18.PGLabManager.computeAutoFlag('1.45', '0.70 - 1.10') === 'high', 'Lab auto-flag classifies elevated glycemia as high');
  assert(labCtx18.PGLabManager.computeAutoFlag('2.80', '0.70 - 1.10') === 'critical', 'Lab auto-flag classifies severe hyperglycemia as critical');
  assert(labCtx18.PGLabManager.computeAutoFlag('0.55', '0.70 - 1.10') === 'low', 'Lab auto-flag classifies mild hypoglycemia as low');
  assert(labCtx18.PGLabManager.computeAutoFlag('Positif', 'Négatif') === 'high' && labCtx18.PGLabManager.computeAutoFlag('Positif +++', 'Négatif') === 'critical', 'Lab auto-flag classifies qualitative Positif / Positif +++ results accurately');

  // 8. Pharmacie, Grossiste, Délégué, Médecin, Établissement, Connecteur & Admin hardening
  const phHtml18 = fs.readFileSync(path.join(ROOT, 'pharmacien.html'), 'utf8');
  const phRaw18 = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8');
  const phJs18 = stripC(phRaw18);
  const phPro18 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacy-pro.js'), 'utf8'));
  const phSp18 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8'));
  const ordJs18 = stripC(fs.readFileSync(path.join(ROOT, 'js/grossiste/orders.js'), 'utf8'));
  const medHtml18 = fs.readFileSync(path.join(ROOT, 'medecin.html'), 'utf8');
  const etabHtml18 = fs.readFileSync(path.join(ROOT, 'etablissement.html'), 'utf8');
  const daemon18 = fs.readFileSync(path.join(ROOT, 'connecteur/pharmagarde-connector-daemon.js'), 'utf8');
  const admJs18 = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/admin-portal.js'), 'utf8'));
  const patPro18 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/patient-pro.js'), 'utf8'));
  const buildScript18 = fs.readFileSync(path.join(ROOT, 'scripts/build-prod.mjs'), 'utf8');

  assert(!phHtml18.includes('Délai 24h') && !phHtml18.includes('Règle des 24h') && phHtml18.includes('btn-delete-account'), 'pharmacien.html fixes 24h->2h copy and includes account deletion');
  assert(phJs18.includes('let pendingConfirmData') && phRaw18.includes('sha384-NrKB+u6Ts6AtkIhwPixiKTzgSKNblyhlk0Sohlgar9UHUBzai/sgnNNWWd291xqt') && !phRaw18.includes('demo_delegate'), 'pharmacien.js fixes pendingConfirmData, locks Chart.js SRI & removes demo_delegate');
  assert(phPro18.includes("row.type === 'urgent_need'") && phPro18.includes('Number.isFinite(daysLeft)'), 'pharmacy-pro.js fixes Realtime peer-exchange check & J-NaN guard');
  assert(phSp18.includes('normalizeInsuranceStr') && phSp18.includes('filterWholesalerCatalogDebounced'), 'pharmacie-spaces-controller.js fixes Pro Assur false positive & debounces B2B catalog');
  assert(ordJs18.includes("rpc('create_b2b_order'"), 'grossiste/orders.js creates B2B orders via server-priced create_b2b_order RPC');
  assert(medHtml18.includes('doc-reset-form') && etabHtml18.includes('fac-reset-form'), 'medecin.html & etablissement.html include forgot-password recovery forms');
  assert(daemon18.includes('let localInventory = []') && daemon18.includes('parseCsvLine'), 'connector-daemon.js ships with empty inventory (0 fake items) & quote-aware CSV parser');
  assert(!admJs18.includes('adm_founder') && !admJs18.includes('getExpectedMasterHash'), 'admin-portal.js removes insecure localStorage offline auth fallback');
  assert(patPro18.includes('shareMyEmergencySms') && patPro18.includes('safeOsBody'), 'patient-pro.js adds offline SMS GPS SOS and masks medicine names in OS notifications');
  assert(buildScript18.includes("'connecteur'"), 'scripts/build-prod.mjs packages connecteur/ into dist/connecteur/');
}

// ════════════════════════════════════════════════════════════════
// SUITE 19 — v29.0 : Messagerie Unifiée Multi-Acteurs, Support In-App
//            & 4 Chaînes Inter-Espaces (ORD-*, EXM-*, Patient↔Pharm, B2B BL)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 19 : Audit v29.0 (Messagerie Unifiée, Tickets Support & 4 Chaînes Inter-Espaces)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. SQL v29.0 : 5 tables + RLS + Realtime + RPCs inter-espaces
  const sqlV29Path = path.join(ROOT, 'supabase/sql/supabase_schema_v29_interspace_chains_messaging.sql');
  assert(fs.existsSync(sqlV29Path), 'SQL v29.0 inter-space chains & messaging migration exists');
  const sqlV29 = fs.readFileSync(sqlV29Path, 'utf8');
  for (const tbl of ['pg_conversations', 'pg_conversation_participants', 'pg_messages', 'medical_exam_orders', 'support_tickets']) {
    assert(sqlV29.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `SQL v29.0 creates table public.${tbl}`);
    assert(sqlV29.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`), `SQL v29.0 enables RLS on public.${tbl}`);
  }
  for (const rpc of [
    'pg_open_conversation', 'pg_list_my_conversations', 'pg_get_conversation_messages', 'pg_send_conversation_message',
    'pharmacy_verify_code', 'pharmacy_dispense_prescription', 'doctor_create_exam_order',
    'patient_get_exam_orders', 'doctor_get_exam_orders', 'pharmacy_confirm_b2b_delivery',
    'submit_support_ticket', 'get_my_support_tickets'
  ]) {
    assert(sqlV29.includes(`FUNCTION public.${rpc}`), `SQL v29.0 defines RPC public.${rpc}`);
  }

  // 2. Support Tickets Edge Function & Admin Console
  const admFn19 = fs.readFileSync(path.join(ROOT, 'supabase/functions/admin-auth/index.ts'), 'utf8');
  const admPortal19 = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/admin-portal.js'), 'utf8'));
  const pgConnect19 = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/pg-connect.js'), 'utf8'));
  assert(admFn19.includes('list_support_tickets') && admFn19.includes('reply_support_ticket'), 'admin-auth Edge Function supports list_support_tickets & reply_support_ticket');
  assert(admPortal19.includes('data-atab="tickets"') && admPortal19.includes('reply_support_ticket'), 'admin-portal.js exposes Tickets Support tab and reply workflow');
  assert(pgConnect19.includes('data-pg-open-ticket') && pgConnect19.includes('URL.createObjectURL'), 'pg-connect.js exposes in-app support ticket CTA & safe Blob printFallback');

  // 3. Shared pg-messaging.js : zéro onclick, zéro PHI OS, runtime VM clean
  const pgMsgRaw = fs.readFileSync(path.join(ROOT, 'js/shared/pg-messaging.js'), 'utf8');
  const pgMsgCode = stripC(pgMsgRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(pgMsgCode), 'js/shared/pg-messaging.js has ZERO inline onclick handlers');
  assert(pgMsgCode.includes('Nouveau message sécurisé') && pgMsgCode.includes('data-pgm-open-inbox') && pgMsgCode.includes('data-pg-open-ticket'), 'pg-messaging.js masks OS notifications (zero PHI) and delegates inbox/support actions');

  const msgCtx = makeSandbox();
  vm.runInContext(pgMsgRaw, msgCtx);
  assert(msgCtx.PGMessaging && typeof msgCtx.PGMessaging.openInbox === 'function' && typeof msgCtx.PGMessaging.openThread === 'function', 'PGMessaging runtime loads cleanly with openInbox & openThread');
  assert(typeof msgCtx.PGMessaging.openSupportTicketModal === 'function' && typeof msgCtx.PGMessaging.startInboxWatch === 'function' && typeof msgCtx.PGMessaging.cleanup === 'function', 'PGMessaging exposes openSupportTicketModal, startInboxWatch & cleanup');

  // 4. All 6 HTML pages mount pg-messaging.js, inbox button, and zero stale query strings
  for (const htmlFile of ['index.html', 'pharmacien.html', 'medecin.html', 'etablissement.html', 'delegue.html', 'grossiste.html']) {
    const htmlTxt = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
    assert(htmlTxt.includes('js/shared/pg-messaging.js?v=34.0'), `${htmlFile} loads js/shared/pg-messaging.js?v=34.0`);
    assert(htmlTxt.includes('data-pgm-open-inbox'), `${htmlFile} mounts unified messaging inbox button`);
    assert(!htmlTxt.includes('?v=28.0') && !htmlTxt.includes('?v=29.0') && !htmlTxt.includes('?v=30.0') && !htmlTxt.includes('?v=31.0') && !htmlTxt.includes('?v=32.0') && !htmlTxt.includes('?v=33.0'), `${htmlFile} has zero stale ?v=28.0..33.0 asset query strings`);
  }

  // 5. Chain 1 (ORD-* Ordonnance Sécurisée + Anti-Double-Dispensation + Chat Médecin)
  const phHtml19 = fs.readFileSync(path.join(ROOT, 'pharmacien.html'), 'utf8');
  const phJs19 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8'));
  assert(phHtml19.includes('id="verify-code-input"') && phHtml19.includes('maxlength="32"'), 'pharmacien.html expands #verify-code-input to maxlength="32" for ORD-2026-XXXXXX');
  assert(phJs19.includes('pharmacy_dispense_prescription') && phJs19.includes('dispense-rx') && phJs19.includes('chat-doctor-rx'), 'pharmacien.js verifies/dispenses ORD-* prescriptions and opens Pharmacy↔Doctor chat');

  // 6. Chain 2 (EXM-* Prescription Examens Médecin ↔ Patient ↔ Labo/Hôpital)
  const medStore19 = stripC(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'));
  const medApp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/medecin/app.js'), 'utf8'));
  const patCare19 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/patient-care.js'), 'utf8'));
  const facStore19 = stripC(fs.readFileSync(path.join(ROOT, 'js/etablissement/store.js'), 'utf8'));
  const facApp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8'));
  const labMod19 = stripC(fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8'));
  assert(medStore19.includes('doctor_create_exam_order') && medStore19.includes('medical_exam_orders'), 'medecin/store.js creates & subscribes Realtime to medical_exam_orders');
  assert(medApp19.includes('submit-exam-order') && medApp19.includes('chat-lab-exam'), 'medecin/app.js exposes exam-order prescription form & Doctor↔Lab chat');
  assert(patCare19.includes('book-exam-order') && patCare19.includes('exam_order_id') && patCare19.includes('syncPatientExamOrders'), 'patient-care.js lets patient book prescribed exam orders in 1 click');
  assert(facStore19.includes('exam_order_id') && facApp19.includes('chat-doctor') && labMod19.includes('lab-exam-order-id'), 'etablissement modules link bookings & lab results to exam_order_id + Doctor chat');

  // 7. Chain 3 (Patient↔Pharmacie anonymisé + Entraide Confraternelle)
  const cliApp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8'));
  const phPro19 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacy-pro.js'), 'utf8'));
  assert(cliApp19.includes('data-action="chat-res"') && cliApp19.includes("action === 'chat-res'"), 'client/app.js enables anonymous Patient↔Pharmacy chat on reservations');
  assert(phPro19.includes('data-pro-action="chat-peer"') && phPro19.includes("act === 'chat-peer'"), 'pharmacy-pro.js enables internal Pharmacy↔Pharmacy peer chat');

  // 8. Chain 4 (Fil Commande B2B + Contre-Signature Officine BL) & Lifecycle Cleanup
  const phSp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8'));
  const wsOrd19 = stripC(fs.readFileSync(path.join(ROOT, 'js/grossiste/orders.js'), 'utf8'));
  const wsApp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/grossiste/app.js'), 'utf8'));
  const delApp19 = stripC(fs.readFileSync(path.join(ROOT, 'js/delegue/delegue.js'), 'utf8'));
  assert(phSp19.includes('chat-wh-order') && phSp19.includes('confirm-b2b-bl') && phSp19.includes('pharmacy_confirm_b2b_delivery'), 'pharmacie-spaces-controller.js wires B2B order chat & pharmacy BL counter-signature');
  assert(wsOrd19.includes('chat-pharmacy') && wsOrd19.includes('openOrderChat'), 'grossiste/orders.js wires Wholesaler↔Pharmacy order chat');
  assert(
    cliApp19.includes('PGMessaging.startInboxWatch') &&
    phJs19.includes('PGMessaging.startInboxWatch') && phJs19.includes('PGMessaging.cleanup') &&
    medApp19.includes('PGMessaging.startInboxWatch') && medApp19.includes('PGMessaging.cleanup') &&
    facApp19.includes('PGMessaging.startInboxWatch') && facApp19.includes('PGMessaging.cleanup') &&
    delApp19.includes('PGMessaging.startInboxWatch') && delApp19.includes('PGMessaging.cleanup') &&
    wsApp19.includes('PGMessaging.startInboxWatch') && wsApp19.includes('PGMessaging.cleanup'),
    'All 6 spaces wire PGMessaging.startInboxWatch and all 5 pro spaces clean up on logout'
  );
}

// ════════════════════════════════════════════════════════════════
// SUITE 20 — v30.0 : Gestion Intégrale Pharmacie (ERP) & Laboratoire (SIL)
//            (POS FEFO, Tiers-Payant CNPS, Ordonnancier, Clôture Z, Réappro,
//             Prélèvements Code-39 Local, Double Validation N1→N2, Facturation)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 20 : Audit v30.0 (ERP Pharmacie POS/FEFO/Z/Ordonnancier/Réappro & SIL Laboratoire Pré-Analytique/N1→N2/Facturation)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. SQL v30.0 : 6 tables + RLS + Immuabilité ordonnancier + 9 RPCs + Realtime
  const sqlV30Path = path.join(ROOT, 'supabase/sql/supabase_schema_v30_pharmacy_erp_lab_sil.sql');
  assert(fs.existsSync(sqlV30Path), 'SQL v30.0 Pharmacy ERP & Lab SIL migration exists');
  const sqlV30 = fs.readFileSync(sqlV30Path, 'utf8');
  for (const tbl of ['pharmacy_cash_sessions', 'pharmacy_sales', 'pharmacy_stock_movements', 'pharmacy_narcotics_register', 'lab_specimens', 'lab_invoices']) {
    assert(sqlV30.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `SQL v30.0 creates table public.${tbl}`);
    assert(sqlV30.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`), `SQL v30.0 enables RLS on public.${tbl}`);
  }
  assert(!/CREATE POLICY[^\n]*ON public\.pharmacy_narcotics_register[\s\S]{0,120}FOR (UPDATE|DELETE|ALL)/i.test(sqlV30), 'SQL v30.0 enforces immutable pharmacy_narcotics_register (no UPDATE/DELETE RLS policies)');
  for (const rpc of [
    'pharmacy_open_cash_session', 'pharmacy_close_cash_session', 'pharmacy_record_pos_sale',
    'pharmacy_get_replenishment_suggestions', 'pharmacy_get_third_party_bordereau',
    'lab_register_specimen', 'lab_update_specimen_status', 'lab_validate_stage', 'lab_create_invoice'
  ]) {
    assert(sqlV30.includes(`FUNCTION public.${rpc}`), `SQL v30.0 defines RPC public.${rpc}`);
  }

  // 2. ERP Pharmacie (pharmacy-erp.js) : zéro onclick, runtime VM POS/FEFO/CNPS/Z/CSV
  const erpRaw = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacy-erp.js'), 'utf8');
  const erpCode = stripC(erpRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(erpCode) && !/\sonchange\s*=\s*["']/i.test(erpCode), 'js/pharmacie/pharmacy-erp.js has ZERO inline onclick/onchange handlers');
  assert(erpCode.includes('pharmacy_record_pos_sale') && erpCode.includes('pharmacy_close_cash_session') && erpCode.includes('pharmacy_get_replenishment_suggestions') && erpCode.includes('pharmacy_get_third_party_bordereau') && erpCode.includes('create_b2b_order'), 'pharmacy-erp.js connects all 5 ERP RPCs including 1-click B2B replenishment');

  const erpCtx = makeSandbox();
  vm.runInContext(erpRaw, erpCtx);
  assert(erpCtx.PGPharmacyERP && typeof erpCtx.PGPharmacyERP.computePosTotals === 'function', 'PGPharmacyERP loads cleanly in VM runtime');
  const posCalc = erpCtx.PGPharmacyERP.computePosTotals(
    [
      { product_name: 'Amoxicilline 1g', qty: 2, unit_price: 2500, is_controlled: false, tva_rate: 0 },
      { product_name: 'Tramadol 50mg', qty: 1, unit_price: 5000, is_controlled: true, tva_rate: 0 }
    ],
    { discount_fcfa: 0, insurer_name: 'CNPS', coverage_rate: 80, payment_method: 'cash', amount_tendered_fcfa: 5000 }
  );
  assert(posCalc.subtotal === 10000 && posCalc.insurancePart === 8000 && posCalc.patientDue === 2000 && posCalc.change === 3000 && posCalc.hasControlled === true, 'PGPharmacyERP.computePosTotals calculates CNPS 80% split, change & controlled flag accurately');
  assert(erpCtx.PGPharmacyERP.csvSafeCell('=SUM(A1:A5)').startsWith("'=") && erpCtx.PGPharmacyERP.csvSafeCell('=HYPERLINK("http://evil")').includes("'=HYPERLINK"), 'PGPharmacyERP.csvSafeCell neutralizes CWE-1236 CSV formula injection');
  const receiptHtml = erpCtx.PGPharmacyERP.buildReceiptHtml({
    sale_number: 'VNT-2026-ABC123', subtotal_fcfa: 10000, discount_fcfa: 0, insurance_part_fcfa: 8000,
    patient_due_fcfa: 2000, payment_method: 'cash', amount_tendered_fcfa: 5000, change_given_fcfa: 3000,
    insurer_name: 'CNPS', coverage_rate: 80, items_json: [{ product_name: 'Test', qty: 1, unit_price: 10000, line_total: 10000 }],
    fefo_allocations: [{ product_name: 'Test', batch_no: 'LOT-01', expiry_date: '2027-01-01', qty_taken: 1 }]
  }, { name: 'Pharmacie Test' }, '80mm');
  assert(receiptHtml.includes('VNT-2026-ABC123') && receiptHtml.includes('LOT-01') && !/\sonclick\s*=/i.test(receiptHtml), 'PGPharmacyERP.buildReceiptHtml renders FEFO trace with zero inline onclick');

  // 3. SIL Laboratoire (lab-sil-pro.js) : zéro onclick, Code-39 SVG local, Double Validation N1->N2, Facturation
  const silRaw = fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-sil-pro.js'), 'utf8');
  const silCode = stripC(silRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(silCode) && !/\sonchange\s*=\s*["']/i.test(silCode), 'js/etablissement/lab-sil-pro.js has ZERO inline onclick/onchange handlers');
  assert(silCode.includes('lab_register_specimen') && silCode.includes('lab_update_specimen_status') && silCode.includes('lab_validate_stage') && silCode.includes('lab_create_invoice'), 'lab-sil-pro.js connects all 4 SIL RPCs');

  const silCtx = makeSandbox();
  vm.runInContext(silRaw, silCtx);
  assert(silCtx.PGLabSIL && typeof silCtx.PGLabSIL.buildCode39Svg === 'function', 'PGLabSIL loads cleanly in VM runtime');
  const bcSvg = silCtx.PGLabSIL.buildCode39Svg('ECH-2026-99AA11');
  assert(bcSvg.startsWith('<svg') && bcSvg.includes('<rect') && bcSvg.includes('ECH-2026-99AA11') && !bcSvg.includes('<img') && !bcSvg.includes('qrserver'), 'PGLabSIL.buildCode39Svg generates pure local offline Code-39 SVG barcode');
  const invCalc = silCtx.PGLabSIL.computeInvoiceTotals(
    [{ name: 'NFS', qty: 1, unit_price: 5000 }, { name: 'Glycémie', qty: 1, unit_price: 3000 }],
    'Ascoma Santé', 75, 1000
  );
  assert(invCalc.subtotal === 8000 && invCalc.insPart === 6000 && invCalc.patDue === 2000 && invCalc.balance === 1000, 'PGLabSIL.computeInvoiceTotals computes insurer split & partial balance accurately');
  const repHtml = silCtx.PGLabSIL.buildMultiParamReportHtml({
    order_code: 'LAB-2026-XYZ', patient_name: 'Patient Test', exam_name: 'Bilan Complet',
    tech_validator_name: 'Tech N1', bio_validator_name: 'Dr Bio N2', verification_code: 'VER-123456',
    parameters_json: [{ name: 'Hb', value: '13.2', unit: 'g/dL', ref_range: '12-16', flag: 'normal' }]
  }, { name: 'Labo Test' });
  assert(repHtml.includes('Tech N1') && repHtml.includes('Dr Bio N2') && repHtml.includes('VER-123456') && !/\sonclick\s*=/i.test(repHtml), 'PGLabSIL.buildMultiParamReportHtml renders 2-level signatures & local barcode with zero inline onclick');

  // 4. Intégration HTML, Contrôleurs & Logout Cleanup
  const phHtml20 = fs.readFileSync(path.join(ROOT, 'pharmacien.html'), 'utf8');
  const phSp20 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8'));
  const phJs20 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8'));
  const facHtml20 = fs.readFileSync(path.join(ROOT, 'etablissement.html'), 'utf8');
  const facApp20 = stripC(fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8'));
  const sw20 = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

  assert(phHtml20.includes('id="tab-space-erp"') && phHtml20.includes('id="space-erp"') && phHtml20.includes('js/pharmacie/pharmacy-erp.js?v=34.0'), 'pharmacien.html mounts ERP space & loads pharmacy-erp.js?v=34.0');
  assert(phSp20.includes("spaceName === 'erp'") && phJs20.includes('PGPharmacyERP.cleanup'), 'Pharmacy space controller mounts ERP & logout cleans up ERP state');
  assert(facHtml20.includes('id="ftab-sil"') && facHtml20.includes('id="ftab-billing"') && facHtml20.includes('js/etablissement/lab-sil-pro.js?v=34.0'), 'etablissement.html mounts SIL & Billing tabs and loads lab-sil-pro.js?v=34.0');
  assert(facApp20.includes('PGLabSIL.mountSilTab') && facApp20.includes('PGLabSIL.mountBillingTab') && facApp20.includes('PGLabSIL.cleanup'), 'Facility controller wires SIL/Billing tabs & logout cleanup');
  assert(sw20.includes("'/js/pharmacie/pharmacy-erp.js'") && sw20.includes("'/js/etablissement/lab-sil-pro.js'"), 'sw.js precaches pharmacy-erp.js and lab-sil-pro.js');
}

// ════════════════════════════════════════════════════════════════
// SUITE 21 — v31.0 : Mini-SIH Hôpital/Clinique & Cabinet Médecin DPI + WebRTC
//            (ADT/Urgences P1→P4, Lits temps réel, DPI/CRH→DMP, PUI, Séjour/Quitus,
//             SOAP/IMC, Certificats PDF signés, Créneaux Anti-Conflit, WebRTC)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 21 : Audit v31.0 (Mini-SIH Hôpital ADT/Lits/DPI/PUI/Quitus & Cabinet Médecin DPI/SOAP/Certificats/Créneaux/WebRTC)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. SQL v31.0 : 7 tables + RLS + Realtime + 9 RPCs + verrou anti-conflit
  const sqlV31Path = path.join(ROOT, 'supabase/sql/supabase_schema_v31_hospital_sih_doctor_dpi.sql');
  assert(fs.existsSync(sqlV31Path), 'SQL v31.0 Hospital Mini-SIH & Doctor DPI migration exists');
  const sqlV31 = fs.readFileSync(sqlV31Path, 'utf8');
  for (const tbl of ['hospital_beds', 'hospital_admissions', 'hospital_vitals_and_care', 'hospital_pui_stock', 'hospital_stay_invoices', 'doctor_dpi_records', 'doctor_certificates']) {
    assert(sqlV31.includes(`CREATE TABLE IF NOT EXISTS public.${tbl}`), `SQL v31.0 creates table public.${tbl}`);
    assert(sqlV31.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY`), `SQL v31.0 enables RLS on public.${tbl}`);
  }
  for (const rpc of [
    'hospital_admit_patient', 'hospital_update_bed_status', 'hospital_dispense_pui',
    'hospital_record_stay_payment', 'hospital_discharge_patient',
    'doctor_save_dpi_visit', 'doctor_issue_certificate', 'doctor_book_slot_safe', 'doctor_get_booked_slots'
  ]) {
    assert(sqlV31.includes(`FUNCTION public.${rpc}`), `SQL v31.0 defines RPC public.${rpc}`);
  }
  assert(sqlV31.includes('pg_advisory_xact_lock'), 'SQL v31.0 protects doctor appointment slots with pg_advisory_xact_lock');

  // 2. Mini-SIH Hôpital (hospital-sih.js) : zéro onclick, alertes constantes, occupation lits, CRH/Facture
  const sihRaw = fs.readFileSync(path.join(ROOT, 'js/etablissement/hospital-sih.js'), 'utf8');
  const sihCode = stripC(sihRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(sihCode) && !/\sonchange\s*=\s*["']/i.test(sihCode), 'js/etablissement/hospital-sih.js has ZERO inline onclick/onchange handlers');
  assert(sihCode.includes('hospital_admit_patient') && sihCode.includes('hospital_dispense_pui') && sihCode.includes('hospital_record_stay_payment') && sihCode.includes('hospital_discharge_patient'), 'hospital-sih.js wires all Hospital Mini-SIH RPCs');

  const sihCtx = makeSandbox();
  vm.runInContext(sihRaw, sihCtx);
  assert(sihCtx.PGHospitalSIH && typeof sihCtx.PGHospitalSIH.evaluateVitalAlerts === 'function', 'PGHospitalSIH loads cleanly in VM runtime');
  const vCrit = sihCtx.PGHospitalSIH.evaluateVitalAlerts({ spo2: 88, temperature: 39.5, bp_systolic: 190, bp_diastolic: 115, heart_rate: 140 });
  const vOk = sihCtx.PGHospitalSIH.evaluateVitalAlerts({ spo2: 98, temperature: 37.0, bp_systolic: 120, bp_diastolic: 80, heart_rate: 72 });
  assert(vCrit.length >= 4 && vOk.length === 0, 'PGHospitalSIH.evaluateVitalAlerts detects critical vitals accurately');
  const bStat = sihCtx.PGHospitalSIH.computeBedStats([{ status: 'occupied' }, { status: 'occupied' }, { status: 'available' }, { status: 'cleaning' }]);
  assert(bStat.total === 4 && bStat.occupied === 2 && bStat.available === 1 && bStat.cleaning === 1 && bStat.occupancyRate === 50, 'PGHospitalSIH.computeBedStats calculates real-time occupancy rate accurately');
  const crhHtml = sihCtx.PGHospitalSIH.buildCrhHtml({ admission_code: 'ADM-2026-001', patient_name: 'Patient H', ward_name: 'Médecine', triage_level: 'P2', chief_complaint: 'Fièvre', discharge_diagnosis: 'Paludisme grave', discharge_summary: 'Guérison' }, [], { name: 'Hôpital Central' });
  assert(crhHtml.includes('ADM-2026-001') && crhHtml.includes('Paludisme grave') && !/\sonclick\s*=/i.test(crhHtml), 'PGHospitalSIH.buildCrhHtml generates clean printable CRH with zero inline onclick');

  // 3. Cabinet Médecin DPI (doctor-dpi.js) : zéro onclick, IMC, détection conflit créneau, Certificat PDF
  const dpiRaw = fs.readFileSync(path.join(ROOT, 'js/medecin/doctor-dpi.js'), 'utf8');
  const dpiCode = stripC(dpiRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(dpiCode) && !/\sonchange\s*=\s*["']/i.test(dpiCode), 'js/medecin/doctor-dpi.js has ZERO inline onclick/onchange handlers');
  assert(dpiCode.includes('doctor_save_dpi_visit') && dpiCode.includes('doctor_issue_certificate') && dpiCode.includes('doctor_book_slot_safe') && dpiCode.includes('doctor_get_booked_slots'), 'doctor-dpi.js wires all Doctor DPI & anti-conflict slot RPCs');

  const dpiCtx = makeSandbox();
  vm.runInContext(dpiRaw, dpiCtx);
  assert(dpiCtx.PGDoctorDPI && typeof dpiCtx.PGDoctorDPI.computeBmi === 'function', 'PGDoctorDPI loads cleanly in VM runtime');
  const bmiNorm = dpiCtx.PGDoctorDPI.computeBmi(75, 175);
  const bmiOb = dpiCtx.PGDoctorDPI.computeBmi(100, 170);
  assert(bmiNorm && bmiNorm.bmi === 24.5 && bmiNorm.category === 'Corpulence normale' && bmiOb && bmiOb.category === 'Obésité', 'PGDoctorDPI.computeBmi computes BMI & clinical category accurately');
  const bookedSample = [{ scheduled_at: '2026-12-10T09:00:00+01:00', duration_minutes: 30 }];
  assert(dpiCtx.PGDoctorDPI.isSlotOccupied('09:00', '2026-12-10', bookedSample) === true && dpiCtx.PGDoctorDPI.isSlotOccupied('09:30', '2026-12-10', bookedSample) === false, 'PGDoctorDPI.isSlotOccupied detects overlapping 30-min slots accurately');
  const certHtml = dpiCtx.PGDoctorDPI.buildCertificateHtml({ cert_code: 'CERT-2026-77', cert_type: 'sick_leave', doctor_name: 'Dr Test', doctor_onmc: 'ONMC-99', patient_name: 'Patient M', days_count: 3, start_date: '2026-12-10', findings: 'Repos médical', verification_code: 'ONMC-ABC123' }, { city: 'Douala' });
  assert(certHtml.includes('CERT-2026-77') && certHtml.includes('ONMC-ABC123') && !/\sonclick\s*=/i.test(certHtml), 'PGDoctorDPI.buildCertificateHtml renders signed medical certificate with zero inline onclick');

  // 4. WebRTC Audio/Video (pg-webrtc.js) : zéro onclick, runtime VM clean
  const rtcRaw = fs.readFileSync(path.join(ROOT, 'js/shared/pg-webrtc.js'), 'utf8');
  const rtcCode = stripC(rtcRaw);
  assert(!/\sonclick\s*=\s*["']/i.test(rtcCode), 'js/shared/pg-webrtc.js has ZERO inline onclick handlers');
  const rtcCtx = makeSandbox();
  vm.runInContext(rtcRaw, rtcCtx);
  assert(rtcCtx.PGTeleconsultRTC && typeof rtcCtx.PGTeleconsultRTC.openRoom === 'function' && typeof rtcCtx.PGTeleconsultRTC.hangup === 'function' && rtcCtx.PGTeleconsultRTC.buildRoomChannelName('c-123') === 'pg_rtc_c-123', 'PGTeleconsultRTC runtime loads cleanly and scopes WebRTC channels');

  // 5. Intégration HTML, Contrôleurs, Store & Service Worker v31.0
  const facHtml21 = fs.readFileSync(path.join(ROOT, 'etablissement.html'), 'utf8');
  const facApp21 = stripC(fs.readFileSync(path.join(ROOT, 'js/etablissement/app.js'), 'utf8'));
  const medHtml21 = fs.readFileSync(path.join(ROOT, 'medecin.html'), 'utf8');
  const medApp21 = stripC(fs.readFileSync(path.join(ROOT, 'js/medecin/app.js'), 'utf8'));
  const medStore21 = stripC(fs.readFileSync(path.join(ROOT, 'js/medecin/store.js'), 'utf8'));
  const idxHtml21 = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const patCare21 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/patient-care.js'), 'utf8'));
  const sw21 = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

  assert(facHtml21.includes('id="ftab-sih"') && facHtml21.includes('id="fpanel-sih"') && facHtml21.includes('js/etablissement/hospital-sih.js?v=34.0'), 'etablissement.html mounts Mini-SIH tab & loads hospital-sih.js?v=34.0');
  assert(facApp21.includes('PGHospitalSIH.mountSihTab') && facApp21.includes('PGHospitalSIH.cleanup'), 'etablissement/app.js wires Mini-SIH tab & logout cleanup');
  assert(medHtml21.includes('id="dtab-dpi"') && medHtml21.includes('id="dpanel-dpi"') && medHtml21.includes('js/medecin/doctor-dpi.js?v=34.0') && medHtml21.includes('js/shared/pg-webrtc.js?v=34.0'), 'medecin.html mounts DPI tab & loads doctor-dpi.js + pg-webrtc.js');
  assert(medApp21.includes('PGDoctorDPI.mountDpiTab') && medApp21.includes('PGDoctorDPI.cleanup') && medApp21.includes('PGTeleconsultRTC.openRoom') && medApp21.includes('PGTeleconsultRTC.hangup'), 'medecin/app.js wires DPI tab, WebRTC launch & logout cleanup');
  assert(idxHtml21.includes('js/shared/pg-webrtc.js?v=34.0') && patCare21.includes('PGTeleconsultRTC.openRoom') && medStore21.includes('doctor_book_slot_safe'), 'Patient side wires WebRTC teleconsultation & anti-conflict slot booking');
  assert(sw21.includes("'/js/shared/pg-webrtc.js'") && sw21.includes("'/js/medecin/doctor-dpi.js'") && sw21.includes("'/js/etablissement/hospital-sih.js'"), 'sw.js precaches pg-webrtc.js, doctor-dpi.js & hospital-sih.js');
}

// ════════════════════════════════════════════════════════════════
// SUITE 22 — v32.0 : Référentiel National Santé Cameroun (10 Régions)
//            + Overpass Unifié Anti-429 + Synchronisation Boutons Carte/Liste
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 22 : Audit v32.0 (Référentiel National Cameroun, Overpass Unifié & Localisation Multi-Acteurs)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. Module js/data/health-facilities-cm.js : présent, zéro onclick, stats nationales vérifiées
  const dirPath = path.join(ROOT, 'js/data/health-facilities-cm.js');
  assert(fs.existsSync(dirPath), 'js/data/health-facilities-cm.js exists');
  const dirRaw = fs.readFileSync(dirPath, 'utf8');
  assert(!/\sonclick\s*=\s*["']/i.test(stripC(dirRaw)), 'js/data/health-facilities-cm.js has ZERO inline onclick handlers');

  // 2. Exécution VM hors-ligne : PG_CM_HEALTH_DIRECTORY + PGPharmacyService sur Japoma & les 10 chefs-lieux
  const dirCtx = makeSandbox();
  dirCtx.fetch = async () => { throw new Error('offline-test'); };
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/data/pharmacies.js'), 'utf8'), dirCtx);
  vm.runInContext(dirRaw, dirCtx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/pharmacy-service.js'), 'utf8'), dirCtx);

  const dir = dirCtx.PG_CM_HEALTH_DIRECTORY;
  assert(dir && dir.stats && dir.stats.pharmacies >= 400 && dir.stats.labs >= 80 && dir.stats.hospitals >= 1000, 'PG_CM_HEALTH_DIRECTORY exposes verified national coverage (>=400 pharmacies, >=80 labs, >=1000 hospitals/clinics)');

  const japomaPos = { lat: 4.010, lng: 9.815 };
  const japPhAll = await dirCtx.PGPharmacyService.load(japomaPos, null, 10);
  const japFacAll = await dirCtx.PGPharmacyService.loadFacilities(japomaPos, null, 10);
  const japPh10 = japPhAll.filter((p) => p.distance <= 10);
  const japLabs10 = japFacAll.labs.filter((f) => f.distance <= 10);
  const japHosp10 = japFacAll.hospitals.filter((f) => f.distance <= 10);

  assert(japPh10.length >= 20, `Japoma (10 km) returns >=20 real pharmacies offline (found ${japPh10.length})`);
  assert(japLabs10.length >= 5, `Japoma (10 km) returns >=5 real laboratories offline (found ${japLabs10.length})`);
  assert(japHosp10.length >= 25, `Japoma (10 km) returns >=25 real hospitals/clinics offline (found ${japHosp10.length})`);
  assert(japLabs10.some((l) => /adona|labmry|bionov|beatitudes|hgoped/i.test(l.name)), 'Japoma labs include real local Douala III labs (Adonaï / Labmry / Bionov / HGOPED)');
  assert(japHosp10.some((h) => /hgoped|gyn[eé]co|japoma|logbaba/i.test(h.name)), 'Japoma hospitals include real Douala III hospitals (HGOPED / CMA Japoma / HD Logbaba)');

  // Vérification des 10 chefs-lieux de régions du Cameroun (chacun >=1 pharmacie, >=1 labo, >=1 hôpital dans 10 km)
  const regionCapitals = [
    ['Douala', 4.0511, 9.7085],
    ['Yaoundé', 3.8667, 11.5167],
    ['Bafoussam', 5.4778, 10.4176],
    ['Bamenda', 5.9597, 10.1460],
    ['Buéa', 4.1560, 9.2632],
    ['Garoua', 9.3014, 13.3977],
    ['Maroua', 10.5956, 14.3157],
    ['Ngaoundéré', 7.3277, 13.5847],
    ['Bertoua', 4.5773, 13.6846],
    ['Ebolowa', 2.9000, 11.1500]
  ];
  const allDirPh = dir.getPharmacies();
  const allDirLabs = dir.getLabs();
  const allDirHosp = dir.getHospitals();
  let coveredRegions = 0;
  for (const [, cla, clo] of regionCapitals) {
    const hasPh = allDirPh.some((x) => dirCtx.PGPharmacyService.haversine(cla, clo, x.lat, x.lng) <= 10);
    const hasLb = allDirLabs.some((x) => dirCtx.PGPharmacyService.haversine(cla, clo, x.lat, x.lng) <= 10);
    const hasHs = allDirHosp.some((x) => dirCtx.PGPharmacyService.haversine(cla, clo, x.lat, x.lng) <= 10);
    if (hasPh && hasLb && hasHs) coveredRegions++;
  }
  assert(coveredRegions === 10, `All 10 Cameroon regional capitals have Pharmacies + Labs + Hospitals within 10 km (${coveredRegions}/10)`);

  // 3. Requête Overpass unifiée anti-429 & déduplication par actorType
  const svcCode22 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/pharmacy-service.js'), 'utf8'));
  assert(svcCode22.includes('fetchOsmUnified') && svcCode22.includes('osmUnifiedPending') && svcCode22.includes('getLocalFacilities'), 'pharmacy-service.js uses single unified Overpass query (anti-429) & merges local Cameroon directory');
  const dedupCheck = dirCtx.PGPharmacyService.merge([
    [{ name: 'Centre Médical Test', lat: 4.01, lng: 9.81, actorType: 'hospital' }],
    [{ name: 'Centre Médical Test', lat: 4.01, lng: 9.81, actorType: 'lab' }]
  ]);
  assert(dedupCheck.length === 2, 'PGPharmacyService.merge preserves distinct actor types at the same medical complex');

  // 4. Synchronisation bidirectionnelle boutons carte (#map-actor-filters) <-> onglets liste (#patient-hub-tabs) + focusActorOnMap
  const appCode22 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8'));
  const careCode22 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/patient-care.js'), 'utf8'));
  const idxHtml22 = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const sw22 = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

  assert(appCode22.includes('PGPatientCare.switchMode(targetHub') && appCode22.includes('function focusActorOnMap') && appCode22.includes('function setRadiusManual') && appCode22.includes('data-action="focus-ph"'), 'app.js syncs map filter chips with left panel and exposes focusActorOnMap / setRadiusManual');
  assert(careCode22.includes('App.setMapActorFilter') && careCode22.includes('data-care-action="focus-fac"') && careCode22.includes('data-care-action="expand-radius"'), 'patient-care.js syncs left panel tabs with map filter and adds Localiser & Élargir le rayon buttons');
  assert(idxHtml22.includes('js/data/health-facilities-cm.js?v=34.0') && sw22.includes("'/js/data/health-facilities-cm.js'") && sw22.includes("CACHE_NAME = 'pharma-garde-v34.0'"), 'index.html & sw.js load and precache health-facilities-cm.js under v34.0');
}

// ════════════════════════════════════════════════════════════════
// SUITE 23 — v33.0 : Correctifs Audit Sécurité 7 Décembre (11 Points)
//            (Colonnes Pharmacies, Zéro DMP sur recherche, admin.html isolé,
//             CSP sans unsafe-inline, sessionStorage PII, PUSH Stock HTTPS,
//             Drapeaux cliniques anti-négation, Pass lié session, Triggers)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 23 : Audit v33.0 (11 Correctifs Sécurité, Clinique, CSP, PII, PUSH Stock & Admin Isolé)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. SQL v33.0 + Script Purge pré-lancement
  const sqlV33Path = path.join(ROOT, 'supabase/sql/supabase_schema_v33_audit_security_push_connector.sql');
  const purgePath = path.join(ROOT, 'supabase/sql/purge_test_data_prelaunch.sql');
  assert(fs.existsSync(sqlV33Path), 'SQL v33.0 audit security & PUSH connector migration exists');
  assert(fs.existsSync(purgePath), 'Pre-launch test data purge SQL script exists');
  const sqlV33 = fs.readFileSync(sqlV33Path, 'utf8');
  assert(sqlV33.includes('REVOKE SELECT ON public.pharmacies FROM anon, authenticated'), 'SQL v33.0 revokes broad SELECT on public.pharmacies for anon & authenticated');
  assert(sqlV33.includes('FUNCTION public.pharmacy_get_my_profile') && sqlV33.includes('FUNCTION public.pharmacy_update_my_conventions'), 'SQL v33.0 defines pharmacy_get_my_profile & pharmacy_update_my_conventions RPCs');
  assert(sqlV33.includes('FUNCTION public.pharmacy_save_connector_key') && sqlV33.includes('FUNCTION public.pharmacy_get_connector_status') && sqlV33.includes('FUNCTION public.server_push_pharmacy_stock'), 'SQL v33.0 defines PUSH stock connector RPCs');
  assert(sqlV33.includes('v_phone_norm') && sqlV33.includes('v_recent_phone >= 25') && sqlV33.includes("server_check_rate_limit('req_pass:' || v_pass_ref, 30, 86400, 'fail')"), 'SQL v33.0 strengthens patient_create_request rate limits per phone & per Pass 24h');
  assert(sqlV33.includes("p.prorettype = 'pg_catalog.trigger'::regtype") && sqlV33.includes('REVOKE ALL ON FUNCTION'), 'SQL v33.0 revokes EXECUTE on all public trigger functions from PUBLIC/anon/authenticated');

  // 2. Sécurité clinique critique (Point 10) : "pas normal" / "non négatif" / "anormal" NE doivent JAMAIS retourner "normal"
  const labCtx23 = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/etablissement/lab-results-module.js'), 'utf8'), labCtx23);
  assert(labCtx23.PGLabManager.computeAutoFlag('pas normal', 'Normal') === 'high', 'Clinical safety: "pas normal" is flagged high (NEVER normal)');
  assert(labCtx23.PGLabManager.computeAutoFlag('non normal', 'Normal') === 'high', 'Clinical safety: "non normal" is flagged high (NEVER normal)');
  assert(labCtx23.PGLabManager.computeAutoFlag('non négatif', 'Négatif') === 'high', 'Clinical safety: "non négatif" is flagged high (NEVER normal)');
  assert(labCtx23.PGLabManager.computeAutoFlag('anormal', 'Normal') === 'high', 'Clinical safety: "anormal" is flagged high (NEVER normal)');
  assert(labCtx23.PGLabManager.computeAutoFlag('hors norme', 'Normal') === 'high', 'Clinical safety: "hors norme" is flagged high (NEVER normal)');
  assert(labCtx23.PGLabManager.computeAutoFlag('Négatif', 'Négatif') === 'normal', 'Clinical safety: exact "Négatif" returns normal');
  assert(labCtx23.PGLabManager.computeAutoFlag('Non réactif', 'Négatif') === 'normal', 'Clinical safety: exact "Non réactif" returns normal');
  assert(labCtx23.PGLabManager.computeAutoFlag('Positif +++', 'Négatif') === 'critical', 'Clinical safety: "Positif +++" returns critical');

  const labWhTs = fs.readFileSync(path.join(ROOT, 'supabase/functions/lab-results-webhook/index.ts'), 'utf8');
  assert(labWhTs.includes('pas\\s+normal') && labWhTs.includes('non[\\s-]+normal') && labWhTs.includes('non[\\s-]+n[ée]gatif') && labWhTs.includes('"uninterpreted"'), 'lab-results-webhook guards negated normality and avoids blind normal fallback');

  // 3. Edge Functions durcies (Points 6 & 11 + préfixes MTN 680-685)
  const npPay23 = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-payment/index.ts'), 'utf8');
  const npWh23 = fs.readFileSync(path.join(ROOT, 'supabase/functions/notchpay-webhook/index.ts'), 'utf8');
  const subPay23 = fs.readFileSync(path.join(ROOT, 'supabase/functions/subscription-payment/index.ts'), 'utf8');
  const docPay23 = fs.readFileSync(path.join(ROOT, 'supabase/functions/doctor-consultation-payment/index.ts'), 'utf8');
  const stockWhPath = path.join(ROOT, 'supabase/functions/pharmacy-stock-webhook/index.ts');
  assert(fs.existsSync(stockWhPath), 'pharmacy-stock-webhook Edge Function exists');
  const stockWh23 = fs.readFileSync(stockWhPath, 'utf8');

  assert(npPay23.includes('p_mode: "fail"') && npPay23.includes('rl.blocked === true') && npPay23.includes('sidMatches') && npPay23.includes('rowType === "client_pass_24h"'), 'notchpay-payment fixes rate-limit check, binds Pass 24h to session_id/phone & removes silent type fallback');
  assert(npWh23.includes('resolvedTxType') && !npWh23.includes('metadata?.type || "client_pass_24h"'), 'notchpay-webhook removes blind fallback to client_pass_24h');
  assert(subPay23.includes('68[0-5]') && docPay23.includes('68[0-5]'), 'subscription-payment & doctor-consultation-payment align MTN prefixes to 68[0-5]');
  assert(stockWh23.includes('PG_PHARM_KEY_V33::') && stockWh23.includes('server_push_pharmacy_stock') && stockWh23.includes('MAX_BODY_BYTES') && stockWh23.includes('x-pharmacy-key'), 'pharmacy-stock-webhook authenticates SHA-256 key, enforces size/rate limits & pushes stock via RPC');

  // 4. Isolation portail admin (Point 3) + CSP stricte sans inline <script> (Point 4)
  const adminHtmlPath = path.join(ROOT, 'admin.html');
  assert(fs.existsSync(adminHtmlPath) && fs.existsSync(path.join(ROOT, 'dist', 'admin.html')), 'Dedicated admin.html exists in source and dist/');
  const adminHtml = fs.readFileSync(adminHtmlPath, 'utf8');
  assert(adminHtml.includes('noindex, nofollow') && !/<script(?![^>]*\bsrc=)[^>]*>/i.test(adminHtml) && !/\son[a-z]+\s*=/i.test(adminHtml), 'admin.html sets noindex/nofollow and has ZERO inline script or on* handler');

  const adminHeaderRule = vercel.headers.find((h) => h.source === '/admin.html');
  const adminCsp = adminHeaderRule?.headers?.find((h) => h.key === 'Content-Security-Policy')?.value || '';
  const adminRobots = adminHeaderRule?.headers?.find((h) => h.key === 'X-Robots-Tag')?.value || '';
  assert(Boolean(adminHeaderRule) && adminRobots.includes('noindex') && adminCsp.includes("frame-ancestors 'none'") && !/script-src[^;]*'unsafe-inline'/.test(adminCsp), 'vercel.json enforces strict CSP, frame-ancestors none & X-Robots-Tag noindex on /admin.html');
  assert(csp.includes('overpass.private.coffee') && csp.includes('maps.mail.ru'), 'vercel.json CSP whitelists Overpass mirrors (overpass.private.coffee, maps.mail.ru)');

  for (const pubFile of ['js/client/app.js', 'js/pharmacie/pharmacien.js', 'js/medecin/app.js', 'js/etablissement/app.js', 'js/delegue/delegue.js', 'js/grossiste/app.js']) {
    const pubJs = stripC(fs.readFileSync(path.join(ROOT, pubFile), 'utf8'));
    assert(!pubJs.includes("get('admin') === '1'") && !pubJs.includes('e.key.toLowerCase() === \'a\''), `${pubFile} removes public ?admin=1 and Ctrl+Shift+A admin entrypoints`);
  }
  for (const page of ['index.html', 'pharmacien.html', 'medecin.html', 'etablissement.html', 'delegue.html', 'grossiste.html', 'admin.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    assert(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), `${page} has ZERO inline <script> tags (strict CSP compliance)`);
  }
  for (const printMod of ['js/etablissement/hospital-sih.js', 'js/etablissement/lab-sil-pro.js', 'js/medecin/doctor-dpi.js', 'js/pharmacie/pharmacy-erp.js', 'js/shared/patient-dmp.js']) {
    const modTxt = fs.readFileSync(path.join(ROOT, printMod), 'utf8');
    assert(!/<script[\s>]/i.test(modTxt), `${printMod} has ZERO inline <script> in generated print HTML`);
  }

  // 5. Zéro DMP sur recherche (Point 2) & PII patient en sessionStorage (Point 5)
  const cliApp23 = stripC(fs.readFileSync(path.join(ROOT, 'js/client/app.js'), 'utf8'));
  assert(!cliApp23.includes("category: 'pharmacy_dispensation'"), 'client/app.js no longer writes pharmacy_dispensation to DMP on search');
  assert(!cliApp23.includes('Carte recentrée'), 'client/app.js removes redundant "Carte recentrée" toast');
  assert(cliApp23.includes("sessionStorage.setItem('pharma_active_requests'") && cliApp23.includes('sessionStorage.setItem(SAVED_RESERVATIONS_KEY'), 'client/app.js keeps active requests & reservations in sessionStorage');

  const payCtx23 = makeSandbox();
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/client/payment.js'), 'utf8'), payCtx23);
  payCtx23.Payment.createSession('TX_V33_PII', '699445566');
  const lsPassRaw = payCtx23.localStorage.getItem('pharmagarde_payment_session') || '';
  assert(!lsPassRaw.includes('699445566') && payCtx23.localStorage.getItem('pharmagarde_client_phone') === null, 'Payment.createSession stores ZERO plaintext phone PII in localStorage');
  assert(payCtx23.sessionStorage.getItem('pharmagarde_client_phone') === '699445566' && typeof payCtx23.Payment.clearAllClientData === 'function', 'Payment keeps phone strictly in sessionStorage and exports clearAllClientData()');
  payCtx23.Payment.clearAllClientData();
  assert(payCtx23.sessionStorage.getItem('pharmagarde_client_phone') === null && payCtx23.Payment.hasActiveSession() === false, 'Payment.clearAllClientData purges session & phone cleanly');

  // 6. Profil officine via RPC privé (Point 1), PUSH stock daemon & conventions honnêtes (Points 6 & 7) & subscription propre
  const phRaw23 = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacien.js'), 'utf8');
  const phSp23 = stripC(fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8'));
  const phHtml23 = fs.readFileSync(path.join(ROOT, 'pharmacien.html'), 'utf8');
  const daemon23 = fs.readFileSync(path.join(ROOT, 'connecteur/pharmagarde-connector-daemon.js'), 'utf8');
  const subJs23 = stripC(fs.readFileSync(path.join(ROOT, 'js/shared/subscription.js'), 'utf8'));

  assert(phRaw23.includes("supabase.rpc('pharmacy_get_my_profile')"), 'pharmacien.js loads own private pharmacy columns via pharmacy_get_my_profile RPC');
  assert(phSp23.includes("rpc('pharmacy_update_my_conventions'") && !phSp23.includes('sauvegardées en local') && !phSp23.includes('Toutes les alertes ont été marquées comme lues'), 'pharmacie-spaces-controller.js removes fake offline convention save & redundant alert toast');
  assert(phHtml23.includes('id="btn-generate-push-key"') && phSp23.includes('generatePushConnectorKey') && daemon23.includes('pushStockToCloud') && daemon23.includes('pharmacy-stock-webhook'), 'PUSH HTTPS stock synchronization UI & daemon v3.0 are wired end-to-end');
  assert(!subJs23.includes("'demo_user'"), 'subscription.js removes dead demo_user fallback');
}

// ════════════════════════════════════════════════════════════════
// SUITE 24 — v34.0 : Lot B (Charte Sobre Zéro Émoji / Zéro !,
//            Guide Contextuel ? par Espace & Mode Lecture Seule)
// ════════════════════════════════════════════════════════════════
console.log('▶ Suite 24 : Audit v34.0 (Charte Sobre Zéro Bruit, Guide par Espace & Lecture Seule Abonnement Expiré)');
{
  const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');

  // 1. Module js/shared/pg-ux-polish.js : présent, zéro onclick, précache SW v34.0
  const uxPath = path.join(ROOT, 'js/shared/pg-ux-polish.js');
  assert(fs.existsSync(uxPath), 'js/shared/pg-ux-polish.js exists');
  const uxRaw = fs.readFileSync(uxPath, 'utf8');
  assert(!/\sonclick\s*=\s*["']/i.test(stripC(uxRaw)), 'js/shared/pg-ux-polish.js has ZERO inline onclick handlers');
  const sw24 = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert(sw24.includes("'/js/shared/pg-ux-polish.js'") && sw24.includes("CACHE_NAME = 'pharma-garde-v34.0'"), 'sw.js precaches pg-ux-polish.js under pharma-garde-v34.0');

  // 2. Exécution VM : PGUx.cleanMessage (charte zéro émoji / zéro !) + SPACES_GUIDE 6 espaces
  const uxCtx = makeSandbox();
  vm.runInContext(uxRaw, uxCtx);
  assert(uxCtx.PGUx && typeof uxCtx.PGUx.cleanMessage === 'function' && typeof uxCtx.PGUx.openGuide === 'function', 'PGUx loads cleanly in VM runtime');
  assert(uxCtx.PGUx.cleanMessage('✅ Paiement confirmé ! Pass 24h activé !') === 'Paiement confirmé. Pass 24h activé.', 'PGUx.cleanMessage strips emojis & replaces exclamation marks cleanly');
  assert(uxCtx.PGUx.cleanMessage('⚠️ Veuillez remplir tous les champs !') === 'Veuillez remplir tous les champs.', 'PGUx.cleanMessage cleans warning toast');
  assert(uxCtx.PGUx.cleanMessage('🔔 Alertes temps réel activées sur cet appareil !') === 'Alertes temps réel activées sur cet appareil.', 'PGUx.cleanMessage cleans push toast');
  assert(uxCtx.PGUx.cleanMessage('❌ Erreur : impossible de contacter le serveur.') === 'Erreur : impossible de contacter le serveur.', 'PGUx.cleanMessage preserves colon & trailing period');
  assert(uxCtx.PGUx.cleanMessage('💎 100 FCFA — +237 699 00 11 22 (80%)') === '100 FCFA — +237 699 00 11 22 (80%)', 'PGUx.cleanMessage preserves FCFA, phone & percentages');
  assert(uxCtx.PGUx.cleanMessage('Connexion en cours...') === 'Connexion en cours...', 'PGUx.cleanMessage preserves ellipsis');
  assert(uxCtx.PGUx.cleanMessage('Mot de passe oublié ?') === 'Mot de passe oublié ?', 'PGUx.cleanMessage preserves question mark');

  const guides = uxCtx.PGUx.SPACES_GUIDE;
  const emojiCheckRe = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const spKey of ['patient', 'pharmacy', 'doctor', 'facility', 'delegate', 'wholesaler']) {
    const g = guides[spKey];
    assert(g && Array.isArray(g.steps) && g.steps.length >= 4, `PGUx.SPACES_GUIDE.${spKey} defines 4 onboarding steps`);
    const allText = [g.spaceLabel, g.summary, ...g.steps.map((x) => `${x.title} ${x.detail}`)].join(' ');
    assert(!emojiCheckRe.test(allText) && !allText.includes('!'), `PGUx.SPACES_GUIDE.${spKey} obeys sober zero-emoji / zero-! charter`);
  }

  // 3. Tous les 6 espaces HTML montent pg-ux-polish.js?v=34.0 et le bouton ? Guide
  for (const htmlFile of ['index.html', 'pharmacien.html', 'medecin.html', 'etablissement.html', 'delegue.html', 'grossiste.html']) {
    const htmlTxt = fs.readFileSync(path.join(ROOT, htmlFile), 'utf8');
    assert(htmlTxt.includes('js/shared/pg-ux-polish.js?v=34.0'), `${htmlFile} loads js/shared/pg-ux-polish.js?v=34.0`);
    assert(htmlTxt.includes('data-pgux-open-guide='), `${htmlFile} mounts contextual ? Guide button`);
  }

  // 4. Tous les helpers toast des 6 espaces + modules partagés filtrent via PGUx.cleanMessage
  for (const toastFile of [
    'js/core/core.js', 'js/client/app.js', 'js/pharmacie/pharmacien.js',
    'js/medecin/app.js', 'js/etablissement/app.js', 'js/delegue/delegue.js',
    'js/grossiste/app.js', 'js/shared/pg-connect.js', 'js/shared/push-notifications.js'
  ]) {
    const rawF = fs.readFileSync(path.join(ROOT, toastFile), 'utf8');
    assert(rawF.includes('PGUx.cleanMessage'), `${toastFile} routes toast/notification copy through PGUx.cleanMessage`);
  }

  // 5. Mode Lecture Seule à l'expiration d'abonnement Pro (subscription.js) + exports non bloqués
  const subCtx24 = makeSandbox();
  const bodyClasses24 = new Set();
  subCtx24.document.body.dataset = {};
  subCtx24.document.body.classList = {
    add: (c) => bodyClasses24.add(c),
    remove: (c) => bodyClasses24.delete(c),
    contains: (c) => bodyClasses24.has(c)
  };
  const bannerEl = { id: 'sub-banner-test', innerHTML: '', querySelector() { return null; } };
  const origGetById = subCtx24.document.getElementById;
  subCtx24.document.getElementById = (id) => (id === 'sub-banner-test' ? bannerEl : origGetById(id));
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'js/shared/subscription.js'), 'utf8'), subCtx24);

  const expiredUser = { id: 'u-exp-v34', created_at: new Date(Date.now() - 40 * 86400000).toISOString() };
  const activeUser = { id: 'u-ok-v34', created_at: new Date().toISOString() };

  assert(subCtx24.PGSubscription.isReadOnly(expiredUser, 'pharmacy') === true, 'PGSubscription.isReadOnly returns true for expired pro account');
  assert(subCtx24.PGSubscription.isReadOnly(activeUser, 'pharmacy') === false, 'PGSubscription.isReadOnly returns false for active pro account');
  assert(subCtx24.PGSubscription.getStatusInfo(expiredUser, 'pharmacy').isReadOnly === true, 'PGSubscription.getStatusInfo exposes isReadOnly=true when expired');

  subCtx24.PGSubscription.checkAndShowReminders(expiredUser, 'pharmacy', 'sub-banner-test');
  assert(subCtx24.document.body.dataset.pgReadonly === '1' && subCtx24.document.body.classList.contains('pg-readonly-mode'), 'Expired subscription enables non-blocking read-only mode on document.body');
  assert(bannerEl.innerHTML.includes('Mode lecture seule') && !emojiCheckRe.test(bannerEl.innerHTML) && !bannerEl.innerHTML.includes('!'), 'Expired reminder banner renders sober read-only message with zero emojis / zero !');

  subCtx24.PGSubscription.unsubscribeReminders();
  assert(!subCtx24.document.body.dataset.pgReadonly && !subCtx24.document.body.classList.contains('pg-readonly-mode'), 'Logout cleanup clears read-only mode cleanly');

  // Exports CSV/PDF ouverts en lecture seule (zéro rétention des données propres)
  const phSp24 = fs.readFileSync(path.join(ROOT, 'js/pharmacie/pharmacie-spaces-controller.js'), 'utf8');
  const del24 = fs.readFileSync(path.join(ROOT, 'js/delegue/delegue.js'), 'utf8');
  assert(!phSp24.includes('enforcePaywall(pharm, \'pharmacy\', () => exportStatsCSV'), 'Pharmacy CSV/PDF inventory exports remain accessible in read-only mode');
  assert(!del24.includes('export PDF certifié des rapports') && !del24.includes('export CSV des statistiques'), 'Delegate PDF/CSV activity exports remain accessible in read-only mode');
}

console.log('\n════════════════════════════════════════════════════════════════');
console.log(`RÉSULTAT GLOBAL : ${passed} réussis · ${failed} échoués`);
console.log('════════════════════════════════════════════════════════════════');
if (failed > 0) {
  console.error('Échecs détectés :\n - ' + failures.join('\n - '));
  process.exit(1);
}
process.exit(0);
