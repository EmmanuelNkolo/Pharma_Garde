/**
 * Pharma-Garde v31.0 — Salle de Téléconsultation Audio / Vidéo WebRTC Chiffrée
 * ──────────────────────────────────────────────────────────────────────────────
 * • Connexion pair-à-pair WebRTC chiffrée DTLS/SRTP entre Médecin et Patient
 * • Signalisation temps réel via Supabase Realtime Broadcast (`pg_rtc_<consultId>`)
 *   → Zéro dépendance SaaS externe, zéro iframe tiers, 100 % compatible CSP
 * • Mode Audio Seul (optimisé 3G Cameroun) ou Vidéo + Audio HD
 * • Contrôles micro, caméra, minuteur d'appel et nettoyage strict des flux au raccrochage
 * • Zéro `onclick` inline (100 % délégation `data-rtc-action`)
 *
 * Expose : window.PGTeleconsultRTC
 */
(function (window) {
  'use strict';

  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];

  let pc = null;
  let localStream = null;
  let channel = null;
  let callTimer = null;
  let callSeconds = 0;
  let activeRole = 'doctor';
  let activeRoom = null;
  let micEnabled = true;
  let camEnabled = true;
  let stylesAdded = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function buildRoomChannelName(consultId) {
    const clean = String(consultId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    return 'pg_rtc_' + (clean || 'room');
  }

  function isSupported() {
    return typeof window !== 'undefined' &&
      typeof window.RTCPeerConnection === 'function' &&
      !!(window.navigator && window.navigator.mediaDevices && typeof window.navigator.mediaDevices.getUserMedia === 'function');
  }

  function ensureStyles() {
    if (stylesAdded || document.getElementById('pg-rtc-styles')) return;
    stylesAdded = true;
    const s = document.createElement('style');
    s.id = 'pg-rtc-styles';
    s.textContent = `
      .pgrtc-overlay{position:fixed;inset:0;z-index:10050;background:rgba(2,6,23,0.92);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center;padding:14px;}
      .pgrtc-overlay.open{display:flex;}
      .pgrtc-card{width:min(760px,100%);background:#0b1222;border:1px solid rgba(56,189,248,0.45);border-radius:18px;overflow:hidden;color:#f8fafc;box-shadow:0 24px 60px rgba(0,0,0,0.65);display:flex;flex-direction:column;}
      .pgrtc-head{padding:12px 16px;background:rgba(15,23,42,0.95);border-bottom:1px solid rgba(148,163,184,0.2);display:flex;justify-content:space-between;align-items:center;gap:10px;}
      .pgrtc-stage{position:relative;background:#020617;min-height:340px;max-height:62vh;display:flex;align-items:center;justify-content:center;overflow:hidden;}
      .pgrtc-remote{width:100%;height:100%;max-height:62vh;object-fit:cover;background:#020617;}
      .pgrtc-local{position:absolute;right:14px;bottom:14px;width:140px;height:105px;border-radius:12px;border:2px solid #38bdf8;object-fit:cover;background:#0f172a;box-shadow:0 8px 20px rgba(0,0,0,0.5);}
      .pgrtc-status{position:absolute;top:12px;left:12px;padding:5px 11px;border-radius:999px;background:rgba(15,23,42,0.82);border:1px solid rgba(56,189,248,0.4);font-size:12px;font-weight:700;color:#bae6fd;}
      .pgrtc-controls{padding:14px;background:rgba(15,23,42,0.96);display:flex;justify-content:center;gap:10px;flex-wrap:wrap;}
    `;
    document.head.appendChild(s);
  }

  function setStatus(txt) {
    const el = document.getElementById('pgrtc-status-badge');
    if (el) el.textContent = txt;
  }

  function updateTimerDisplay() {
    const el = document.getElementById('pgrtc-timer');
    if (!el) return;
    const m = String(Math.floor(callSeconds / 60)).padStart(2, '0');
    const s = String(callSeconds % 60).padStart(2, '0');
    el.textContent = `${m}:${s}`;
  }

  function ensureModal() {
    ensureStyles();
    let overlay = document.getElementById('pgrtc-overlay');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.id = 'pgrtc-overlay';
    overlay.className = 'pgrtc-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.innerHTML = `
      <div class="pgrtc-card">
        <div class="pgrtc-head">
          <div>
            <div id="pgrtc-title" style="font-weight:900;font-size:15px;color:#38bdf8;">📹 Téléconsultation Audio / Vidéo Sécurisée</div>
            <div style="font-size:11.5px;color:#94a3b8;">Chiffrement pair-à-pair WebRTC DTLS/SRTP 🔒 · <span id="pgrtc-timer">00:00</span></div>
          </div>
          <button type="button" class="btn btn--sm" data-rtc-action="hangup" style="background:rgba(239,68,68,0.2);color:#fca5a5;border:1px solid rgba(239,68,68,0.45);font-weight:800;">✕ Fermer</button>
        </div>
        <div class="pgrtc-stage">
          <video id="pgrtc-remote-video" class="pgrtc-remote" autoplay playsinline></video>
          <video id="pgrtc-local-video" class="pgrtc-local" autoplay playsinline muted></video>
          <div id="pgrtc-status-badge" class="pgrtc-status">⏳ Initialisation de la salle...</div>
        </div>
        <div class="pgrtc-controls">
          <button type="button" id="pgrtc-btn-mic" class="btn btn--secondary btn--sm" data-rtc-action="toggle-mic">🎙️ Micro Actif</button>
          <button type="button" id="pgrtc-btn-cam" class="btn btn--secondary btn--sm" data-rtc-action="toggle-cam">📹 Caméra Active</button>
          <button type="button" class="btn btn--primary btn--sm" data-rtc-action="redial" style="background:linear-gradient(135deg,#0ea5e9,#10b981);">🔄 Relancer la connexion</button>
          <button type="button" class="btn btn--sm" data-rtc-action="hangup" style="background:#dc2626;color:#fff;border:none;font-weight:800;padding:8px 18px;">📞 Raccrocher</button>
        </div>
      </div>
    `;
    overlay.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-rtc-action]');
      if (!btn) return;
      const act = btn.getAttribute('data-rtc-action');
      if (act === 'hangup') hangup();
      else if (act === 'toggle-mic') toggleMic();
      else if (act === 'toggle-cam') toggleCam();
      else if (act === 'redial') sendOffer();
    });
    document.body.appendChild(overlay);
    return overlay;
  }

  function toggleMic() {
    if (!localStream) return;
    micEnabled = !micEnabled;
    localStream.getAudioTracks().forEach((t) => { t.enabled = micEnabled; });
    const b = document.getElementById('pgrtc-btn-mic');
    if (b) b.textContent = micEnabled ? '🎙️ Micro Actif' : '🔇 Micro Coupé';
  }

  function toggleCam() {
    if (!localStream) return;
    camEnabled = !camEnabled;
    localStream.getVideoTracks().forEach((t) => { t.enabled = camEnabled; });
    const b = document.getElementById('pgrtc-btn-cam');
    if (b) b.textContent = camEnabled ? '📹 Caméra Active' : '🚫 Caméra Coupée';
  }

  async function sendSignal(event, payload) {
    if (!channel) return;
    try {
      await channel.send({ type: 'broadcast', event, payload: Object.assign({ from: activeRole }, payload || {}) });
    } catch (e) {}
  }

  async function sendOffer() {
    if (!pc) return;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await sendSignal('rtc_offer', { sdp: offer });
      setStatus('📡 Appel envoyé — en attente de la réponse du correspondant...');
    } catch (e) {
      setStatus('⚠️ Impossible d\'initier l\'offre WebRTC.');
    }
  }

  async function openRoom(opts) {
    const o = opts || {};
    if (!o.consultId) return;
    if (!isSupported()) {
      const t = document.getElementById('toast'), m = document.getElementById('toast-message');
      if (t && m) { m.textContent = '⚠️ Votre navigateur ne supporte pas les appels WebRTC (HTTPS requis).'; t.className = 'toast toast--error show'; }
      return;
    }
    if (!window.supabase || typeof window.supabase.channel !== 'function') {
      return;
    }

    hangup(true);
    activeRole = o.role === 'patient' ? 'patient' : 'doctor';
    activeRoom = buildRoomChannelName(o.consultId);
    const wantVideo = o.video !== false;

    const overlay = ensureModal();
    overlay.classList.add('open');
    const titleEl = document.getElementById('pgrtc-title');
    if (titleEl) {
      titleEl.textContent = `${wantVideo ? '📹 Téléconsultation Vidéo' : '🎙️ Téléconsultation Audio'} — ${o.peerName || 'Correspondant'}`;
    }
    setStatus('🎥 Accès micro / caméra en cours...');

    try {
      localStream = await window.navigator.mediaDevices.getUserMedia({ audio: true, video: wantVideo });
    } catch (err) {
      // Repli automatique audio seul si la caméra est absente ou refusée
      if (wantVideo) {
        try {
          localStream = await window.navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        } catch (err2) {
          setStatus('❌ Accès micro/caméra refusé. Autorisez le micro dans votre navigateur.');
          return;
        }
      } else {
        setStatus('❌ Accès micro refusé. Autorisez le micro dans votre navigateur.');
        return;
      }
    }

    micEnabled = true;
    camEnabled = localStream.getVideoTracks().length > 0;
    const localVid = document.getElementById('pgrtc-local-video');
    if (localVid) {
      localVid.srcObject = localStream;
      localVid.style.display = camEnabled ? 'block' : 'none';
    }
    const camBtn = document.getElementById('pgrtc-btn-cam');
    if (camBtn) camBtn.textContent = camEnabled ? '📹 Caméra Active' : '🚫 Mode Audio Seul';

    pc = new window.RTCPeerConnection({ iceServers: ICE_SERVERS });
    localStream.getTracks().forEach((tr) => pc.addTrack(tr, localStream));

    pc.ontrack = (evt) => {
      const remoteVid = document.getElementById('pgrtc-remote-video');
      if (remoteVid && evt.streams && evt.streams[0]) {
        remoteVid.srcObject = evt.streams[0];
      }
    };

    pc.onicecandidate = (evt) => {
      if (evt.candidate) sendSignal('rtc_ice', { candidate: evt.candidate });
    };

    pc.onconnectionstatechange = () => {
      if (!pc) return;
      if (pc.connectionState === 'connected') {
        setStatus('🟢 Connecté · Audio/Vidéo chiffrés DTLS/SRTP 🔒');
        if (!callTimer) {
          callSeconds = 0;
          updateTimerDisplay();
          callTimer = setInterval(() => { callSeconds++; updateTimerDisplay(); }, 1000);
        }
      } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        setStatus('⚠️ Connexion instable — cliquez sur « Relancer la connexion ».');
      }
    };

    channel = window.supabase
      .channel(activeRoom, { config: { broadcast: { self: false } } })
      .on('broadcast', { event: 'rtc_ready' }, async () => {
        if (activeRole === 'doctor') await sendOffer();
      })
      .on('broadcast', { event: 'rtc_offer' }, async ({ payload }) => {
        if (!pc || !payload || !payload.sdp) return;
        try {
          await pc.setRemoteDescription(new window.RTCSessionDescription(payload.sdp));
          const ans = await pc.createAnswer();
          await pc.setLocalDescription(ans);
          await sendSignal('rtc_answer', { sdp: ans });
          setStatus('🟢 Appel accepté — connexion en cours...');
        } catch (e) {}
      })
      .on('broadcast', { event: 'rtc_answer' }, async ({ payload }) => {
        if (!pc || !payload || !payload.sdp) return;
        try {
          await pc.setRemoteDescription(new window.RTCSessionDescription(payload.sdp));
        } catch (e) {}
      })
      .on('broadcast', { event: 'rtc_ice' }, async ({ payload }) => {
        if (!pc || !payload || !payload.candidate) return;
        try {
          await pc.addIceCandidate(new window.RTCIceCandidate(payload.candidate));
        } catch (e) {}
      })
      .on('broadcast', { event: 'rtc_hangup' }, () => {
        setStatus('📞 Votre correspondant a mis fin à l\'appel.');
        setTimeout(() => hangup(true), 1200);
      })
      .subscribe((st) => {
        if (st === 'SUBSCRIBED') {
          setStatus('⏳ Salle prête — en attente que votre correspondant rejoigne l\'appel...');
          sendSignal('rtc_ready', {});
          if (activeRole === 'doctor') setTimeout(() => sendOffer(), 600);
        }
      });
  }

  function hangup(silent) {
    if (!silent && channel) {
      sendSignal('rtc_hangup', {});
    }
    if (callTimer) { clearInterval(callTimer); callTimer = null; }
    callSeconds = 0;
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    if (localStream) {
      try { localStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      localStream = null;
    }
    if (channel && window.supabase) {
      try { window.supabase.removeChannel(channel); } catch (e) {}
      channel = null;
    }
    const overlay = document.getElementById('pgrtc-overlay');
    if (overlay) overlay.classList.remove('open');
    const lv = document.getElementById('pgrtc-local-video');
    const rv = document.getElementById('pgrtc-remote-video');
    if (lv) lv.srcObject = null;
    if (rv) rv.srcObject = null;
  }

  window.PGTeleconsultRTC = {
    openRoom,
    hangup,
    isSupported,
    buildRoomChannelName
  };
})(window);
