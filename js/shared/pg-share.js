/**
 * Pharma-Garde v28.0 — Module Partage, QR Code Local (ISO 18004) & Installation PWA
 * • Zéro gestionnaire inline `onclick=` (100 % délégation `data-share-action`)
 * • Zéro appel tiers `api.qrserver.com` : génération SVG QR Code ISO/IEC 18004 100 % locale & hors-ligne
 * • Tous les `window.open` sécurisés avec `noopener,noreferrer`
 */
(function (window) {
  'use strict';

  let deferredInstallPrompt = null;
  const APP_NAME = 'Pharma-Garde';
  const APP_TAGLINE = 'Trouvez vos médicaments dans les pharmacies de garde et de proximité au Cameroun !';

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function notifyShare(msg, type) {
    if (window.App && typeof window.App.showToast === 'function') {
      window.App.showToast(msg, type || 'success');
      return;
    }
    if (window.PG && typeof window.PG.toast === 'function') {
      window.PG.toast(msg, type || 'success');
      return;
    }
    const t = document.getElementById('toast');
    const m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'success');
      m.textContent = msg;
      t.classList.add('show');
      setTimeout(() => t.classList.remove('show'), 3200);
    }
  }

  // ── Encodeur QR Code ISO/IEC 18004 pur JS (Versions 2 à 6, ECC-L, Byte Mode) ──
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGalois() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();

  function gfMul(a, b) {
    return (a === 0 || b === 0) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsComputeEcc(data, ecCount) {
    let gen = [1];
    for (let i = 0; i < ecCount; i++) {
      const next = new Array(gen.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < gen.length; j++) {
        next[j] ^= gen[j];
        next[j + 1] ^= gfMul(gen[j], root);
      }
      gen = next;
    }
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecCount - 1; j++) rem[j] = rem[j + 1];
      rem[ecCount - 1] = 0;
      if (factor !== 0) {
        for (let j = 0; j < ecCount; j++) rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  }

  // Versions 2..5 (1 bloc ECC-L) + Version 6 (2 blocs ECC-L) — couvre jusqu'à 134 octets d'URL
  const QR_SPECS = [
    { ver: 2, size: 25, dataCw: 34, ecPerBlock: 10, blocks: 1, align: [6, 18] },
    { ver: 3, size: 29, dataCw: 55, ecPerBlock: 15, blocks: 1, align: [6, 22] },
    { ver: 4, size: 33, dataCw: 80, ecPerBlock: 20, blocks: 1, align: [6, 26] },
    { ver: 5, size: 37, dataCw: 108, ecPerBlock: 26, blocks: 1, align: [6, 30] },
    { ver: 6, size: 41, dataCw: 136, ecPerBlock: 18, blocks: 2, align: [6, 34] }
  ];

  function encodeQrMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text || 'https://pharma-garde.vercel.app/'))).slice(0, 134);
    const spec = QR_SPECS.find((s) => bytes.length + 2 <= s.dataCw) || QR_SPECS[QR_SPECS.length - 1];
    const maxPayload = spec.dataCw - 2;
    const payload = bytes.slice(0, maxPayload);

    // 1. Flux binaire Mode Byte (0100) + longueur 8 bits + octets + terminateur + padding
    const bits = [];
    const pushBits = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    pushBits(0b0100, 4);
    pushBits(payload.length, 8);
    payload.forEach((b) => pushBits(b, 8));
    const totalDataBits = spec.dataCw * 8;
    for (let i = 0; i < 4 && bits.length < totalDataBits; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCw = new Uint8Array(spec.dataCw);
    for (let i = 0; i < bits.length / 8; i++) {
      let byte = 0;
      for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
      dataCw[i] = byte;
    }
    const padBytes = [0xec, 0x11];
    for (let i = bits.length / 8, p = 0; i < spec.dataCw; i++, p++) dataCw[i] = padBytes[p & 1];

    // 2. Découpage en blocs & calcul Reed-Solomon ECC-L
    const cwPerBlock = spec.dataCw / spec.blocks;
    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = dataCw.slice(b * cwPerBlock, (b + 1) * cwPerBlock);
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
    }
    const allCw = [];
    for (let i = 0; i < cwPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) allCw.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) allCw.push(ecBlocks[b][i]);
    }

    // 3. Initialisation de la matrice (0 = blanc, 1 = noir) + masque fonctionnel
    const N = spec.size;
    const mat = Array.from({ length: N }, () => new Uint8Array(N));
    const isFunc = Array.from({ length: N }, () => new Uint8Array(N));

    function setFunc(r, c, val) {
      if (r < 0 || c < 0 || r >= N || c >= N) return;
      mat[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    }

    function drawFinder(r0, c0) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= N || c >= N) continue;
          const dark = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(r, c, dark ? 1 : 0);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, N - 7);
    drawFinder(N - 7, 0);

    // Timing patterns
    for (let i = 8; i < N - 8; i++) {
      setFunc(6, i, (i & 1) === 0 ? 1 : 0);
      setFunc(i, 6, (i & 1) === 0 ? 1 : 0);
    }

    // Alignment pattern (V2..V6 : un seul motif en bas à droite)
    const ac = spec.align[1];
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
        setFunc(ac + dr, ac + dc, dark ? 1 : 0);
      }
    }

    // Dark module + zones réservées Format Info
    setFunc(4 * spec.ver + 9, 8, 1);
    for (let i = 0; i <= 8; i++) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }
    for (let i = N - 8; i < N; i++) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }

    // 4. Placement des bits en zigzag + Masque 0 ((r + c) % 2 === 0)
    let bitIdx = 0;
    let upward = true;
    const totalBits = allCw.length * 8;
    for (let right = N - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let step = 0; step < N; step++) {
        const r = upward ? (N - 1 - step) : step;
        for (let k = 0; k < 2; k++) {
          const c = right - k;
          if (isFunc[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (allCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          if (((r + c) & 1) === 0) bit ^= 1; // Masque 0
          mat[r][c] = bit;
        }
      }
      upward = !upward;
    }

    // 5. Format Info ECC-L (01) + Masque 0 (000) => BCH(15,5) ^ 0x5412 = 0x77c4
    const fmt = 0x77c4;
    for (let i = 0; i <= 5; i++) mat[8][i] = (fmt >> (14 - i)) & 1;
    mat[8][7] = (fmt >> 8) & 1;
    mat[8][8] = (fmt >> 7) & 1;
    mat[7][8] = (fmt >> 6) & 1;
    for (let i = 9; i < 15; i++) mat[14 - i][8] = (fmt >> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) mat[8][N - 1 - i] = (fmt >> i) & 1;
    for (let i = 8; i < 15; i++) mat[N - 15 + i][8] = (fmt >> i) & 1;

    return mat;
  }

  function buildLocalQrSvg(url) {
    const mat = encodeQrMatrix(url);
    const n = mat.length;
    const quiet = 3;
    const dim = n + quiet * 2;
    let paths = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (mat[r][c]) paths += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" id="pg-qr-svg" viewBox="0 0 ${dim} ${dim}" width="220" height="220" role="img" aria-label="QR Code Pharma-Garde" style="display:block;border-radius:10px;background:#ffffff;"><rect width="${dim}" height="${dim}" fill="#ffffff"/><path d="${paths}" fill="#059669"/></svg>`;
  }

  // Écoute de l'événement d'installation PWA par le navigateur
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    const btn = document.getElementById('btn-welcome-install');
    if (btn) btn.style.display = 'inline-flex';
    const modalInstallBtn = document.getElementById('pg-pwa-direct-install-btn');
    if (modalInstallBtn) modalInstallBtn.style.display = 'inline-flex';
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    notifyShare('🎉 Pharma-Garde a été installée avec succès sur votre appareil !', 'success');
  });

  function getAppUrl() {
    const loc = window.location;
    return loc.origin + loc.pathname;
  }

  function getShareMessage() {
    const url = getAppUrl();
    return `🏥 *${APP_NAME}*\n${APP_TAGLINE}\n\n👉 Accédez directement à l'application ici :\n${url}`;
  }

  function openModal(initialTab = 'share') {
    let overlay = document.getElementById('pg-share-overlay');
    if (!overlay) {
      overlay = buildModalDOM();
      document.body.appendChild(overlay);
    }
    overlay.style.display = 'flex';
    switchTab(initialTab);
    renderQrCode();
  }

  function closeModal() {
    const overlay = document.getElementById('pg-share-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  function switchTab(tab) {
    const tabs = ['share', 'qr', 'install'];
    tabs.forEach((t) => {
      const btn = document.getElementById(`pg-tab-btn-${t}`);
      const pane = document.getElementById(`pg-pane-${t}`);
      if (btn && pane) {
        if (t === tab) {
          btn.classList.add('active');
          pane.style.display = 'block';
        } else {
          btn.classList.remove('active');
          pane.style.display = 'none';
        }
      }
    });

    if (tab === 'qr') {
      renderQrCode();
    }
  }

  function renderQrCode() {
    const container = document.getElementById('pg-qr-container');
    if (!container) return;
    const url = getAppUrl();
    container.innerHTML = buildLocalQrSvg(url);
  }

  function downloadQr() {
    const svg = document.getElementById('pg-qr-svg');
    if (!svg) {
      renderQrCode();
    }
    const svgEl = document.getElementById('pg-qr-svg');
    if (!svgEl) return;

    try {
      const xml = new XMLSerializer().serializeToString(svgEl);
      const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 512;
      const ctx = canvas.getContext('2d');
      const img = new Image();
      img.onload = function () {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, 512, 512);
        ctx.drawImage(img, 0, 0, 512, 512);
        URL.revokeObjectURL(svgUrl);
        const link = document.createElement('a');
        link.download = 'QR_Pharma-Garde.png';
        link.href = canvas.toDataURL('image/png');
        link.click();
        notifyShare('📥 Téléchargement du QR Code démarré !', 'success');
      };
      img.onerror = function () {
        const link = document.createElement('a');
        link.download = 'QR_Pharma-Garde.svg';
        link.href = svgUrl;
        link.click();
        setTimeout(() => URL.revokeObjectURL(svgUrl), 2000);
      };
      img.src = svgUrl;
    } catch (e) {
      notifyShare('❌ Impossible de télécharger le QR Code sur cet appareil.', 'error');
    }
  }

  async function copyLink() {
    const url = getAppUrl();
    try {
      await navigator.clipboard.writeText(url);
      const btn = document.getElementById('pg-copy-link-btn');
      if (btn) {
        const oldText = btn.textContent;
        btn.textContent = '✅ Copié !';
        setTimeout(() => { btn.textContent = oldText; }, 2500);
      }
      notifyShare('✅ Lien copié dans votre presse-papier !', 'success');
    } catch (err) {
      const input = document.getElementById('pg-share-link-input');
      if (input) {
        input.select();
        document.execCommand('copy');
        notifyShare('✅ Lien copié !', 'success');
      }
    }
  }

  function shareWhatsApp() {
    const msg = getShareMessage();
    const url = `https://api.whatsapp.com/send?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  function shareTelegram() {
    const url = getAppUrl();
    const msg = `${APP_NAME} — ${APP_TAGLINE}`;
    window.open(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(msg)}`, '_blank', 'noopener,noreferrer');
  }

  function shareFacebook() {
    const url = getAppUrl();
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}`, '_blank', 'noopener,noreferrer');
  }

  function shareTwitter() {
    const url = getAppUrl();
    const text = `${APP_NAME} — ${APP_TAGLINE}`;
    window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`, '_blank', 'noopener,noreferrer');
  }

  function shareEmail() {
    const subject = `${APP_NAME} — ${APP_TAGLINE}`;
    const body = getShareMessage();
    window.location.href = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }

  function shareSms() {
    const body = getShareMessage();
    window.location.href = `sms:?body=${encodeURIComponent(body)}`;
  }

  async function shareNative() {
    if (navigator.share) {
      try {
        await navigator.share({
          title: APP_NAME,
          text: APP_TAGLINE,
          url: getAppUrl(),
        });
      } catch (e) {
        /* annulé par l'utilisateur */
      }
    } else {
      shareWhatsApp();
    }
  }

  async function promptInstall() {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        deferredInstallPrompt = null;
        notifyShare('✅ Installation acceptée !', 'success');
        closeModal();
      }
    } else {
      openModal('install');
    }
  }

  function buildModalDOM() {
    const overlay = document.createElement('div');
    overlay.id = 'pg-share-overlay';
    overlay.className = 'pg-share-overlay';
    overlay.style.display = 'none';

    const url = getAppUrl();

    overlay.innerHTML = `
      <div class="pg-share-modal" role="dialog" aria-modal="true" aria-labelledby="pg-share-title">
        <div class="pg-share-header">
          <div class="pg-share-header__title" id="pg-share-title">
            <span style="font-size:22px;">✨</span>
            <span>Partager Pharma-Garde</span>
          </div>
          <button type="button" class="pg-share-close" data-share-action="close" title="Fermer" aria-label="Fermer">✕</button>
        </div>

        <!-- Onglets -->
        <div class="pg-share-tabs">
          <button type="button" class="pg-share-tab active" id="pg-tab-btn-share" data-share-action="tab" data-tab="share">
            <span>🔗</span> <span>Partager</span>
          </button>
          <button type="button" class="pg-share-tab" id="pg-tab-btn-qr" data-share-action="tab" data-tab="qr">
            <span>📱</span> <span>QR Code</span>
          </button>
          <button type="button" class="pg-share-tab" id="pg-tab-btn-install" data-share-action="tab" data-tab="install">
            <span>📲</span> <span>Installer</span>
          </button>
        </div>

        <div class="pg-share-body">
          <!-- ── ONGLET 1 : PARTAGE ── -->
          <div id="pg-pane-share">
            <p style="font-size:13.5px;color:var(--text-secondary);margin-bottom:16px;text-align:center;">
              Envoyez Pharma-Garde à un ami ou collègue pour qu'il trouve ses médicaments et pharmacies de garde :
            </p>

            <div class="pg-share-grid">
              <button type="button" class="pg-share-network-btn pg-share-network-btn--wa" data-share-action="whatsapp">
                <span style="font-size:20px;">💬</span>
                <span>WhatsApp</span>
              </button>
              <button type="button" class="pg-share-network-btn pg-share-network-btn--tg" data-share-action="telegram">
                <span style="font-size:20px;">✈️</span>
                <span>Telegram</span>
              </button>
              <button type="button" class="pg-share-network-btn pg-share-network-btn--fb" data-share-action="facebook">
                <span style="font-size:20px;">👥</span>
                <span>Facebook</span>
              </button>
              <button type="button" class="pg-share-network-btn pg-share-network-btn--tw" data-share-action="twitter">
                <span style="font-size:20px;">🐦</span>
                <span>X (Twitter)</span>
              </button>
              <button type="button" class="pg-share-network-btn" data-share-action="sms">
                <span style="font-size:20px;">✉️</span>
                <span>SMS</span>
              </button>
              <button type="button" class="pg-share-network-btn" data-share-action="email">
                <span style="font-size:20px;">📧</span>
                <span>Email</span>
              </button>
            </div>

            ${navigator.share ? `
              <button type="button" class="btn btn--primary btn--block" data-share-action="native" style="margin-bottom:14px;gap:8px;">
                <span>📱</span> <span>Partager via une autre application</span>
              </button>
            ` : ''}

            <!-- Copier le lien -->
            <label style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.5px;display:block;margin-bottom:4px;">
              Lien direct de l'application
            </label>
            <div class="pg-share-copylink">
              <input type="text" id="pg-share-link-input" class="pg-share-copylink__input" value="${esc(url)}" readonly>
              <button type="button" id="pg-copy-link-btn" class="pg-share-copylink__btn" data-share-action="copy">Copier</button>
            </div>
          </div>

          <!-- ── ONGLET 2 : QR CODE (100 % Local ISO 18004) ── -->
          <div id="pg-pane-qr" style="display:none;">
            <div class="pg-qr-wrapper">
              <div class="pg-qr-box" id="pg-qr-container"></div>
              <p class="pg-qr-desc">
                Pointez la caméra de votre smartphone sur ce QR Code généré localement (hors-ligne) pour ouvrir l'application instantanément.
              </p>
              <div style="display:flex;gap:10px;width:100%;max-width:320px;">
                <button type="button" class="btn btn--primary btn--block" data-share-action="download-qr" style="font-size:13px;padding:10px 14px;">
                  <span>📥</span> <span>Télécharger le QR Code</span>
                </button>
              </div>
            </div>
          </div>

          <!-- ── ONGLET 3 : INSTALLATION PWA ── -->
          <div id="pg-pane-install" style="display:none;">
            <div class="pg-install-card">
              <img src="icon-192.png" alt="Pharma-Garde" style="width:56px;height:56px;border-radius:14px;box-shadow:0 4px 16px rgba(16,185,129,0.35);border:1px solid rgba(251,191,36,0.3);flex-shrink:0;">
              <div>
                <div style="font-weight:900;font-size:16px;color:#fbbf24;letter-spacing:0.3px;">Pharma-Garde</div>
                <div style="font-size:12px;color:var(--emerald-400);font-weight:700;">Croix émeraude &amp; lettres d'or</div>
                <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px;">Icône officielle pour votre écran d'accueil</div>
              </div>
            </div>

            <button type="button" id="pg-pwa-direct-install-btn" class="btn btn--primary btn--block" data-share-action="install" style="margin-bottom:16px;display:none;font-size:14px;padding:12px;">
              <span>📲</span> <span>Ajouter à l'écran d'accueil maintenant</span>
            </button>

            <div style="font-size:12px;font-weight:800;color:var(--amber-400);text-transform:uppercase;letter-spacing:0.8px;margin-bottom:10px;">
              Comment l'ajouter sur votre écran :
            </div>

            <div class="pg-install-step">
              <span class="pg-install-badge">🍎</span>
              <div>
                <strong style="color:#fff;">Sur iPhone &amp; iPad (Safari) :</strong><br>
                Appuyez sur le bouton Partager <strong>⎋</strong> en bas de Safari, puis faites défiler et choisissez <strong>« Sur l'écran d'accueil ⊞ »</strong>.
              </div>
            </div>

            <div class="pg-install-step">
              <span class="pg-install-badge">🤖</span>
              <div>
                <strong style="color:#fff;">Sur Android (Google Chrome) :</strong><br>
                Touchez les 3 points <strong>⋮</strong> en haut à droite puis sélectionnez <strong>« Installer l'application »</strong> ou <strong>« Ajouter à l'écran d'accueil »</strong>.
              </div>
            </div>

            <div class="pg-install-step">
              <span class="pg-install-badge">💻</span>
              <div>
                <strong style="color:#fff;">Sur Ordinateur (PC / Mac) :</strong><br>
                Cliquez sur l'icône d'installation <strong>⊞</strong> ou <strong>💻</strong> située tout à droite dans la barre d'adresse de votre navigateur (Chrome / Edge).
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { closeModal(); return; }
      const btn = e.target.closest('[data-share-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-share-action');
      if (action === 'close') closeModal();
      else if (action === 'tab') switchTab(btn.getAttribute('data-tab') || 'share');
      else if (action === 'whatsapp') shareWhatsApp();
      else if (action === 'telegram') shareTelegram();
      else if (action === 'facebook') shareFacebook();
      else if (action === 'twitter') shareTwitter();
      else if (action === 'sms') shareSms();
      else if (action === 'email') shareEmail();
      else if (action === 'native') shareNative();
      else if (action === 'copy') copyLink();
      else if (action === 'download-qr') downloadQr();
      else if (action === 'install') promptInstall();
    });

    return overlay;
  }

  // Exportation globale
  window.PharmaShare = {
    openModal,
    closeModal,
    switchTab,
    copyLink,
    shareWhatsApp,
    shareTelegram,
    shareFacebook,
    shareTwitter,
    shareEmail,
    shareSms,
    shareNative,
    promptInstall,
    downloadQr,
    encodeQrMatrix,
    buildLocalQrSvg
  };

  // Initialisation automatique
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true) {
        const btn = document.getElementById('btn-welcome-install');
        if (btn) btn.style.display = 'none';
      }
    });
  }

})(window);
