/**
 * Pharma-Garde v25.0 — Daemon Connecteur Universel SIL / SIH (Laboratoires, Hôpitaux & Cliniques)
 * ────────────────────────────────────────────────────────────────────────────────────────────────
 * Programme local léger (zéro dépendance externe) à exécuter sur le serveur du laboratoire,
 * de l'hôpital ou de la clinique :
 *   • Compatible OpenLIS, SENAITE / Bika LIMS, OpenMRS, OpenClinic GA, GNU Health, GLIMS, SilLab
 *   • Supporte JSON, CSV, HL7 v2 (ORU^R01) et FHIR R4 (DiagnosticReport / Bundle)
 *   • Surveille automatiquement le dossier d'export `./exports_analyses/` (toutes les 15s)
 *   • Pousse instantanément chaque résultat validé vers Pharma-Garde en HTTPS strict
 *   • Expose une API locale sécurisée sur http://127.0.0.1:8090 (token `X-Connector-Token`)
 *
 * Lancement : node pharmagarde-sil-sih-connector.js
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8090);
const CONFIG_FILE = path.join(__dirname, 'sil-sih-config.json');
const WATCH_DIR = path.join(__dirname, 'exports_analyses');
const SENT_LOG = path.join(__dirname, 'sent_results_index.json');
const MAX_FILE_BYTES = 1024 * 1024; // 1 Mo max par fichier d'analyse
const MAX_RESP_BYTES = 65536;       // 64 Ko max par réponse HTTP
const MAX_SENT_HASHES = 50000;

let config = {
  facility_id: '',
  facility_name: 'Laboratoire / Hôpital Connecté',
  facility_type: 'laboratory',
  software_vendor: 'openlis',
  webhook_url: 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/lab-results-webhook',
  api_key: process.env.PG_FACILITY_API_KEY || '',
  poll_interval_ms: 15000,
  local_token: ''
};

let sentHashes = new Set();
let recentResults = [];
let lastSyncAt = new Date().toISOString();

function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      config = Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
      console.log(`[SIL/SIH] Configuration chargée (${String(config.software_vendor || '').toUpperCase()} — ${config.facility_name})`);
    } catch (e) {
      console.warn('[SIL/SIH] Erreur lecture sil-sih-config.json:', e.message);
    }
  }
  if (fs.existsSync(SENT_LOG)) {
    try {
      const arr = JSON.parse(fs.readFileSync(SENT_LOG, 'utf8'));
      if (Array.isArray(arr)) sentHashes = new Set(arr);
    } catch (e) {}
  }
  if (!fs.existsSync(WATCH_DIR)) {
    try { fs.mkdirSync(WATCH_DIR, { recursive: true }); } catch (e) {}
  }
}

function saveSentHashes() {
  try {
    fs.writeFileSync(SENT_LOG, JSON.stringify(Array.from(sentHashes).slice(-MAX_SENT_HASHES), null, 2));
  } catch (e) {}
}

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function postToPharmaGarde(payload, contentType) {
  return new Promise((resolve) => {
    if (!config.webhook_url || !config.api_key) {
      resolve({ ok: false, skipped: true, reason: 'Clé API cloud non renseignée (mode local uniquement)' });
      return;
    }
    try {
      const urlObj = new URL(config.webhook_url);
      const isLocal = urlObj.hostname === 'localhost' || urlObj.hostname === '127.0.0.1';
      if (urlObj.protocol !== 'https:' && !(urlObj.protocol === 'http:' && isLocal)) {
        resolve({ ok: false, error: 'Protocole HTTPS obligatoire pour transmettre des données de santé.' });
        return;
      }
      const bodyStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const lib = urlObj.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers: {
          'Content-Type': contentType || 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
          'X-Facility-Key': config.api_key
        },
        timeout: 12000
      }, (res) => {
        let data = '';
        let receivedBytes = 0;
        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes <= MAX_RESP_BYTES) data += chunk.toString('utf8');
        });
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      });
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.write(bodyStr);
      req.end();
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

let isScanning = false;
async function scanExportFolder() {
  if (isScanning) return { processed: 0, skipped_reentrant: true };
  isScanning = true;
  try {
    lastSyncAt = new Date().toISOString();
    if (!fs.existsSync(WATCH_DIR)) return { processed: 0 };
    const files = fs.readdirSync(WATCH_DIR).filter((f) => /\.(json|hl7|txt|csv)$/i.test(f));
    let processed = 0;

    for (const file of files) {
      const fullPath = path.join(WATCH_DIR, file);
      try {
        const st = fs.lstatSync(fullPath);
        if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE_BYTES) continue;

        const raw = fs.readFileSync(fullPath, 'utf8');
        const sig = sha256(file + '::' + raw);
        if (sentHashes.has(sig)) continue;

        const lowerName = file.toLowerCase();
        let pushRes = null;
        let proto = 'UNKNOWN';

        if ((lowerName.endsWith('.hl7') || lowerName.endsWith('.txt')) && raw.includes('MSH|')) {
          proto = 'HL7_V2';
          pushRes = await postToPharmaGarde(raw, 'text/plain');
        } else if (lowerName.endsWith('.json')) {
          const parsed = JSON.parse(raw);
          proto = (parsed.resourceType === 'DiagnosticReport' || parsed.resourceType === 'Bundle') ? 'FHIR_R4' : 'JSON';
          pushRes = await postToPharmaGarde(parsed, 'application/json');
        } else if (lowerName.endsWith('.csv')) {
          proto = 'CSV';
          const lines = raw.split(/\r?\n/).filter(Boolean);
          const sep = lines[0] && lines[0].includes(';') ? ';' : ',';
          const params = [];
          for (let i = 1; i < lines.length; i++) {
            const cols = lines[i].split(sep).map((c) => c.trim().replace(/^["']|["']$/g, ''));
            if (cols[0]) params.push({ name: cols[0], value: cols[1] || '', unit: cols[2] || '', ref_range: cols[3] || '', flag: (cols[4] || '').toLowerCase() });
          }
          const payload = {
            patient_code: file.split('_')[0].toUpperCase(),
            exam_name: file.replace(/\.csv$/i, ''),
            parameters: params,
            source_system: 'sih_connector'
          };
          pushRes = await postToPharmaGarde(payload, 'application/json');
        }

        if (pushRes) {
          recentResults.unshift({
            ref: sig.slice(0, 12),
            protocol: proto,
            received_at: new Date().toISOString(),
            pushed: pushRes.ok === true
          });
          // Ne marquer comme envoyé que si le webhook cloud a confirmé HTTP 2xx (évite toute perte de résultat !)
          if (pushRes && pushRes.ok === true) {
            sentHashes.add(sig);
            processed++;
          }
          console.log(`[SIL/SIH] Lot #${sig.slice(0, 10)} (${proto}) : ${pushRes.ok ? 'TRANSMIS' : 'ÉCHEC / RETRY'}`);
        }
      } catch (e) {
        console.warn('[SIL/SIH] Erreur traitement fichier:', e.message);
      }
    }
    if (processed > 0) saveSentHashes();
    recentResults = recentResults.slice(0, 100);
    return { processed, total_indexed: recentResults.length };
  } finally {
    isScanning = false;
  }
}

loadConfig();

const SIL_ALLOWED_ORIGIN = process.env.PG_ALLOWED_ORIGIN || 'https://pharma-garde.vercel.app';
const SIL_BIND_HOST = process.env.PG_BIND_HOST || '127.0.0.1';
const silRuntimeToken = String(process.env.PG_SIL_LOCAL_TOKEN || config.local_token || crypto.randomBytes(24).toString('hex')).trim();

const server = http.createServer(async (req, res) => {
  const reqOrigin = String(req.headers.origin || '');
  res.setHeader('Access-Control-Allow-Origin', (reqOrigin === SIL_ALLOWED_ORIGIN || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)) ? reqOrigin : SIL_ALLOWED_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Connector-Token');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const auth = String(req.headers['x-connector-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')).trim();
  const ba = Buffer.from(auth), bb = Buffer.from(silRuntimeToken);
  if (ba.length !== bb.length || !crypto.timingSafeEqual(ba, bb)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'Token connecteur invalide' }));
    return;
  }

  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      service: 'Pharma-Garde SIL/SIH Universal Connector v25.0',
      software_vendor: config.software_vendor,
      facility_name: config.facility_name,
      total_results: recentResults.length,
      last_sync: lastSyncAt
    }));
    return;
  }

  if (req.url === '/api/results' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, items: recentResults, last_sync: lastSyncAt }));
    return;
  }

  if (req.url === '/api/sync-now' && req.method === 'POST') {
    const summary = await scanExportFolder();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...summary, last_sync: lastSyncAt }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ success: false, error: 'Route inconnue' }));
});

server.listen(PORT, SIL_BIND_HOST, () => {
  console.log(`\n🧬 Pharma-Garde SIL/SIH Connector v25.0 actif sur http://${SIL_BIND_HOST}:${PORT}`);
  console.log(`   Dossier surveillé : ${WATCH_DIR}`);
  console.log(`   Logiciel cible    : ${String(config.software_vendor || '').toUpperCase()}`);
  scanExportFolder();
  setInterval(scanExportFolder, Math.max(5000, config.poll_interval_ms || 15000));
});
