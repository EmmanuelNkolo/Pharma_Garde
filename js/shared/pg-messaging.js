/**
 * Pharma-Garde v29.0 — Messagerie Unifiée Multi-Acteurs & Tickets Support In-App
 * ──────────────────────────────────────────────────────────────────────────────
 * • Relie les 9 paires d'acteurs sur un socle serveur unique (`pg_conversations`,
 *   `pg_conversation_participants`, `pg_messages` + Realtime) :
 *     - Patient ↔ Pharmacie (réservation anonymisée, substitution générique)
 *     - Pharmacie ↔ Médecin (ordonnance ORD-*, rupture, posologie, substitution DCI)
 *     - Médecin ↔ Labo / Hôpital (prescription d'examens, résultat critique)
 *     - Pharmacie ↔ Grossiste (fil par commande CMD-*, litige, contre-signature BL)
 *     - Pharmacie ↔ Pharmacie (bourse d'entraide & dépannage urgent)
 *     - Grossiste ↔ Délégué & Pharmacie ↔ Délégué
 * • Support in-app (`support_tickets` : création + suivi réponses Super-Admin)
 * • Zéro `onclick` inline (100 % délégation `data-pgm-*`)
 * • Zéro PHI exposée sur l'écran de verrouillage OS (`PGNotify`)
 *
 * Expose : window.PGMessaging
 */
