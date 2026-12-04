/**
 * Pharma-Garde v22.0 — Interface Carnet Médical Numérique (Espace Patient)
 * ────────────────────────────────────────────────────────────────────────
 * • Suppression du compte démo en production et de tout affichage de `pin_plain_hint`
 * • Zéro `onclick` inline (corrige l'injection XSS sur `rx_id` / `share_code`)
 * • Drapeau neutre « ⚪ Non évalué » par défaut (jamais « ✅ Normal » si absent)
 *   + avertissement médical obligatoire sur les résultats d'analyses
 * • Inscription par téléphone (email optionnel) + consentement explicite santé
 * • Connexion par téléphone ou email (le code PG-PAT-... remis aux labos ne sert plus à se connecter)
 * • Vrais formulaires `<form>` (soumission par Entrée + `autocomplete`), protection
 *   des saisies en cours contre les rafraîchissements, verrouillage auto 5 min & pagination.
 *
 * Expose : window.PGPatientDmpUI
 */
(function (window) {
  'use strict';

  const TIMELINE_PAGE_SIZE = 10;
  const AUTO_LOCK_MS = 5 * 60 * 1000; // Verrouillage automatique après 5 min d'inactivité

  let subTab = 'timeline'; // timeline | share | add | audit
  let catFilter = 'all';
  let authMode = 'login'; // login | register
  let timelineLimit = TIMELINE_PAGE_SIZE;
  let inactivityTimer = null;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  function notify(msg, type) {
    if (window.App && typeof App.showToast === 'function') App.showToast(msg, type || 'info');
    else if (window.PG && typeof PG.toast === 'function') PG.toast(msg, type || 'info');
  }

  function resetAutoLockTimer() {
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    if (!window.PGPatientDMP || !PGPatientDMP.isVaultUnlocked()) return;
    inactivityTimer = setTimeout(() => {
      if (window.PGPatientDMP && PGPatientDMP.isVaultUnlocked()) {
        PGPatientDMP.lockVault();
        notify('🔒 Carnet Médical verrouillé automatiquement après 5 min d\'inactivité.', 'info');
        refresh(true);
      }
    }, AUTO_LOCK_MS);
  }

  function updateUnreadBadge() {
    const badge = document.getElementById('patient-dmp-unread-badge');
    if (!badge || !window.PGPatientDMP) return;
    const pat = PGPatientDMP.getCurrentPatient();
    const count = pat ? PGPatientDMP.getUnreadCount(pat.patient_code) : 0;
    badge.textContent = count > 0 ? String(count) : '';
    badge.style.display = count > 0 ? 'inline-flex' : 'none';
  }

  function bindDmpDelegation(host) {
    if (!host || host._pgDmpDelegated) return;
    host._pgDmpDelegated = true;

    host.addEventListener('click', (e) => {
      if (window.PGPatientCare && PGPatientCare.getMode && PGPatientCare.getMode() !== 'dmp') return;
      resetAutoLockTimer();
      const el = e.target.closest('[data-dmp-action]');
      if (!el || !host.contains(el)) return;
      const act = el.getAttribute('data-dmp-action');

      if (act === 'logout') logout();
      else if (act === 'lock') lock();
      else if (act === 'auth-mode') setAuthMode(el.getAttribute('data-mode'));
      else if (act === 'sub-tab') setSubTab(el.getAttribute('data-tab'));
      else if (act === 'cat-filter') setCatFilter(el.getAttribute('data-cat'));
      else if (act === 'copy-code') copyPatientCode(el.getAttribute('data-code'));
      else if (act === 'copy-share') copyShareCode(el.getAttribute('data-code'));
      else if (act === 'full-pdf') { if (window.PGPatientDMP) PGPatientDMP.downloadFullDmpPDF(); }
      else if (act === 'enable-alerts') enableAlerts();
      else if (act === 'open-lab-pdf') openLabPdfAndRead(el.getAttribute('data-rec-id'));
      else if (act === 'mark-all-read') markAllRead();
      else if (act === 'search-rx') {
        const rxId = el.getAttribute('data-rx-id');
        if (rxId && window.PGPatientCare && typeof PGPatientCare.searchRxInPharmacies === 'function') {
          PGPatientCare.searchRxInPharmacies(rxId);
        }
      }
      else if (act === 'revoke-grant') revokeGrant(el.getAttribute('data-grant-id'));
      else if (act === 'more-timeline') {
        timelineLimit += TIMELINE_PAGE_SIZE;
        refresh(true);
      }
    });

    host.addEventListener('submit', (e) => {
      if (window.PGPatientCare && PGPatientCare.getMode && PGPatientCare.getMode() !== 'dmp') return;
      const form = e.target.closest('form[data-dmp-form]');
      if (!form || !host.contains(form)) return;
      e.preventDefault();
      resetAutoLockTimer();
      const kind = form.getAttribute('data-dmp-form');
      if (kind === 'login') submitLogin();
      else if (kind === 'register') submitRegister();
      else if (kind === 'pin') unlockPin();
      else if (kind === 'share') createGrant();
      else if (kind === 'add') submitManualEntry();
    });
  }

  function renderDmpView(host) {
    if (!host || !window.PGPatientDMP) return;
    bindDmpDelegation(host);
    const pat = PGPatientDMP.getCurrentPatient();

    // 1. Non connecté → Écran Connexion / Inscription
    if (!pat) {
      host.innerHTML = renderAuthScreen();
      return;
    }

    // 2. Carnet verrouillé par PIN (jamais d'indice PIN en clair affiché)
    if (!PGPatientDMP.isVaultUnlocked()) {
      host.innerHTML = `
        <div style="padding:18px; border-radius:16px; background:rgba(15,23,42,0.85); border:1px solid rgba(45,212,191,0.4); text-align:center;">
          <div style="font-size:32px; margin-bottom:6px;">🔐</div>
          <div style="font-weight:900; font-size:15.5px; color:#2dd4bf; margin-bottom:4px;">Carnet Médical Verrouillé</div>
          <div style="font-size:12px; color:#94a3b8; margin-bottom:12px;">
            Propriétaire : <strong style="color:#fff;">${esc(pat.full_name)}</strong> (<code style="color:#fbbf24;">${esc(pat.patient_code)}</code>)<br>
            Saisissez votre code PIN personnel pour afficher votre dossier.
          </div>
          <form data-dmp-form="pin" style="display:flex; gap:8px; max-width:290px; margin:0 auto 10px;">
            <input type="password" id="dmp-pin-unlock-input" class="form-input" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="Code PIN (4-6 chiffres)" style="text-align:center; letter-spacing:4px; font-weight:800;" required>
            <button type="submit" class="btn btn--primary btn--sm">🔓 Ouvrir</button>
          </form>
          <button type="button" class="btn btn--ghost btn--sm" data-dmp-action="logout" style="color:#f87171; font-size:11.5px;">Changer de compte patient</button>
        </div>
      `;
      return;
    }

    resetAutoLockTimer();
    if (typeof PGPatientDMP.syncCloudData === 'function') {
      PGPatientDMP.syncCloudData(pat).catch(() => {});
    }

    // 3. Carnet Médical Déverrouillé
    const records = PGPatientDMP.getPatientRecords(pat.patient_code);
    const unreadLabs = records.filter((r) => !r.is_read && (r.category === 'lab_result' || r.category === 'imaging'));
    const grants = PGPatientDMP.getPatientGrants(pat.patient_code).filter((g) => !g.revoked_at && Date.now() < new Date(g.expires_at).getTime());

    host.innerHTML = `
      <div style="background:linear-gradient(135deg, rgba(13,148,136,0.22), rgba(14,165,233,0.14)); border:1px solid rgba(45,212,191,0.45); border-radius:14px; padding:13px; margin-bottom:12px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
          <div>
            <div style="font-size:11px; font-weight:800; color:#2dd4bf; text-transform:uppercase;">🛡️ Carnet Médical Numérique</div>
            <div style="font-size:16px; font-weight:900; color:#fff; margin-top:2px;">${esc(pat.full_name)}</div>
          </div>
          <div style="display:flex; gap:5px; flex-wrap:wrap;">
            <button type="button" class="btn btn--secondary btn--sm" data-dmp-action="copy-code" data-code="${esc(pat.patient_code)}" style="padding:4px 9px; font-size:11px; font-family:monospace; color:#fbbf24; border-color:rgba(251,191,36,0.45);">🪪 ${esc(pat.patient_code)} 📋</button>
            <button type="button" class="btn btn--secondary btn--sm" data-dmp-action="full-pdf" style="padding:4px 9px; font-size:11px;">📄 PDF</button>
            <button type="button" class="btn btn--secondary btn--sm" data-dmp-action="lock" style="padding:4px 8px; font-size:11px;" aria-label="Verrouiller par PIN" title="Verrouiller PIN">🔒</button>
          </div>
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; font-size:11px; margin-bottom:8px;">
          <span style="padding:2px 8px; border-radius:999px; background:rgba(244,63,94,0.18); color:#fda4af; font-weight:800;">🩸 ${esc(pat.blood_group || '—')}</span>
          <span style="padding:2px 8px; border-radius:999px; background:rgba(245,158,11,0.18); color:#fbbf24; font-weight:800;">⚠️ ${esc(pat.allergies || 'Aucune allergie')}</span>
          ${pat.emergency_contact_phone ? `<span style="padding:2px 8px; border-radius:999px; background:rgba(56,189,248,0.16); color:#7dd3fc; font-weight:700;">🆘 ICE : ${esc(pat.emergency_contact_name || '')} ${esc(pat.emergency_contact_phone)}</span>` : ''}
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; font-size:11px; color:#cbd5e1;">
          <span>Communiquez <strong style="color:#fbbf24;">${esc(pat.patient_code)}</strong> au labo/hôpital pour recevoir vos résultats. Verrouillage auto : 5 min.</span>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn--ghost btn--sm" data-dmp-action="enable-alerts" style="padding:2px 7px; font-size:10.5px; color:#34d399;">🔔 Alertes Push</button>
            <button type="button" class="btn btn--ghost btn--sm" data-dmp-action="logout" style="padding:2px 7px; font-size:10.5px; color:#f87171;">Déconnexion</button>
          </div>
        </div>
      </div>

      ${unreadLabs.length > 0 ? `
        <div style="padding:11px 13px; border-radius:12px; background:linear-gradient(135deg, rgba(16,185,129,0.2), rgba(139,92,246,0.18)); border:1px solid rgba(52,211,153,0.55); margin-bottom:12px;">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
            <div>
              <div style="font-size:13px; font-weight:900; color:#34d399;">🔔 ${unreadLabs.length} nouveau(x) résultat(s) d'analyse disponible(s) !</div>
              <div style="font-size:11.5px; color:#e2e8f0; margin-top:2px;">${esc(unreadLabs[0].issuer_name)} — <strong>${esc(unreadLabs[0].title)}</strong></div>
            </div>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn--primary btn--sm" data-dmp-action="open-lab-pdf" data-rec-id="${esc(unreadLabs[0].id)}" style="padding:5px 10px; font-size:11.5px;">📄 Voir PDF</button>
              <button type="button" class="btn btn--secondary btn--sm" data-dmp-action="mark-all-read" style="padding:5px 9px; font-size:11px;">✓ Lu</button>
            </div>
          </div>
        </div>
      ` : ''}

      <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; margin-bottom:12px;">
        <button type="button" class="btn btn--sm ${subTab === 'timeline' ? 'btn--primary' : 'btn--secondary'}" data-dmp-action="sub-tab" data-tab="timeline" style="font-size:11.5px; padding:7px 4px;">🕒 Parcours (${records.length})</button>
        <button type="button" class="btn btn--sm ${subTab === 'share' ? 'btn--primary' : 'btn--secondary'}" data-dmp-action="sub-tab" data-tab="share" style="font-size:11.5px; padding:7px 4px;">🤝 Partager (${grants.length})</button>
        <button type="button" class="btn btn--sm ${subTab === 'add' ? 'btn--primary' : 'btn--secondary'}" data-dmp-action="sub-tab" data-tab="add" style="font-size:11.5px; padding:7px 4px;">➕ Ajouter</button>
        <button type="button" class="btn btn--sm ${subTab === 'audit' ? 'btn--primary' : 'btn--secondary'}" data-dmp-action="sub-tab" data-tab="audit" style="font-size:11.5px; padding:7px 4px;">🛡️ Journal</button>
      </div>

      ${subTab === 'timeline' ? renderTimelineSection(records)
        : subTab === 'share' ? renderShareSection(pat)
        : subTab === 'add' ? renderAddSection()
        : renderAuditSection(pat)}
    `;
    updateUnreadBadge();
  }

  function renderAuthScreen() {
    if (authMode === 'register') {
      return `
        <form data-dmp-form="register" class="pharma-card" style="border-color:rgba(45,212,191,0.4);">
          <div style="font-weight:900; font-size:15px; color:#2dd4bf; margin-bottom:4px;">🛡️ Créer mon Carnet Médical Numérique</div>
          <p style="font-size:11.5px; color:#94a3b8; margin:0 0 12px;">
            Recevez vos résultats d'analyses et ordonnances. Verrouillage local par code PIN (protection d'accès sur l'appareil) et synchronisation protégée par contrôle d'accès serveur (RLS).
          </p>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="text" id="dmp-reg-name" class="form-input" autocomplete="name" maxlength="100" placeholder="Nom & Prénom complets *" required>
            <input type="tel" id="dmp-reg-phone" class="form-input" autocomplete="tel" placeholder="Téléphone (6XX XXX XXX) *" required>
          </div>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="email" id="dmp-reg-email" class="form-input" autocomplete="email" placeholder="Email personnel (optionnel)">
            <input type="date" id="dmp-reg-birth" class="form-input" autocomplete="bday" title="Date de naissance">
          </div>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <select id="dmp-reg-blood" class="form-input form-select">
              <option value="Non renseigné">Groupe sanguin...</option>
              <option value="O+">O+</option><option value="O-">O-</option>
              <option value="A+">A+</option><option value="A-">A-</option>
              <option value="B+">B+</option><option value="B-">B-</option>
              <option value="AB+">AB+</option><option value="AB-">AB-</option>
            </select>
            <input type="text" id="dmp-reg-allergies" class="form-input" maxlength="200" placeholder="Allergies (ex: Pénicilline)">
          </div>
          <div class="pa-grid-2" style="margin-bottom:8px;">
            <input type="text" id="dmp-reg-ice-name" class="form-input" maxlength="80" placeholder="Contact Urgence (ICE)">
            <input type="tel" id="dmp-reg-ice-phone" class="form-input" placeholder="Tél. Urgence (ICE)">
          </div>
          <div class="pa-grid-2" style="margin-bottom:10px;">
            <input type="password" id="dmp-reg-pwd" class="form-input" autocomplete="new-password" minlength="8" placeholder="Mot de passe (8 car. min.) *" required>
            <input type="password" id="dmp-reg-pin" class="form-input" autocomplete="off" inputmode="numeric" maxlength="6" placeholder="Code PIN médical (4-6 chiffres) *" required>
          </div>
          <label style="display:flex; align-items:flex-start; gap:8px; font-size:11.5px; color:#cbd5e1; margin-bottom:12px; cursor:pointer;">
            <input type="checkbox" id="dmp-reg-consent" style="margin-top:2px; accent-color:#10b981;">
            <span>J'accepte l'enregistrement de mes données de santé dans mon Carnet Médical conformément à la <button type="button" data-open-legal="1" style="background:none;border:none;color:#38bdf8;text-decoration:underline;cursor:pointer;padding:0;font:inherit;">Politique de confidentialité</button>.</span>
          </label>
          <button type="submit" class="btn btn--primary btn--block">🔐 Créer mon Carnet Médical</button>
          <button type="button" class="btn btn--ghost btn--block" data-dmp-action="auth-mode" data-mode="login" style="margin-top:6px; font-size:12px;">Déjà inscrit ? Se connecter</button>
        </form>
      `;
    }
    return `
      <form data-dmp-form="login" class="pharma-card" style="border-color:rgba(45,212,191,0.4);">
        <div style="font-weight:900; font-size:15px; color:#2dd4bf; margin-bottom:4px;">📁 Mon Carnet Médical Numérique</div>
        <p style="font-size:12px; color:#cbd5e1; line-height:1.45; margin:0 0 12px;">
          Conservez votre parcours médical horodaté (analyses, imagerie, ordonnances, délivrances pharmacies) et partagez-le uniquement sur votre accord temporaire.
        </p>
        <div style="display:flex; flex-direction:column; gap:8px; margin-bottom:10px;">
          <input type="text" id="dmp-login-id" class="form-input" autocomplete="username" placeholder="Téléphone (6XX XXX XXX) ou Email" required>
          <input type="password" id="dmp-login-pwd" class="form-input" autocomplete="current-password" placeholder="Mot de passe" required>
          <button type="submit" class="btn btn--primary btn--block">🔓 Ouvrir mon Carnet Médical</button>
        </div>
        <button type="button" class="btn btn--secondary btn--sm btn--block" data-dmp-action="auth-mode" data-mode="register">➕ Créer mon Carnet Médical (Gratuit)</button>
      </form>
    `;
  }

  function flagTag(f) {
    const k = String(f || '').trim().toLowerCase();
    if (k === 'critical' || k === 'critical_high' || k === 'critical_low') return '<span style="color:#f87171; font-weight:900;">🔴 CRITIQUE</span>';
    if (k === 'high') return '<span style="color:#fbbf24; font-weight:800;">🟠 ÉLEVÉ</span>';
    if (k === 'low') return '<span style="color:#60a5fa; font-weight:800;">🔵 BAS</span>';
    if (k === 'abnormal') return '<span style="color:#fbbf24; font-weight:800;">🟡 ANORMAL</span>';
    if (k === 'normal') return '<span style="color:#34d399; font-weight:700;">✅ Normal</span>';
    return '<span style="color:#94a3b8; font-weight:700;">⚪ Non évalué</span>';
  }

  function renderTimelineSection(records) {
    const filtered = catFilter === 'all' ? records : records.filter((r) => {
      if (catFilter === 'analyses') return r.category === 'lab_result' || r.category === 'imaging';
      return r.category === catFilter;
    });
    const visible = filtered.slice(0, timelineLimit);
    const hasLabResults = visible.some((r) => r.category === 'lab_result' || r.category === 'imaging');

    return `
      <div style="display:flex; gap:5px; overflow-x:auto; padding-bottom:6px; margin-bottom:10px;">
        ${[
          ['all', 'Tout'],
          ['analyses', '🧪 Analyses & Imagerie'],
          ['prescription', '📝 Ordonnances'],
          ['consultation', '🩺 Consultations'],
          ['pharmacy_dispensation', '💊 Pharmacies'],
          ['vitals', '❤️ Constantes']
        ].map(([k, lbl]) => `
          <button type="button" class="btn btn--sm ${catFilter === k ? 'btn--primary' : 'btn--secondary'}" data-dmp-action="cat-filter" data-cat="${k}" style="white-space:nowrap; font-size:11px; padding:4px 9px;">${lbl}</button>
        `).join('')}
      </div>

      ${hasLabResults ? `
        <div style="padding:8px 10px; border-radius:10px; background:rgba(59,130,246,0.1); border:1px solid rgba(59,130,246,0.3); font-size:11px; color:#cbd5e1; margin-bottom:10px;">
          ⚕️ <strong>Avertissement médical :</strong> les indicateurs ci-dessous sont fournis à titre informatif. Seul un médecin ou biologiste peut interpréter vos résultats d'analyses.
        </div>
      ` : ''}

      <div style="display:flex; flex-direction:column; gap:10px;">
        ${visible.length === 0 ? '<div style="text-align:center; padding:24px; color:#94a3b8; font-size:12.5px;">Aucune trace dans cette catégorie pour le moment.</div>' : visible.map((r) => {
          const cat = PGPatientDMP.CATEGORIES[r.category] || PGPatientDMP.CATEGORIES.document;
          const c = r.content_json || {};
          const params = Array.isArray(c.parameters) ? c.parameters : [];
          return `
            <div class="pharma-card" style="border-color:${!r.is_read ? 'rgba(52,211,153,0.65)' : 'rgba(148,163,184,0.22)'};">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
                <span style="font-size:11px; font-weight:800; color:${cat.color};">${cat.icon} ${esc(cat.label)} ${!r.is_read ? '<span style="background:#10b981;color:#fff;padding:1px 6px;border-radius:999px;font-size:9.5px;margin-left:4px;">NOUVEAU</span>' : ''}</span>
                <span style="font-size:10.5px; color:#94a3b8;">🕒 ${esc(PGPatientDMP.formatDateTime(r.occurred_at))}</span>
              </div>
              <div style="font-weight:800; font-size:14px; color:#fff; margin-bottom:3px;">${esc(r.title)}</div>
              <div style="font-size:11.5px; color:#94a3b8; margin-bottom:6px;">🏛️ ${esc(r.issuer_name)} · Réf. <code style="color:#fbbf24;">${esc(r.external_ref || '—')}</code></div>
              ${r.summary ? `<div style="font-size:12px; color:#e2e8f0; margin-bottom:8px;">${esc(r.summary)}</div>` : ''}

              ${params.length > 0 ? `
                <div style="background:rgba(0,0,0,0.28); border-radius:8px; padding:8px; margin-bottom:8px; font-size:11.5px;">
                  ${params.map((p) => `
                    <div style="display:flex; justify-content:space-between; gap:6px; padding:3px 0; border-bottom:1px dashed rgba(255,255,255,0.06);">
                      <span style="color:#cbd5e1;">${esc(p.name)}</span>
                      <span><strong style="color:#fff;">${esc(p.value)}</strong> <small style="color:#94a3b8;">${esc(p.unit || '')} ${p.ref_range ? `(${esc(p.ref_range)})` : ''}</small> ${flagTag(p.flag)}</span>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
                <span style="font-size:10px; color:#64748b; font-family:monospace;">Empreinte SHA-256 : ${esc(String(r.integrity_hash || '').slice(0, 14))}…</span>
                <div style="display:flex; gap:6px;">
                  ${(r.category === 'lab_result' || r.category === 'imaging') ? `<button type="button" class="btn btn--secondary btn--sm" data-dmp-action="open-lab-pdf" data-rec-id="${esc(r.id)}" style="padding:4px 9px; font-size:11px;">📄 Compte-Rendu PDF</button>` : ''}
                  ${(r.category === 'prescription' && c.rx_id) ? `<button type="button" class="btn btn--primary btn--sm" data-dmp-action="search-rx" data-rx-id="${esc(c.rx_id)}" style="padding:4px 9px; font-size:11px;">💊 Chercher Pharmacie</button>` : ''}
                </div>
              </div>
            </div>
          `;
        }).join('')}
        ${filtered.length > timelineLimit ? `
          <button type="button" class="btn btn--secondary btn--sm btn--block" data-dmp-action="more-timeline">
            Afficher plus d'événements (${filtered.length - timelineLimit} restant(s))
          </button>
        ` : ''}
      </div>
    `;
  }

  function renderShareSection(pat) {
    const grants = PGPatientDMP.getPatientGrants(pat.patient_code);
    return `
      <form data-dmp-form="share" class="pharma-card" style="margin-bottom:12px; border-color:rgba(251,191,36,0.4);">
        <div style="font-weight:800; font-size:14px; color:#fbbf24; margin-bottom:4px;">🤝 Partager temporairement avec un Professionnel</div>
        <p style="font-size:11.5px; color:#94a3b8; margin:0 0 10px;">
          Générez un code d'accès temporaire utilisable uniquement par un professionnel de santé authentifié. Révocable en 1 clic.
        </p>
        <div class="pa-grid-2" style="margin-bottom:8px;">
          <select id="dmp-sh-role" class="form-input form-select">
            <option value="doctor">🩺 Médecin (ONMC)</option>
            <option value="hospital">🏥 Hôpital</option>
            <option value="clinic">🏨 Clinique</option>
            <option value="laboratory">🔬 Laboratoire d'Analyses</option>
            <option value="pharmacy">💊 Pharmacie (Allergies &amp; Ordonnances)</option>
            <option value="any">🌐 Tout professionnel habilité</option>
          </select>
          <select id="dmp-sh-dur" class="form-input form-select">
            <option value="1">⏱️ Valide 1 heure</option>
            <option value="24" selected>⏱️ Valide 24 heures</option>
            <option value="168">⏱️ Valide 7 jours</option>
          </select>
        </div>
        <input type="text" id="dmp-sh-target" class="form-input" maxlength="100" placeholder="Nom du médecin / établissement (optionnel)" style="margin-bottom:8px;">
        <div style="display:flex; gap:8px; flex-wrap:wrap; font-size:11.5px; margin-bottom:10px; color:#cbd5e1;">
          <label><input type="checkbox" class="dmp-sh-cat" value="lab_result" checked> 🧪 Analyses</label>
          <label><input type="checkbox" class="dmp-sh-cat" value="imaging" checked> 🩻 Imagerie</label>
          <label><input type="checkbox" class="dmp-sh-cat" value="prescription" checked> 📝 Ordonnances</label>
          <label><input type="checkbox" class="dmp-sh-cat" value="consultation" checked> 🩺 Consultations</label>
          <label><input type="checkbox" class="dmp-sh-cat" value="pharmacy_dispensation" checked> 💊 Pharmacies</label>
          <label><input type="checkbox" class="dmp-sh-cat" value="vitals" checked> ❤️ Constantes</label>
        </div>
        <button type="submit" class="btn btn--primary btn--block">🔐 Générer un Code de Partage Temporaire</button>
      </form>

      <div style="font-size:12px; font-weight:800; color:#34d399; margin-bottom:8px;">🔑 Mes Partages (${grants.length})</div>
      ${grants.length === 0 ? '<div style="font-size:12px; color:#94a3b8; text-align:center; padding:16px;">Aucun partage actif.</div>' : grants.map((g) => {
        const active = !g.revoked_at && Date.now() < new Date(g.expires_at).getTime();
        return `
          <div class="pharma-card" style="margin-bottom:8px; opacity:${active ? '1' : '0.55'};">
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px;">
              <div>
                <strong style="font-family:monospace; font-size:15px; color:#fbbf24;">${esc(g.share_code)}</strong>
                <span style="font-size:11px; color:#94a3b8; margin-left:6px;">(${esc(g.target_role)} · ${esc(g.target_name)})</span>
              </div>
              <div style="display:flex; gap:6px;">
                ${active ? `<button type="button" class="btn btn--secondary btn--sm" data-dmp-action="copy-share" data-code="${esc(g.share_code)}" style="padding:3px 8px; font-size:11px;">📋 Copier</button>` : ''}
                ${active ? `<button type="button" class="btn btn--sm" data-dmp-action="revoke-grant" data-grant-id="${esc(g.id)}" style="padding:3px 8px; font-size:11px; background:rgba(239,68,68,0.16); color:#f87171; border:1px solid rgba(239,68,68,0.4);">🚫 Révoquer</button>` : `<span style="font-size:11px; color:#f87171;">${g.revoked_at ? 'Révoqué' : 'Expiré'}</span>`}
              </div>
            </div>
            <div style="font-size:11px; color:#94a3b8; margin-top:4px;">Expire le : ${esc(PGPatientDMP.formatDateTime(g.expires_at))}</div>
          </div>
        `;
      }).join('')}
    `;
  }

  function renderAddSection() {
    return `
      <form data-dmp-form="add" class="pharma-card">
        <div style="font-weight:800; font-size:14px; color:#34d399; margin-bottom:8px;">➕ Ajouter une Information Médicale Horodatée</div>
        <div class="form-group" style="margin-bottom:8px;">
          <label class="form-label" for="dmp-add-cat">Type d'entrée</label>
          <select id="dmp-add-cat" class="form-input form-select">
            <option value="vitals">❤️ Constantes Vitales (Tension, Glycémie, Poids)</option>
            <option value="vaccination">💉 Vaccination</option>
            <option value="hospitalization">🏥 Hospitalisation / Urgences</option>
            <option value="document">📄 Document / Compte-Rendu Externe</option>
          </select>
        </div>
        <div class="form-group" style="margin-bottom:8px;">
          <label class="form-label" for="dmp-add-title">Titre *</label>
          <input type="text" id="dmp-add-title" class="form-input" maxlength="120" placeholder="Ex : Mesure Tension & Glycémie / Vaccin Fièvre Jaune" required>
        </div>
        <div class="form-group" style="margin-bottom:10px;">
          <label class="form-label" for="dmp-add-summary">Détails / Valeurs / Observations *</label>
          <textarea id="dmp-add-summary" class="form-input" rows="3" maxlength="2000" placeholder="Ex : TA 120/80 mmHg, Glycémie 0.92 g/L, Poids 68 kg..." required></textarea>
        </div>
        <button type="submit" class="btn btn--primary btn--block">💾 Enregistrer avec empreinte SHA-256</button>
      </form>
    `;
  }

  function renderAuditSection(pat) {
    const logs = PGPatientDMP.getAuditLog(pat.patient_code);
    return `
      <div class="pharma-card">
        <div style="font-weight:800; font-size:14px; color:#38bdf8; margin-bottom:4px;">🛡️ Journal d'Accès (${logs.length})</div>
        <p style="font-size:11.5px; color:#94a3b8; margin:0 0 10px;">
          Traçabilité des lectures autorisées par des professionnels vérifiés et des dépôts de résultats ou d'ordonnances.
        </p>
        <div style="display:flex; flex-direction:column; gap:6px;">
          ${logs.length === 0 ? '<div style="font-size:12px; color:#94a3b8; text-align:center; padding:14px;">Aucun événement enregistré.</div>' : logs.slice(0, 50).map((l) => `
            <div style="padding:8px 10px; border-radius:8px; background:rgba(15,23,42,0.65); border:1px solid rgba(148,163,184,0.16); font-size:11.5px;">
              <div style="display:flex; justify-content:space-between; gap:6px;">
                <strong style="color:#fbbf24;">${esc(l.action)}</strong>
                <span style="color:#94a3b8; font-size:10.5px;">${esc(PGPatientDMP.formatDateTime(l.created_at))}</span>
              </div>
              <div style="color:#e2e8f0; margin-top:2px;">👤 ${esc(l.actor_name)} (${esc(l.actor_role)})</div>
              <div style="color:#94a3b8; font-size:11px;">${esc(l.details)}</div>
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  function isUserTypingInDmpForm() {
    const panel = document.getElementById('patient-care-panel');
    const active = document.activeElement;
    if (!panel || !active || !panel.contains(active)) return false;
    const tag = String(active.tagName || '').toUpperCase();
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  function refresh(force) {
    const panel = document.getElementById('patient-care-panel');
    if (panel && panel.style.display !== 'none' && window.PGPatientCare && PGPatientCare.getMode && PGPatientCare.getMode() === 'dmp') {
      // Ne jamais effacer un formulaire en cours de saisie lors d'un événement externe `storage` / `pgDmpUpdated`
      if (!force && isUserTypingInDmpForm()) {
        updateUnreadBadge();
        return;
      }
      renderDmpView(panel);
    }
    updateUnreadBadge();
  }

  async function submitRegister() {
    const consent = document.getElementById('dmp-reg-consent');
    if (consent && !consent.checked) {
      notify('⚠️ Veuillez accepter la politique de confidentialité pour créer votre Carnet Médical.', 'error');
      return;
    }
    try {
      const p = await PGPatientDMP.registerPatient({
        full_name: document.getElementById('dmp-reg-name')?.value,
        phone: document.getElementById('dmp-reg-phone')?.value,
        email: document.getElementById('dmp-reg-email')?.value,
        birth_date: document.getElementById('dmp-reg-birth')?.value,
        blood_group: document.getElementById('dmp-reg-blood')?.value,
        allergies: document.getElementById('dmp-reg-allergies')?.value,
        emergency_contact_name: document.getElementById('dmp-reg-ice-name')?.value,
        emergency_contact_phone: document.getElementById('dmp-reg-ice-phone')?.value,
        password: document.getElementById('dmp-reg-pwd')?.value,
        pin: document.getElementById('dmp-reg-pin')?.value
      });
      notify(`🛡️ Carnet Médical créé ! Votre code personnel : ${p.patient_code}`, 'success');
      refresh(true);
    } catch (err) { notify('❌ ' + err.message, 'error'); }
  }

  async function submitLogin() {
    try {
      const p = await PGPatientDMP.loginPatient(
        document.getElementById('dmp-login-id')?.value,
        document.getElementById('dmp-login-pwd')?.value
      );
      notify(`✅ Bienvenue dans votre Carnet Médical, ${p.full_name} !`, 'success');
      refresh(true);
    } catch (err) { notify('❌ ' + err.message, 'error'); }
  }

  async function unlockPin() {
    try {
      await PGPatientDMP.unlockVaultWithPin(document.getElementById('dmp-pin-unlock-input')?.value);
      notify('🔓 Carnet Médical déverrouillé.', 'success');
      refresh(true);
    } catch (err) { notify('❌ ' + err.message, 'error'); }
  }

  function lock() {
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    PGPatientDMP.lockVault();
    notify('🔒 Carnet Médical verrouillé.', 'info');
    refresh(true);
  }
  function logout() {
    if (inactivityTimer) { clearTimeout(inactivityTimer); inactivityTimer = null; }
    PGPatientDMP.logoutPatient();
    authMode = 'login';
    timelineLimit = TIMELINE_PAGE_SIZE;
    notify('👋 Carnet Médical déconnecté.', 'info');
    refresh(true);
  }
  function setAuthMode(m) { authMode = m; refresh(true); }
  function setSubTab(t) { subTab = t; timelineLimit = TIMELINE_PAGE_SIZE; refresh(true); }
  function setCatFilter(c) { catFilter = c; timelineLimit = TIMELINE_PAGE_SIZE; refresh(true); }
  function notifyInfo(m) { notify(m, 'info'); }

  function copyPatientCode(code) {
    if (navigator.clipboard) navigator.clipboard.writeText(code).catch(() => {});
    notify(`📋 Code Patient ${code} copié ! Donnez-le au laboratoire ou à l'hôpital.`, 'success');
  }

  function copyShareCode(code) {
    if (navigator.clipboard) navigator.clipboard.writeText(code).catch(() => {});
    notify(`📋 Code de partage ${code} copié !`, 'success');
  }

  function openLabPdfAndRead(recId) {
    PGPatientDMP.markRecordRead(recId);
    PGPatientDMP.downloadAnalysisPDF(recId);
    refresh(true);
  }

  function markAllRead() {
    PGPatientDMP.markAllRecordsRead();
    notify('✅ Tous les résultats marqués comme lus.', 'info');
    refresh(true);
  }

  async function createGrant() {
    const cats = Array.from(document.querySelectorAll('.dmp-sh-cat:checked')).map((el) => el.value);
    if (cats.length === 0) {
      notify('⚠️ Sélectionnez au moins une catégorie à partager.', 'error');
      return;
    }
    try {
      const g = await PGPatientDMP.createShareGrant({
        target_role: document.getElementById('dmp-sh-role')?.value,
        duration_hours: Number(document.getElementById('dmp-sh-dur')?.value) || 24,
        target_name: document.getElementById('dmp-sh-target')?.value,
        allowed_categories: cats
      });
      notify(`🔐 Code de partage généré : ${g.share_code}`, 'success');
      refresh(true);
    } catch (err) { notify('❌ ' + err.message, 'error'); }
  }

  async function revokeGrant(id) {
    await PGPatientDMP.revokeShareGrant(id);
    notify('🚫 Accès révoqué immédiatement.', 'info');
    refresh(true);
  }

  async function submitManualEntry() {
    const pat = PGPatientDMP.getCurrentPatient();
    const title = (document.getElementById('dmp-add-title')?.value || '').trim();
    const summary = (document.getElementById('dmp-add-summary')?.value || '').trim();
    const cat = document.getElementById('dmp-add-cat')?.value || 'vitals';
    if (!pat || !title || !summary) { notify('⚠️ Veuillez renseigner le titre et les détails.', 'error'); return; }
    await PGPatientDMP.pushMedicalRecord({ patient_code: pat.patient_code }, {
      category: cat,
      title,
      summary,
      issuer_type: 'patient',
      issuer_id: pat.id,
      issuer_name: `${pat.full_name} (Auto-suivi Patient)`
    });
    subTab = 'timeline';
    notify('✅ Entrée enregistrée et horodatée avec empreinte SHA-256 !', 'success');
    refresh(true);
  }

  function enableAlerts() {
    if (window.PGNotify && typeof PGNotify.requestPermission === 'function') {
      PGNotify.requestPermission(true).then((p) => {
        notify(p === 'granted' ? '🔔 Alertes push activées : vous serez averti dès qu\'un résultat est prêt !' : 'ℹ️ Alertes navigateur refusées (alertes internes toujours actives).', p === 'granted' ? 'success' : 'info');
      });
      return;
    }
    notify('🔔 Alertes temps réel actives dans l\'application.', 'info');
  }

  document.addEventListener('pgDmpUpdated', () => refresh(false));
  window.addEventListener('storage', (e) => {
    if (e.key && e.key.includes('pharmagarde_dmp_')) refresh(false);
  });

  window.PGPatientDmpUI = {
    renderDmpView,
    updateUnreadBadge,
    submitRegister,
    submitLogin,
    unlockPin,
    lock,
    logout,
    setAuthMode,
    setSubTab,
    setCatFilter,
    copyPatientCode,
    copyShareCode,
    openLabPdfAndRead,
    markAllRead,
    createGrant,
    revokeGrant,
    submitManualEntry,
    enableAlerts,
    notifyInfo,
    flagTag
  };
})(window);
