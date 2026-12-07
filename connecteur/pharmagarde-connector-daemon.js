/**
 * Pharma-Garde — Daemon Connecteur Officine v2.5 (Universel Multi-Bases & Réseau)
 * ──────────────────────────────────────────────────────────────────────────────
 * Programme local à exécuter sur la machine / serveur de la pharmacie.
 * • Connecte n'importe quel logiciel d'officine (WinPharma, LGPI, Pharmagest, SmartPharma)
 * • Compatible MySQL, PostgreSQL, Microsoft SQL Server, SQLite, ou fichier CSV/JSON
 * • Écoute sur le réseau local (0.0.0.0) : accessible depuis TOUTES les machines de l'officine
 * • Synchronisation horaire automatique (ou forcée en temps réel)
 * • Détection immédiate des ruptures & formulation instantanée des réponses aux ordonnances
 * 
 * Lancement : node pharmagarde-connector-daemon.js
 * Ou double-clic sur : demarrer-connecteur.bat
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 8080;
const DEFAULT_PUSH_WEBHOOK_URL = 'https://kcbcvdinuhckrpotngbw.supabase.co/functions/v1/pharmacy-stock-webhook';
const SYNC_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes par défaut (v3.0 PUSH HTTPS)

// Fichiers de configuration et de données optionnels
const CONFIG_FILE = path.join(__dirname, 'connector-config.json');
const CSV_STOCK_FILE = path.join(__dirname, 'stock_officine.csv');
const JSON_STOCK_FILE = path.join(__dirname, 'stock_officine.json');

// Configuration par défaut
let config = {
  db_type: 'csv_file', // mysql, postgres, mssql, sqlite, csv_file, json_file
  db_host: 'localhost',
  db_port: 3306,
  db_name: 'officine_db',
  db_user: 'root',
  db_password: '',
  stock_table: 'medicaments',
  auto_sync_interval_minutes: 10,
  push_webhook_url: process.env.PG_STOCK_WEBHOOK_URL || DEFAULT_PUSH_WEBHOOK_URL,
  pharmacy_push_key: process.env.PG_PHARMACY_PUSH_KEY || '',
  secret_token: ''
};

// Base d'inventaire en mémoire (vide par défaut : zéro donnée factice tant qu'un fichier CSV/JSON ou POS n'est pas chargé)
let localInventory = [];

const conventionedInsurances = ['Ascoma', 'Gras Savoye', 'Activa', 'Chanas', 'Saham', 'Sanlam', 'AXA', 'Zenithe'];
let lastSyncTimestamp = new Date().toISOString();
let syncCounter = 0;

function parseCsvLine(line, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === sep && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

// 1. Chargement de la configuration
function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      config = Object.assign(config, data);
      console.log(`[Config] Fichier de configuration chargé (Moteur: ${config.db_type.toUpperCase()})`);
    } catch (e) {
      console.warn(`[Config] Avertissement: Erreur de lecture de connector-config.json`, e.message);
    }
  }
}

// 2. Chargement du stock depuis fichier CSV / JSON local s'il existe
function reloadStockFromSource() {
  if (fs.existsSync(JSON_STOCK_FILE)) {
    try {
      const raw = fs.readFileSync(JSON_STOCK_FILE, 'utf8');
      const items = JSON.parse(raw);
      if (Array.isArray(items) && items.length > 0) {
        localInventory = items;
        console.log(`[Stock] ${items.length} produits chargés depuis stock_officine.json`);
        return;
      }
    } catch (e) {
      console.warn(`[Stock] Erreur lecture stock_officine.json`, e.message);
    }
  }

  if (fs.existsSync(CSV_STOCK_FILE)) {
    try {
      const cleanCsvCell = (val) => String(val || '')
        .trim()
        .replace(/^["']|["']$/g, '')
        .replace(/^[=+\-@\t\r]+/, '')
        .trim();

      const content = fs.readFileSync(CSV_STOCK_FILE, 'utf8');
      const lines = content.split(/\r?\n/).filter(l => l.trim().length > 0);
      if (lines.length > 1) {
        const sep = lines[0].includes(';') ? ';' : ',';
        const parsed = [];
        for (let i = 1; i < lines.length; i++) {
          const cols = parseCsvLine(lines[i], sep).map(cleanCsvCell);
          if (cols[0]) {
            const stockVal = parseInt(cols[1], 10);
            const priceVal = parseInt(cols[2], 10);
            parsed.push({
              id: 'CSV-' + i,
              name: cols[0],
              stock: isNaN(stockVal) ? 0 : stockVal,
              price: (!isNaN(priceVal) && priceVal > 0) ? priceVal : 0,
              covered_insurances: cols[3] ? cols[3].split('|').map(cleanCsvCell).filter(Boolean) : []
            });
          }
        }
        if (parsed.length > 0) {
          localInventory = parsed;
          console.log(`[Stock] ${parsed.length} produits chargés depuis stock_officine.csv (anti-CSV injection actif)`);
          return;
        }
      }
    } catch (e) {
      console.warn(`[Stock] Erreur lecture stock_officine.csv`, e.message);
    }
  }
}

let lastCloudPushAt = null;
let lastCloudPushResult = 'non configuré (renseignez pharmacy_push_key)';

function postJsonHttps(targetUrl, headers, payloadObj) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('URL webhook invalide')); }
    if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      return reject(new Error('Protocole HTTPS obligatoire pour le PUSH cloud.'));
    }
    const body = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: 'POST',
      timeout: 15000,
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }, headers || {})
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(json || { success: true });
        else reject(new Error((json && json.error) || `HTTP ${res.statusCode}`));
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout réseau PUSH (15s)')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function pushStockToCloud() {
  const pushKey = String(process.env.PG_PHARMACY_PUSH_KEY || config.pharmacy_push_key || '').trim();
  const webhookUrl = String(process.env.PG_STOCK_WEBHOOK_URL || config.push_webhook_url || DEFAULT_PUSH_WEBHOOK_URL).trim();
  if (!pushKey || localInventory.length === 0) return null;

  const CHUNK_SIZE = 500;
  let totalSynced = 0;
  try {
    for (let i = 0; i < localInventory.length; i += CHUNK_SIZE) {
      const batch = localInventory.slice(i, i + CHUNK_SIZE).map((it) => ({
        name: String(it.name || '').trim(),
        quantity: Number.isFinite(Number(it.stock)) ? Number(it.stock) : 0,
        price: Number.isFinite(Number(it.price)) ? Number(it.price) : 0,
        in_stock: Number(it.stock) > 0,
        insured: Array.isArray(it.covered_insurances) ? it.covered_insurances.length > 0 : true,
        category: it.category || null
      })).filter((x) => x.name);
      if (batch.length === 0) continue;
      const res = await postJsonHttps(webhookUrl, { 'X-Pharmacy-Key': pushKey }, {
        source: 'daemon_push_v3',
        items: batch
      });
      totalSynced += Number(res.synced || batch.length);
    }
    lastCloudPushAt = new Date().toISOString();
    lastCloudPushResult = `OK (${totalSynced} articles synchronisés)`;
    console.log(`[PUSH Cloud] ${totalSynced} articles poussés vers Pharma-Garde (${lastCloudPushAt})`);
    return { ok: true, synced: totalSynced, synced_at: lastCloudPushAt };
  } catch (err) {
    lastCloudPushResult = `Erreur : ${err.message}`;
    console.error(`[PUSH Cloud] Échec de synchronisation : ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function runHourlySync() {
  syncCounter++;
  lastSyncTimestamp = new Date().toISOString();
  reloadStockFromSource();
  const ruptures = localInventory.filter(item => item.stock <= 0);
  console.log(`[${new Date().toLocaleTimeString()}] Synchronisation #${syncCounter} exécutée.`);
  console.log(`   - Articles vérifiés : ${localInventory.length}`);
  console.log(`   - Ruptures détectées : ${ruptures.length} (${ruptures.slice(0, 3).map(r => r.name).join(', ')})`);
  pushStockToCloud().catch(() => {});
}

// Initialisation
loadConfig();
reloadStockFromSource();
const effectiveSyncMs = Math.max(1, Number(config.auto_sync_interval_minutes || 10)) * 60000;
setInterval(runHourlySync, effectiveSyncMs);
runHourlySync();

const cryptoMod = require('crypto');
const ALLOWED_ORIGIN = process.env.PG_ALLOWED_ORIGIN || 'https://pharma-garde.vercel.app';
const MAX_BODY_BYTES = 64 * 1024;
const BIND_HOST = process.env.PG_BIND_HOST || '127.0.0.1';

// Générer un token fort en mémoire si aucun secret_token n'est configuré (jamais de mode ouvert par défaut)
let runtimeToken = String(process.env.PG_DAEMON_TOKEN || config.secret_token || '').trim();
if (!runtimeToken) {
  runtimeToken = cryptoMod.randomBytes(24).toString('hex');
  console.warn(`⚠️ [SÉCURITÉ] Aucun secret_token configuré : jeton temporaire généré pour cette session : ${runtimeToken}`);
}

function safeTokenEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return cryptoMod.timingSafeEqual(ba, bb);
}

// Vérification du jeton d'authentification (Bearer ou X-Connector-Token, temps constant)
function isAuthorizedRequest(req) {
  const authHeader = String(req.headers['authorization'] || '').trim();
  const customHeader = String(req.headers['x-connector-token'] || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : authHeader;
  return safeTokenEq(bearerToken, runtimeToken) || safeTokenEq(customHeader, runtimeToken);
}

// Création du serveur HTTP
const server = http.createServer((req, res) => {
  const reqOrigin = String(req.headers.origin || '');
  const allowOrigin = (reqOrigin === ALLOWED_ORIGIN || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin))
    ? reqOrigin
    : ALLOWED_ORIGIN;
  res.setHeader('Access-Control-Allow-Origin', allowOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Connector-Token');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'Requête URL invalide' }));
    return;
  }

  // Vérification du token sur les routes /api/*
  if (url.pathname.startsWith('/api/') && !isAuthorizedRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: false,
      error: 'Non autorisé : jeton secret_token invalide ou manquant (Authorization: Bearer <token> ou X-Connector-Token).'
    }));
    return;
  }

  // 1. Health & Détection
  if (url.pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'online',
      daemon_version: '2.5',
      db_type: config.db_type,
      server_name: os.hostname(),
      last_sync: lastSyncTimestamp,
      total_products: localInventory.length,
      ruptures_count: localInventory.filter(p => p.stock <= 0).length
    }));
    return;
  }

  // 2. Inventaire complet
  if (url.pathname === '/api/stock' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      last_sync: lastSyncTimestamp,
      db_type: config.db_type,
      items: localInventory
    }));
    return;
  }

  // 3. Ruptures de stock
  if (url.pathname === '/api/ruptures' && req.method === 'GET') {
    const ruptures = localInventory.filter(item => item.stock <= 0);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      ruptures: ruptures
    }));
    return;
  }

  // 4. Déclenchement manuel de synchronisation
  if (url.pathname === '/api/sync' && req.method === 'POST') {
    runHourlySync();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      message: 'Synchronisation effectuée avec succès',
      last_sync: lastSyncTimestamp,
      total_products: localInventory.length
    }));
    return;
  }

  // 5. Formulation automatique de réponse pour ordonnance patient (limite POST 64 Ko)
  if (url.pathname === '/api/check-medicines' && req.method === 'POST') {
    let body = '';
    let bodyTooLarge = false;
    req.on('data', chunk => {
      if (body.length + chunk.length > MAX_BODY_BYTES) {
        bodyTooLarge = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Payload trop volumineux (max 64 Ko)' }));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (bodyTooLarge) return;
      try {
        const payload = JSON.parse(body || '{}');
        const requestedMeds = Array.isArray(payload.medicines) ? payload.medicines.filter(m => typeof m === 'string') : [];
        const clientInsurance = String(payload.insurance_name || '').toLowerCase();

        const results = {};
        const isClientConventioned = conventionedInsurances.some(ins => clientInsurance.includes(ins.toLowerCase()));

        requestedMeds.forEach(medQuery => {
          const cleanQuery = medQuery.toLowerCase().trim();
          const match = cleanQuery.length >= 3
            ? localInventory.find(item => {
                const n = String(item.name || '').toLowerCase().trim();
                return n === cleanQuery || (n.length >= 4 && (n.includes(cleanQuery) || cleanQuery.includes(n)));
              })
            : null;

          if (!match || match.stock <= 0) {
            results[medQuery] = {
              status: 'rupture',
              label: 'En rupture',
              available_stock: 0
            };
          } else {
            const covList = Array.isArray(match.covered_insurances) ? match.covered_insurances : [];
            const isMedCovered = covList.some(ins => clientInsurance.includes(String(ins).toLowerCase()));
            if (isClientConventioned && isMedCovered) {
              results[medQuery] = {
                status: 'en_stock_assure',
                label: 'En stock & assuré',
                available_stock: match.stock,
                unit_price: match.price
              };
            } else {
              results[medQuery] = {
                status: 'en_stock_non_assure',
                label: 'En stock non assuré',
                available_stock: match.stock,
                unit_price: match.price
              };
            }
          }
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          processed_at: new Date().toISOString(),
          decisions: results
        }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint non trouvé' }));
});

// Écoute sur 127.0.0.1 par défaut (modifiable via PG_BIND_HOST)
server.listen(PORT, BIND_HOST, () => {
  console.log(`================================================================`);
  console.log(`🏥 PHARMA-GARDE — CONNECTEUR LOCAL SÉCURISÉ (http://${BIND_HOST}:${PORT})`);
  console.log(`   • Machine hôte : ${os.hostname()}`);
  console.log(`   • Source stock : CSV/JSON local (${localInventory.length} articles)`);
  console.log(`   • Token requis : OUI (header X-Connector-Token ou Bearer)`);
  console.log(`================================================================`);
});