(function (window) {
  'use strict';

  const ROLE_META = {
    patient:    { icon: '👤', label: 'Patient',      color: '#38bdf8' },
    pharmacy:   { icon: '✚',  label: 'Pharmacie',    color: '#34d399' },
    doctor:     { icon: '🩺', label: 'Médecin ONMC', color: '#2dd4bf' },
    facility:   { icon: '🔬', label: 'Labo / Hôpital', color: '#c4b5fd' },
    delegate:   { icon: '💼', label: 'Délégué',      color: '#fbbf24' },
    wholesaler: { icon: '🏭', label: 'Grossiste',    color: '#fb923c' },
    admin:      { icon: '👑', label: 'Support',      color: '#facc15' },
    system:     { icon: '📌', label: 'Système',      color: '#94a3b8' }
  };

  const CONTEXT_META = {
    reservation:   { icon: '💊', label: 'Réservation' },
    order_b2b:     { icon: '📦', label: 'Commande B2B' },
    prescription:  { icon: '📝', label: 'Ordonnance' },
    lab_result:    { icon: '🔬', label: 'Résultat Labo' },
    peer_exchange: { icon: '🤝', label: 'Entraide Officines' },
    direct_pro:    { icon: '💬', label: 'Échange Pro' },
    support:       { icon: '🎫', label: 'Support' }
  };

  const TICKET_CATS = [
    ['payment',      '💳 Paiement Mobile Money / Abonnement'],
    ['verification', '🪪 Vérification Agrément (ONPC / ONMC / MINSANTE / DPML)'],
    ['dispute',      '⚖️ Litige Commande / Prestation'],
    ['technical',    '🛠️ Problème Technique / Connecteur'],
    ['other',        '💬 Autre demande / Suggestion']
  ];

  let activeConv = null;
  let activeMessages = [];
  let inboxItems = [];
  let currentMode = 'inbox'; // inbox | thread
  let currentIdentity = { myRole: 'patient', sessionId: null };
  let threadChannel = null;
  let inboxChannel = null;
  let pollTimer = null;
  let stylesInjected = false;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function sb() {
    return (window.supabase && typeof window.supabase.rpc === 'function') ? window.supabase : null;
  }

  function getPatientSessionId() {
    try {
      let sid = localStorage.getItem('pharma_session_id') || sessionStorage.getItem('pharma_session_id') || '';
      if (!sid && window.MedecinStore && typeof MedecinStore.getPatientSessionId === 'function') {
        sid = MedecinStore.getPatientSessionId();
      }
      return sid || null;
    } catch (e) {
      return null;
    }
  }

  function notify(msg, type) {
    if (window.App && typeof window.App.showToast === 'function') { window.App.showToast(msg, type || 'info'); return; }
    if (window.PG && typeof window.PG.toast === 'function') { window.PG.toast(msg, type || 'info'); return; }
    const t = document.getElementById('toast');
    const m = document.getElementById('toast-message');
    if (t && m) {
      t.className = 'toast toast--' + (type || 'info');
      m.textContent = msg;
      t.classList.add('show');
      clearTimeout(t._pgmTimer);
      t._pgmTimer = setTimeout(() => t.classList.remove('show'), 3600);
    }
  }

  function fmtTime(iso) {
    const d = new Date(iso || Date.now());
    if (isNaN(d)) return '';
    return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function fmtDateShort(iso) {
    const d = new Date(iso || Date.now());
    if (isNaN(d)) return '';
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return fmtTime(iso);
    return d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
  }

  function ensureStyles() {
    if (stylesInjected || document.getElementById('pg-messaging-styles')) return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'pg-messaging-styles';
    style.textContent = `
      .pgm-overlay{position:fixed;inset:0;z-index:10020;background:rgba(2,6,23,0.72);backdrop-filter:blur(5px);display:none;justify-content:flex-end;align-items:stretch;}
      .pgm-overlay.open{display:flex;}
      .pgm-drawer{width:min(460px,100vw);height:100%;background:#0b1222;border-left:1px solid rgba(56,189,248,0.28);display:flex;flex-direction:column;color:#f1f5f9;box-shadow:-12px 0 36px rgba(0,0,0,0.55);}
      .pgm-head{padding:14px 16px;border-bottom:1px solid rgba(148,163,184,0.18);display:flex;align-items:center;gap:10px;background:rgba(15,23,42,0.92);}
      .pgm-head__info{flex:1;min-width:0;}
      .pgm-head__title{font-weight:800;font-size:15px;color:#f8fafc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .pgm-head__sub{font-size:11.5px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
      .pgm-body{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;}
      .pgm-conv-card{padding:12px;border-radius:12px;background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.2);cursor:pointer;text-align:left;width:100%;color:inherit;display:flex;flex-direction:column;gap:5px;transition:border-color .18s,background .18s;}
      .pgm-conv-card:hover{border-color:rgba(56,189,248,0.55);background:rgba(30,41,59,0.78);}
      .pgm-conv-card.has-unread{border-color:rgba(16,185,129,0.6);background:rgba(16,185,129,0.08);}
      .pgm-conv-top{display:flex;justify-content:space-between;align-items:center;gap:8px;}
      .pgm-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-size:10.5px;font-weight:800;background:rgba(56,189,248,0.14);color:#7dd3fc;}
      .pgm-unread{background:#10b981;color:#052e16;font-weight:900;font-size:10.5px;padding:1px 7px;border-radius:999px;}
      .pgm-msg{max-width:84%;padding:9px 12px;border-radius:14px;font-size:13px;line-height:1.45;word-break:break-word;}
      .pgm-msg--mine{align-self:flex-end;background:linear-gradient(135deg,#059669,#047857);color:#fff;border-bottom-right-radius:4px;}
      .pgm-msg--theirs{align-self:flex-start;background:rgba(30,41,59,0.92);border:1px solid rgba(148,163,184,0.22);color:#f1f5f9;border-bottom-left-radius:4px;}
      .pgm-msg--event{align-self:center;max-width:94%;background:rgba(251,191,36,0.12);border:1px solid rgba(251,191,36,0.38);color:#fde68a;font-size:12px;text-align:center;}
      .pgm-msg__meta{font-size:10px;opacity:0.75;margin-top:4px;text-align:right;}
      .pgm-quick{display:flex;gap:6px;flex-wrap:wrap;padding:8px 14px 0;background:rgba(15,23,42,0.85);}
      .pgm-quick button{font-size:11px;padding:4px 9px;border-radius:999px;border:1px solid rgba(56,189,248,0.35);background:rgba(56,189,248,0.1);color:#bae6fd;cursor:pointer;}
      .pgm-composer{padding:10px 14px 14px;border-top:1px solid rgba(148,163,184,0.18);background:rgba(15,23,42,0.95);display:flex;flex-direction:column;gap:6px;}
      .pgm-composer__row{display:flex;gap:8px;align-items:flex-end;}
      .pgm-composer textarea{flex:1;resize:none;min-height:40px;max-height:110px;padding:9px 12px;border-radius:12px;background:#0f172a;border:1px solid rgba(148,163,184,0.3);color:#f8fafc;font:inherit;font-size:13px;}
      .pgm-modal-overlay{position:fixed;inset:0;z-index:10030;background:rgba(2,6,23,0.75);backdrop-filter:blur(5px);display:none;align-items:center;justify-content:center;padding:16px;}
      .pgm-modal-overlay.open{display:flex;}
      .pgm-modal{width:min(520px,100%);max-height:88vh;overflow-y:auto;background:#0b1222;border:1px solid rgba(251,191,36,0.38);border-radius:18px;color:#f1f5f9;box-shadow:0 20px 50px rgba(0,0,0,0.6);}
    `;
    document.head.appendChild(style);
  }

  // ── API RPC Unifiée ───────────────────────────────────────────
  async function listConversations(sessionId) {
    const client = sb();
    if (!client) return [];
    const sid = sessionId || (currentIdentity.myRole === 'patient' ? getPatientSessionId() : null);
    const { data, error } = await client.rpc('pg_list_my_conversations', { p_session_id: sid });
    if (error || !Array.isArray(data)) return [];
    inboxItems = data;
    return data;
  }

  async function openConversationRpc(opts) {
    const client = sb();
    if (!client) throw new Error('Connexion serveur Supabase requise pour la messagerie sécurisée.');
    const o = opts || {};
    const sid = o.sessionId || (o.myRole === 'patient' ? getPatientSessionId() : null);
    const { data, error } = await client.rpc('pg_open_conversation', {
      p_context_type: o.contextType || 'direct_pro',
      p_context_ref: o.contextRef || null,
      p_title: o.title || o.peerName || 'Conversation',
      p_my_role: o.myRole,
      p_peer_role: o.peerRole,
      p_peer_actor_id: String(o.peerActorId || ''),
      p_peer_name: o.peerName || null,
      p_session_id: sid
    });
    if (error || !data || !data.ok) {
      throw new Error((data && data.error) || (error && error.message) || 'Impossible d\'ouvrir la conversation.');
    }
    return data;
  }

  async function fetchMessages(conversationId, sessionId) {
    const client = sb();
    if (!client || !conversationId) return [];
    const sid = sessionId || (currentIdentity.myRole === 'patient' ? getPatientSessionId() : null);
    const { data, error } = await client.rpc('pg_get_conversation_messages', {
      p_conversation_id: conversationId,
      p_session_id: sid,
      p_limit: 120
    });
    if (error || !data || !data.ok) return [];
    return Array.isArray(data.messages) ? data.messages : [];
  }

  async function sendMessageRpc(conversationId, body, opts) {
    const client = sb();
    if (!client) throw new Error('Connexion serveur Supabase requise.');
    const o = opts || {};
    const sid = o.sessionId || (currentIdentity.myRole === 'patient' ? getPatientSessionId() : null);
    const { data, error } = await client.rpc('pg_send_conversation_message', {
      p_conversation_id: conversationId,
      p_body: String(body || '').trim(),
      p_message_type: o.messageType || 'text',
      p_metadata: o.metadata || {},
      p_session_id: sid
    });
    if (error || !data || !data.ok) {
      throw new Error((data && data.error) || (error && error.message) || 'Envoi impossible.');
    }
    return data.message;
  }

  // ── UI Slide-over Messagerie Unifiée ──────────────────────────
  function ensureDrawer() {
    ensureStyles();
    let overlay = document.getElementById('pgm-drawer-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'pgm-drawer-overlay';
    overlay.className = 'pgm-overlay';
    overlay.innerHTML = `
      <aside class="pgm-drawer" role="dialog" aria-modal="true" aria-label="Messagerie Unifiée Pharma-Garde">
        <header class="pgm-head">
          <button type="button" class="btn btn--icon btn--sm" id="pgm-back-btn" data-pgm-action="back" style="display:none;" aria-label="Retour boîte de réception">←</button>
          <div class="pgm-head__info">
            <div class="pgm-head__title" id="pgm-head-title">💬 Messagerie Sécurisée</div>
            <div class="pgm-head__sub" id="pgm-head-sub">Échanges inter-espaces temps réel</div>
          </div>
          <button type="button" class="btn btn--secondary btn--sm" data-pgm-action="refresh" title="Actualiser" aria-label="Actualiser">🔄</button>
          <button type="button" class="btn btn--icon btn--sm" data-pgm-action="close" aria-label="Fermer">✕</button>
        </header>
        <div class="pgm-body" id="pgm-body"></div>
        <div class="pgm-quick" id="pgm-quick-replies" style="display:none;"></div>
        <footer class="pgm-composer" id="pgm-composer" style="display:none;">
          <div class="pgm-composer__row">
            <textarea id="pgm-input" rows="1" maxlength="3000" placeholder="Écrire un message sécurisé..." aria-label="Votre message"></textarea>
            <button type="button" class="btn btn--primary btn--sm" id="pgm-send-btn" data-pgm-action="send" style="min-height:40px; padding:0 14px;">Envoyer</button>
          </div>
          <div style="font-size:10.5px; color:#64748b;">🔒 Messagerie interne Pharma-Garde · Historique tracé &amp; protégé (RLS)</div>
        </footer>
      </aside>
    `;
    document.body.appendChild(overlay);

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { closeDrawer(); return; }
      const actEl = e.target.closest('[data-pgm-action]');
      if (!actEl) return;
      const act = actEl.getAttribute('data-pgm-action');
      if (act === 'close') closeDrawer();
      else if (act === 'back') showInboxView();
      else if (act === 'refresh') {
        if (currentMode === 'thread' && activeConv) loadAndRenderThread();
        else loadAndRenderInbox();
      } else if (act === 'open-conv') {
        const cid = actEl.getAttribute('data-conv-id');
        const found = inboxItems.find((c) => c.id === cid);
        if (found) enterExistingConversation(found);
      } else if (act === 'send') {
        doSendFromComposer();
      } else if (act === 'quick') {
        const inp = document.getElementById('pgm-input');
        if (inp) {
          inp.value = actEl.getAttribute('data-text') || '';
          inp.focus();
        }
      }
    });

    const inp = overlay.querySelector('#pgm-input');
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        doSendFromComposer();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay.classList.contains('open')) closeDrawer();
    });

    return overlay;
  }

  function closeDrawer() {
    const overlay = document.getElementById('pgm-drawer-overlay');
    if (overlay) overlay.classList.remove('open');
    stopThreadRealtime();
  }

  function stopThreadRealtime() {
    if (threadChannel && sb()) {
      try { sb().removeChannel(threadChannel); } catch (e) {}
    }
    threadChannel = null;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function startThreadRealtime(convId) {
    stopThreadRealtime();
    const client = sb();
    if (!client || !convId) return;
    try {
      threadChannel = client.channel('pgm_thread_' + convId)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pg_messages', filter: 'conversation_id=eq.' + convId }, (payload) => {
          const msg = payload && payload.new;
          if (!msg || !activeConv || activeConv.id !== convId) return;
          if (!activeMessages.some((m) => m.id === msg.id)) {
            activeMessages.push(msg);
            renderThreadMessages();
          }
        })
        .subscribe();
    } catch (e) {}
    // Filet de sécurité 7s pour patients anonymes (sans JWT Realtime)
    pollTimer = setInterval(async () => {
      const ov = document.getElementById('pgm-drawer-overlay');
      if (!ov || !ov.classList.contains('open') || !activeConv || currentMode !== 'thread') return;
      const latest = await fetchMessages(activeConv.id, currentIdentity.sessionId);
      if (latest.length !== activeMessages.length) {
        activeMessages = latest;
        renderThreadMessages();
      }
    }, 7000);
  }

  async function showInboxView() {
    currentMode = 'inbox';
    activeConv = null;
    stopThreadRealtime();
    const backBtn = document.getElementById('pgm-back-btn');
    const titleEl = document.getElementById('pgm-head-title');
    const subEl = document.getElementById('pgm-head-sub');
    const comp = document.getElementById('pgm-composer');
    const quick = document.getElementById('pgm-quick-replies');
    if (backBtn) backBtn.style.display = 'none';
    if (titleEl) titleEl.textContent = '💬 Messagerie Unifiée Pharma-Garde';
    if (subEl) subEl.textContent = 'Toutes vos conversations inter-espaces sécurisées';
    if (comp) comp.style.display = 'none';
    if (quick) quick.style.display = 'none';
    await loadAndRenderInbox();
  }

  async function loadAndRenderInbox() {
    const body = document.getElementById('pgm-body');
    if (!body) return;
    body.innerHTML = '<div style="text-align:center; padding:28px; color:#94a3b8; font-size:13px;">⏳ Chargement de vos conversations...</div>';
    const items = await listConversations(currentIdentity.sessionId);
    updateAllUnreadBadges(items);

    if (items.length === 0) {
      body.innerHTML = `
        <div style="text-align:center; padding:36px 16px; color:#94a3b8;">
          <div style="font-size:36px; margin-bottom:8px;">💬</div>
          <div style="font-weight:800; color:#e2e8f0; margin-bottom:6px;">Aucune conversation pour le moment</div>
          <div style="font-size:12.5px; line-height:1.5;">
            Ouvrez un fil depuis une réservation, une ordonnance, une commande B2B, un résultat labo ou un échange confraternel.
          </div>
        </div>
      `;
      return;
    }

    body.innerHTML = items.map((c) => {
      const ctxMeta = CONTEXT_META[c.context_type] || CONTEXT_META.direct_pro;
      const peerMeta = ROLE_META[c.peer_role] || ROLE_META.patient;
      const unread = Number(c.unread_count) || 0;
      return `
        <button type="button" class="pgm-conv-card ${unread > 0 ? 'has-unread' : ''}" data-pgm-action="open-conv" data-conv-id="${esc(c.id)}">
          <div class="pgm-conv-top">
            <span class="pgm-badge">${ctxMeta.icon} ${esc(ctxMeta.label)}${c.context_ref ? ' · ' + esc(c.context_ref) : ''}</span>
            <div style="display:flex; align-items:center; gap:6px;">
              ${unread > 0 ? `<span class="pgm-unread">${unread}</span>` : ''}
              <span style="font-size:11px; color:#94a3b8;">${esc(fmtDateShort(c.last_message_at))}</span>
            </div>
          </div>
          <div style="font-weight:800; font-size:14px; color:#f8fafc;">${peerMeta.icon} ${esc(c.peer_name || c.title)}</div>
          <div style="font-size:12px; color:#94a3b8; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
            ${esc(c.last_message_preview || c.title || 'Aucun message encore')}
          </div>
        </button>
      `;
    }).join('');
  }

  function renderThreadMessages() {
    const body = document.getElementById('pgm-body');
    if (!body || !activeConv) return;

    if (activeMessages.length === 0) {
      body.innerHTML = `
        <div style="text-align:center; padding:30px 14px; color:#94a3b8; font-size:12.5px;">
          🔒 Conversation sécurisée ouverte avec <strong style="color:#f8fafc;">${esc(activeConv.peer_name || activeConv.title)}</strong>.<br>
          Envoyez votre premier message ci-dessous.
        </div>
      `;
      return;
    }

    body.innerHTML = activeMessages.map((m) => {
      const isEvent = m.message_type === 'system_event' || m.message_type === 'bl_signature' || m.message_type === 'lab_alert';
      const mine = !isEvent && (m.sender_role === activeConv.my_role && (!activeConv.my_actor_id || m.sender_actor_id === activeConv.my_actor_id));
      const cls = isEvent ? 'pgm-msg pgm-msg--event' : (mine ? 'pgm-msg pgm-msg--mine' : 'pgm-msg pgm-msg--theirs');
      return `
        <div class="${cls}">
          ${!mine && !isEvent ? `<div style="font-size:10.5px; font-weight:800; color:#7dd3fc; margin-bottom:2px;">${esc(m.sender_name)}</div>` : ''}
          <div>${esc(m.body).replace(/\n/g, '<br>')}</div>
          <div class="pgm-msg__meta">${esc(fmtTime(m.created_at))}</div>
        </div>
      `;
    }).join('');
    body.scrollTop = body.scrollHeight;
  }

  async function loadAndRenderThread() {
    if (!activeConv) return;
    const body = document.getElementById('pgm-body');
    if (body) body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8;">⏳ Chargement du fil...</div>';
    activeMessages = await fetchMessages(activeConv.id, currentIdentity.sessionId);
    renderThreadMessages();
    startThreadRealtime(activeConv.id);
  }

  async function enterExistingConversation(convItem, quickReplies) {
    currentMode = 'thread';
    activeConv = convItem;
    const backBtn = document.getElementById('pgm-back-btn');
    const titleEl = document.getElementById('pgm-head-title');
    const subEl = document.getElementById('pgm-head-sub');
    const comp = document.getElementById('pgm-composer');
    const quick = document.getElementById('pgm-quick-replies');
    const ctxMeta = CONTEXT_META[convItem.context_type] || CONTEXT_META.direct_pro;

    if (backBtn) backBtn.style.display = 'inline-flex';
    if (titleEl) titleEl.textContent = convItem.peer_name || convItem.title || 'Conversation';
    if (subEl) subEl.textContent = `${ctxMeta.icon} ${ctxMeta.label}${convItem.context_ref ? ' · ' + convItem.context_ref : ''}`;
    if (comp) comp.style.display = 'flex';
    if (quick) {
      if (Array.isArray(quickReplies) && quickReplies.length > 0) {
        quick.style.display = 'flex';
        quick.innerHTML = quickReplies.map((q) => `<button type="button" data-pgm-action="quick" data-text="${esc(q)}">${esc(q)}</button>`).join('');
      } else {
        quick.style.display = 'none';
        quick.innerHTML = '';
      }
    }
    await loadAndRenderThread();
  }

  async function doSendFromComposer() {
    if (!activeConv) return;
    const inp = document.getElementById('pgm-input');
    const btn = document.getElementById('pgm-send-btn');
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) return;

    if (btn) { btn.disabled = true; btn.textContent = '⏳'; }
    try {
      const saved = await sendMessageRpc(activeConv.id, text, { sessionId: currentIdentity.sessionId });
      inp.value = '';
      if (saved && !activeMessages.some((m) => m.id === saved.id)) {
        activeMessages.push(saved);
        renderThreadMessages();
      }
    } catch (err) {
      notify('❌ ' + (err && err.message ? err.message : 'Message non envoyé'), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Envoyer'; }
    }
  }

  // ── Points d'entrée publics Messagerie ────────────────────────
  async function openInbox(opts) {
    const o = opts || {};
    currentIdentity = {
      myRole: o.myRole || currentIdentity.myRole || 'patient',
      sessionId: o.sessionId || (o.myRole === 'patient' ? getPatientSessionId() : null)
    };
    const overlay = ensureDrawer();
    overlay.classList.add('open');
    await showInboxView();
  }

  async function openThread(opts) {
    const o = opts || {};
    currentIdentity = {
      myRole: o.myRole || 'patient',
      sessionId: o.sessionId || (o.myRole === 'patient' ? getPatientSessionId() : null)
    };
    const overlay = ensureDrawer();
    overlay.classList.add('open');
    const body = document.getElementById('pgm-body');
    if (body) body.innerHTML = '<div style="text-align:center; padding:28px; color:#94a3b8;">⏳ Ouverture du fil sécurisé...</div>';
    try {
      const res = await openConversationRpc(o);
      const c = res.conversation || {};
      await enterExistingConversation({
        id: c.id,
        context_type: c.context_type,
        context_ref: c.context_ref,
        title: c.title,
        my_role: res.my_role,
        my_actor_id: res.my_actor_id,
        peer_role: res.peer_role,
        peer_actor_id: res.peer_actor_id,
        peer_name: res.peer_name
      }, o.quickReplies);
      return res;
    } catch (err) {
      notify('❌ ' + (err && err.message ? err.message : 'Impossible d\'ouvrir la messagerie'), 'error');
      closeDrawer();
      return null;
    }
  }

  function updateAllUnreadBadges(items) {
    const total = (items || []).reduce((acc, c) => acc + (Number(c.unread_count) || 0), 0);
    document.querySelectorAll('[data-pgm-unread-badge]').forEach((el) => {
      el.textContent = total > 0 ? String(total > 99 ? '99+' : total) : '';
      el.style.display = total > 0 ? 'inline-flex' : 'none';
    });
    return total;
  }

  async function startInboxWatch(opts) {
    const o = opts || {};
    currentIdentity = {
      myRole: o.myRole || 'patient',
      sessionId: o.sessionId || (o.myRole === 'patient' ? getPatientSessionId() : null)
    };
    const items = await listConversations(currentIdentity.sessionId);
    updateAllUnreadBadges(items);

    const client = sb();
    if (!client || inboxChannel) return;
    try {
      inboxChannel = client.channel('pgm_inbox_' + currentIdentity.myRole + '_' + Date.now())
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'pg_messages' }, async (payload) => {
          const msg = payload && payload.new;
          if (!msg) return;
          const refreshed = await listConversations(currentIdentity.sessionId);
          updateAllUnreadBadges(refreshed);
          const isMine = msg.sender_role === currentIdentity.myRole;
          const drawerOpenHere = activeConv && activeConv.id === msg.conversation_id;
          if (!isMine && !drawerOpenHere && window.PGNotify && typeof PGNotify.alert === 'function') {
            // Zéro PHI ou contenu sensible sur l'écran de verrouillage OS
            PGNotify.alert('💬 Nouveau message sécurisé', {
              body: 'Vous avez reçu un nouveau message dans votre messagerie Pharma-Garde.',
              tag: 'pgm_msg_' + msg.conversation_id
            });
          }
        })
        .subscribe();
    } catch (e) {}
  }

  function cleanup() {
    stopThreadRealtime();
    if (inboxChannel && sb()) {
      try { sb().removeChannel(inboxChannel); } catch (e) {}
    }
    inboxChannel = null;
    activeConv = null;
    activeMessages = [];
    inboxItems = [];
  }

  // ═══════════════════════════════════════════════════════════════
  // SUPPORT IN-APP & TICKETS (`support_tickets`)
  // ═══════════════════════════════════════════════════════════════
  let ticketCtx = { actorRole: 'patient', actorName: 'Utilisateur', contactInfo: '', sessionId: null };
  let ticketTab = 'new';

  function ensureTicketModal() {
    ensureStyles();
    let overlay = document.getElementById('pgm-ticket-overlay');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'pgm-ticket-overlay';
    overlay.className = 'pgm-modal-overlay';
    overlay.innerHTML = `
      <div class="pgm-modal" role="dialog" aria-modal="true" aria-labelledby="pgm-ticket-title">
        <div class="pgm-head" style="border-radius:18px 18px 0 0;">
          <div class="pgm-head__info">
            <div class="pgm-head__title" id="pgm-ticket-title">🎫 Support &amp; Assistance Pharma-Garde</div>
            <div class="pgm-head__sub">Suivi direct avec l'équipe Super-Admin (paiements, agréments, litiges)</div>
          </div>
          <button type="button" class="btn btn--icon btn--sm" data-pgt-action="close" aria-label="Fermer">✕</button>
        </div>
        <div style="display:flex; gap:8px; padding:12px 16px 0;">
          <button type="button" class="btn btn--primary btn--sm" id="pgt-tab-new" data-pgt-action="tab" data-tab="new" style="flex:1;">➕ Nouveau Ticket</button>
          <button type="button" class="btn btn--secondary btn--sm" id="pgt-tab-list" data-pgt-action="tab" data-tab="list" style="flex:1;">📋 Mes Tickets</button>
        </div>
        <div id="pgt-body" style="padding:16px;"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { overlay.classList.remove('open'); return; }
      const el = e.target.closest('[data-pgt-action]');
      if (!el) return;
      const act = el.getAttribute('data-pgt-action');
      if (act === 'close') overlay.classList.remove('open');
      else if (act === 'tab') {
        ticketTab = el.getAttribute('data-tab') || 'new';
        renderTicketBody();
      }
    });

    overlay.addEventListener('submit', async (e) => {
      if (e.target && e.target.id === 'pgt-new-form') {
        e.preventDefault();
        await submitSupportTicketForm();
      }
    });

    return overlay;
  }

  async function renderTicketBody() {
    const body = document.getElementById('pgt-body');
    const bNew = document.getElementById('pgt-tab-new');
    const bList = document.getElementById('pgt-tab-list');
    if (bNew) bNew.className = 'btn btn--sm ' + (ticketTab === 'new' ? 'btn--primary' : 'btn--secondary');
    if (bList) bList.className = 'btn btn--sm ' + (ticketTab === 'list' ? 'btn--primary' : 'btn--secondary');
    if (!body) return;

    if (ticketTab === 'new') {
      body.innerHTML = `
        <form id="pgt-new-form" style="display:flex; flex-direction:column; gap:10px;">
          <div class="form-group">
            <label class="form-label" for="pgt-cat">Catégorie *</label>
            <select id="pgt-cat" class="form-input form-select">
              ${TICKET_CATS.map(([k, lbl]) => `<option value="${k}">${esc(lbl)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="pgt-subject">Sujet *</label>
            <input type="text" id="pgt-subject" class="form-input" maxlength="160" required placeholder="Ex : Vérification agrément ONPC / Paiement non crédité">
          </div>
          <div class="form-group">
            <label class="form-label" for="pgt-contact">Téléphone ou Email de rappel</label>
            <input type="text" id="pgt-contact" class="form-input" maxlength="120" value="${esc(ticketCtx.contactInfo || '')}" placeholder="Ex : 6XX XXX XXX ou email@...">
          </div>
          <div class="form-group">
            <label class="form-label" for="pgt-desc">Description détaillée *</label>
            <textarea id="pgt-desc" class="form-input" rows="4" maxlength="2000" required placeholder="Précisez la référence (CMD-..., ORD-..., TX-...) et le détail du besoin..."></textarea>
          </div>
          <button type="submit" id="pgt-submit-btn" class="btn btn--primary btn--block">📤 Envoyer mon Ticket au Support</button>
        </form>
      `;
      return;
    }

    body.innerHTML = '<div style="text-align:center; padding:22px; color:#94a3b8;">⏳ Chargement de vos tickets...</div>';
    const client = sb();
    let tickets = [];
    if (client) {
      const { data } = await client.rpc('get_my_support_tickets', {
        p_session_id: ticketCtx.sessionId || getPatientSessionId()
      });
      if (Array.isArray(data)) tickets = data;
    }

    if (tickets.length === 0) {
      body.innerHTML = '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:13px;">Aucun ticket ouvert pour le moment.</div>';
      return;
    }

    const stLabel = (s) => ({
      open: '🟡 Ouvert',
      in_progress: '🔵 En cours',
      resolved: '✅ Résolu',
      closed: '✔️ Clôturé'
    }[s] || s);

    body.innerHTML = tickets.map((t) => `
      <div style="padding:12px; border-radius:12px; background:rgba(15,23,42,0.75); border:1px solid rgba(148,163,184,0.22); margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px;">
          <strong style="color:#fbbf24; font-family:monospace;">${esc(t.ticket_code)}</strong>
          <span style="font-size:11px; font-weight:800; color:#34d399;">${esc(stLabel(t.status))}</span>
        </div>
        <div style="font-weight:800; color:#fff; font-size:13.5px; margin-bottom:4px;">${esc(t.subject)}</div>
        <div style="font-size:12px; color:#cbd5e1; margin-bottom:6px;">${esc(t.description)}</div>
        ${t.admin_reply ? `
          <div style="padding:8px 10px; border-radius:8px; background:rgba(16,185,129,0.12); border-left:3px solid #10b981; font-size:12px; color:#d1fae5; margin-top:6px;">
            <strong>Réponse Support :</strong> ${esc(t.admin_reply)}
          </div>
        ` : ''}
        <div style="font-size:10.5px; color:#64748b; margin-top:6px;">${esc(new Date(t.created_at).toLocaleString('fr-FR'))}</div>
      </div>
    `).join('');
  }

  async function submitSupportTicketForm() {
    const client = sb();
    if (!client) { notify('❌ Connexion serveur requise.', 'error'); return; }
    const btn = document.getElementById('pgt-submit-btn');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Envoi...'; }
    try {
      const { data, error } = await client.rpc('submit_support_ticket', {
        p_payload: {
          session_id: ticketCtx.sessionId || getPatientSessionId(),
          actor_role: ticketCtx.actorRole || 'patient',
          actor_name: ticketCtx.actorName || 'Utilisateur',
          contact_info: (document.getElementById('pgt-contact')?.value || '').trim(),
          category: document.getElementById('pgt-cat')?.value || 'other',
          subject: (document.getElementById('pgt-subject')?.value || '').trim(),
          description: (document.getElementById('pgt-desc')?.value || '').trim()
        }
      });
      if (error || !data || !data.ok) {
        throw new Error((data && data.error) || (error && error.message) || 'Impossible de créer le ticket.');
      }
      notify(`✅ Ticket ${data.ticket.ticket_code} transmis au Support Pharma-Garde !`, 'success');
      ticketTab = 'list';
      await renderTicketBody();
    } catch (err) {
      notify('❌ ' + (err && err.message ? err.message : 'Erreur création ticket'), 'error');
      if (btn) { btn.disabled = false; btn.textContent = '📤 Envoyer mon Ticket au Support'; }
    }
  }

  function openSupportTicketModal(opts) {
    const o = opts || {};
    ticketCtx = {
      actorRole: o.actorRole || currentIdentity.myRole || 'patient',
      actorName: o.actorName || 'Utilisateur',
      contactInfo: o.contactInfo || '',
      sessionId: o.sessionId || getPatientSessionId()
    };
    ticketTab = o.initialTab || 'new';
    const ov = ensureTicketModal();
    ov.classList.add('open');
    renderTicketBody();
  }

  // Délégation globale pour tout bouton `data-pg-open-ticket` ou `data-pgm-open-inbox`
  document.addEventListener('click', (e) => {
    const inboxBtn = e.target.closest('[data-pgm-open-inbox]');
    if (inboxBtn) {
      openInbox({ myRole: inboxBtn.getAttribute('data-my-role') || currentIdentity.myRole || 'patient' });
      return;
    }
    const btn = e.target.closest('[data-pg-open-ticket]');
    if (!btn) return;
    openSupportTicketModal({
      actorRole: btn.getAttribute('data-actor-role') || currentIdentity.myRole || 'patient',
      actorName: btn.getAttribute('data-actor-name') || 'Utilisateur'
    });
  });

  window.PGMessaging = {
    openInbox,
    openThread,
    closeDrawer,
    listConversations,
    openConversationRpc,
    fetchMessages,
    sendMessageRpc,
    startInboxWatch,
    updateAllUnreadBadges,
    openSupportTicketModal,
    cleanup
  };
})(window);
