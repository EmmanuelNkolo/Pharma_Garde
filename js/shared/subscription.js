/**
 * Pharma-Garde — Module Partagé : Abonnements Pro, Paywall & Rappels J-7/J-3/J-1
 * Gère les abonnements Mobile Money (Orange Money / MTN MoMo) pour :
 *  • Délégués Médicaux ('delegate')
 *  • Grossistes-Répartiteurs ('wholesaler')
 *  • Pharmacies d'Officine ('pharmacy')
 * Expose : window.PGSubscription
 */
(function (window) {
  'use strict';

  const STORAGE_PREFIX = 'pharmagarde_sub_';
  const TRIAL_DAYS = 14;

  // Grille tarifaire officielle par profil (FCFA / XAF)
  const PLANS_BY_ROLE = {
    delegate: {
      title: 'Abonnement Délégué Médical Pro',
      subtitle: 'Diffusez vos promotions aux pharmacies, recevez les alertes ruptures en direct et exportez vos rapports labo.',
      plans: [
        { id: 'monthly', label: 'Mensuel (30 jours)', amount: 5000, days: 30, badge: 'Flexible', perMonth: '5 000 FCFA / mois' },
        { id: 'quarterly', label: 'Trimestriel (90 jours)', amount: 12500, days: 90, badge: 'Populaire (-17%)', perMonth: '4 166 FCFA / mois', recommended: true },
        { id: 'annual', label: 'Annuel (365 jours)', amount: 45000, days: 365, badge: 'Meilleure offre (-25%)', perMonth: '3 750 FCFA / mois' }
      ]
    },
    wholesaler: {
      title: 'Licence Grossiste-Répartiteur & Distributeur B2B',
      subtitle: 'Publiez votre catalogue B2B, recevez les commandes des officines en temps réel et diffusez vos arrivages aux pharmacies et délégués.',
      plans: [
        { id: 'monthly', label: 'Mensuel (30 jours)', amount: 15000, days: 30, badge: 'Standard B2B', perMonth: '15 000 FCFA / mois' },
        { id: 'quarterly', label: 'Trimestriel (90 jours)', amount: 40000, days: 90, badge: 'Recommandé (-11%)', perMonth: '13 333 FCFA / mois', recommended: true },
        { id: 'annual', label: 'Annuel (365 jours)', amount: 140000, days: 365, badge: 'Économie Max (-22%)', perMonth: '11 666 FCFA / mois' }
      ]
    },
    pharmacy: {
      title: 'Pack Officine Connectée & Commandes B2B',
      subtitle: 'Réception illimitée des ordonnances patients, connecteur automatique, alertes ruptures et commandes grossistes.',
      plans: [
        { id: 'monthly', label: 'Mensuel (30 jours)', amount: 10000, days: 30, badge: 'Mensuel', perMonth: '10 000 FCFA / mois' },
        { id: 'quarterly', label: 'Trimestriel (90 jours)', amount: 25000, days: 90, badge: 'Avantage (-17%)', perMonth: '8 333 FCFA / mois', recommended: true },
        { id: 'annual', label: 'Annuel (365 jours)', amount: 90000, days: 365, badge: 'Sérénité (-25%)', perMonth: '7 500 FCFA / mois' }
      ]
    },
    doctor: {
      title: 'Abonnement Médecin Téléconsultation & Ordonnances ONMC',
      subtitle: 'Recevez des téléconsultations rémunérées (2 500 FCFA versés directement OM/MoMo), prescrivez avec signature numérique et gérez vos RDV (14 jours d\'essai gratuit).',
      plans: [
        { id: 'monthly', label: 'Mensuel (30 jours)', amount: 5000, days: 30, badge: 'Flexible', perMonth: '5 000 FCFA / mois' },
        { id: 'annual', label: 'Annuel (365 jours)', amount: 50000, days: 365, badge: '2 Mois Offerts (-17%)', perMonth: '4 166 FCFA / mois', recommended: true }
      ]
    },
    facility: {
      title: 'Abonnement Laboratoire d\'Analyses, Hôpital & Clinique',
      subtitle: 'Géolocalisation patient temps réel, promotion de vos examens et services médicaux, prise de RDV et prélèvements à domicile.',
      plans: [
        { id: 'monthly', label: 'Mensuel (30 jours)', amount: 15000, days: 30, badge: 'Établissement', perMonth: '15 000 FCFA / mois' },
        { id: 'annual', label: 'Annuel (365 jours)', amount: 150000, days: 365, badge: '2 Mois Offerts (-17%)', perMonth: '12 500 FCFA / mois', recommended: true }
      ]
    }
  };

  function esc(s) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') return window.PGNetwork.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function extractEdgeError(error, data, fallback) {
    if (data && data.error) return String(data.error);
    if (error && error.context && typeof error.context.json === 'function') {
      try {
        const j = await error.context.json();
        if (j && j.error) return String(j.error);
      } catch (e) { }
    }
    return (error && error.message) || fallback || 'Erreur serveur NotchPay';
  }

  function getStorageKey(userId, role) {
    return `${STORAGE_PREFIX}${role || 'pro'}_${userId || 'default'}`;
  }

  /**
   * Récupère ou initialise l'état d'abonnement (essai 14j strictement ancré sur trial_ends_at ou created_at)
   */
  function getLocalSubscription(user, role) {
    const uid = (user && user.id) ? String(user.id).trim() : '';
    if (!uid) {
      return {
        subscriberId: '',
        role: role || 'delegate',
        status: 'expired',
        planId: 'none',
        planLabel: 'Compte non authentifié',
        startsAt: 0,
        expiresAt: 0,
        reference: ''
      };
    }
    const key = getStorageKey(uid, role);
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.expiresAt) return parsed;
      }
    } catch (e) { }

    // Initialiser depuis les champs Supabase de l'utilisateur (ne jamais réinitialiser 14j sur un nouvel appareil)
    const now = Date.now();
    let expMs = 0;
    let status = 'trial';
    let planId = 'trial';

    if (user && user.subscription_expires_at) {
      const parsedExp = new Date(user.subscription_expires_at).getTime();
      if (!isNaN(parsedExp)) expMs = parsedExp;
    } else if (user && user.trial_ends_at) {
      const parsedTrial = new Date(user.trial_ends_at).getTime();
      if (!isNaN(parsedTrial)) expMs = parsedTrial;
    } else if (user && user.created_at) {
      const parsedCreated = new Date(user.created_at).getTime();
      if (!isNaN(parsedCreated)) expMs = parsedCreated + TRIAL_DAYS * 24 * 60 * 60 * 1000;
    }
    if (!expMs) {
      expMs = now + TRIAL_DAYS * 24 * 60 * 60 * 1000;
    }

    if (user && user.subscription_status) {
      status = user.subscription_status;
    }
    if (user && user.subscription_plan) {
      planId = user.subscription_plan;
    }

    const initial = {
      subscriberId: uid,
      role: role || 'delegate',
      status,
      planId,
      planLabel: planId === 'trial' ? `Essai Pro Gratuit (${TRIAL_DAYS}j)` : planId,
      startsAt: (user && user.created_at) ? (new Date(user.created_at).getTime() || now) : now,
      expiresAt: expMs,
      reference: 'TRIAL_' + uid.slice(0, 8)
    };

    saveLocalSubscription(uid, role, initial);
    return initial;
  }

  function saveLocalSubscription(userId, role, subData) {
    if (!userId) return;
    try {
      localStorage.setItem(getStorageKey(userId, role), JSON.stringify(subData));
    } catch (e) { }
  }

  function normalizeUserAndRole(arg1, arg2) {
    if (typeof arg1 === 'string' && (!arg2 || typeof arg2 === 'object')) {
      return { role: arg1, user: arg2 || null };
    }
    return { user: arg1 || null, role: typeof arg2 === 'string' ? arg2 : 'delegate' };
  }

  /**
   * Calcule l'état détaillé de l'abonnement (v28.0 : zéro bypass client-side PGAdmin)
   */
  function getStatusInfo(userOrRole, roleOrUser) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    const sub = getLocalSubscription(user, role);
    const now = Date.now();
    const expMs = Number(sub.expiresAt) || now;
    const diffMs = expMs - now;
    const daysLeft = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    const isTrial = sub.planId === 'trial' || sub.status === 'trial';
    const isActive = diffMs > 0 && sub.status !== 'cancelled' && sub.status !== 'expired';

    let reminderLevel = null;
    if (!isActive) {
      reminderLevel = 'EXPIRED';
    } else if (daysLeft <= 1) {
      reminderLevel = 'J-1';
    } else if (daysLeft <= 3) {
      reminderLevel = 'J-3';
    } else if (daysLeft <= 7) {
      reminderLevel = 'J-7';
    }

    return {
      isActive,
      isTrial,
      isReadOnly: !isActive,
      status: isActive ? (isTrial ? 'trial' : 'active') : 'expired',
      planId: sub.planId || 'trial',
      planLabel: sub.planLabel || (isTrial ? 'Essai Gratuit' : 'Abonnement Pro'),
      daysLeft: Math.max(0, daysLeft),
      expiresAt: new Date(expMs).toISOString(),
      expiresFormatted: new Date(expMs).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }),
      reminderLevel,
      reference: sub.reference || '',
      amount: sub.amount || 0
    };
  }

  let readOnlyContext = null;
  let readOnlyGuardBound = false;

  function isReadOnly(userOrRole, roleOrUser) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    return !getStatusInfo(user, role).isActive;
  }

  function isAllowedFormInReadOnly(formEl) {
    if (!formEl) return true;
    if (formEl.closest('[data-pg-allow-readonly="1"], #pg-paywall-modal, #pg-guide-modal, #pg-support-modal, #login-screen, #g-login-screen, #doc-login-screen, #fac-login-screen')) {
      return true;
    }
    const fid = String(formEl.id || '').toLowerCase();
    return /login|register|reset|recovery|password|search|filter/.test(fid);
  }

  function bindReadOnlyGuardOnce() {
    if (readOnlyGuardBound || typeof document === 'undefined') return;
    readOnlyGuardBound = true;

    const triggerReadOnlyNotice = (actionLabel) => {
      const ctx = readOnlyContext;
      const msg = 'Mode lecture seule : renouvelez votre abonnement pour enregistrer des modifications.';
      if (window.PG && typeof window.PG.toast === 'function') {
        window.PG.toast(msg, 'warning');
      } else {
        const t = document.getElementById('toast');
        const m = document.getElementById('toast-message');
        if (t && m) {
          t.className = 'toast toast--warning show';
          m.textContent = msg;
          clearTimeout(t._timer);
          t._timer = setTimeout(() => t.classList.remove('show'), 3800);
        }
      }
      if (ctx && ctx.user) {
        openPaywallModal(ctx.user, ctx.role, {
          blockedFeature: actionLabel || 'l\'enregistrement de nouvelles opérations'
        });
      }
    };

    document.addEventListener('submit', (e) => {
      if (!document.body || document.body.dataset.pgReadonly !== '1') return;
      const form = e.target;
      if (isAllowedFormInReadOnly(form)) return;
      e.preventDefault();
      e.stopPropagation();
      triggerReadOnlyNotice(form.getAttribute('data-pg-write-label') || 'la validation de ce formulaire');
    }, true);

    document.addEventListener('click', (e) => {
      if (!document.body || document.body.dataset.pgReadonly !== '1') return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      const writeBtn = target.closest('[data-pg-write="1"]');
      if (!writeBtn) return;
      if (writeBtn.closest('[data-pg-allow-readonly="1"], #pg-paywall-modal, #pg-guide-modal, #pg-support-modal')) return;
      e.preventDefault();
      e.stopPropagation();
      triggerReadOnlyNotice(writeBtn.getAttribute('data-pg-write-label') || 'cette opération d\'écriture');
    }, true);
  }

  /**
   * Active ou désactive le mode Lecture Seule (abonnement expiré : consultation et exports libres,
   * créations/modifications bloquées proprement avec lien de renouvellement).
   */
  function applyReadOnlyMode(userOrRole, roleOrUser) {
    if (typeof document === 'undefined' || !document.body) return false;
    if (!userOrRole && !roleOrUser) {
      readOnlyContext = null;
      if (document.body.dataset) delete document.body.dataset.pgReadonly;
      if (document.body.classList) document.body.classList.remove('pg-readonly-mode');
      return false;
    }
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    if (!user || !user.id) {
      readOnlyContext = null;
      if (document.body.dataset) delete document.body.dataset.pgReadonly;
      if (document.body.classList) document.body.classList.remove('pg-readonly-mode');
      return false;
    }
    const info = getStatusInfo(user, role);
    if (!info.isActive) {
      readOnlyContext = { user, role };
      if (document.body.dataset) document.body.dataset.pgReadonly = '1';
      if (document.body.classList) document.body.classList.add('pg-readonly-mode');
      bindReadOnlyGuardOnce();
      return true;
    }
    readOnlyContext = null;
    if (document.body.dataset) delete document.body.dataset.pgReadonly;
    if (document.body.classList) document.body.classList.remove('pg-readonly-mode');
    return false;
  }

  /**
   * Synchronise l'état d'abonnement avec Supabase `subscriptions` si disponible
   */
  async function syncWithSupabase(userOrRole, roleOrUser) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    if (!user || !user.id || !window.supabase) return getStatusInfo(user, role);
    if (!/^[0-9a-f-]{36}$/i.test(String(user.id))) return getStatusInfo(user, role);
    try {
      const { data: subs, error: subErr } = await window.supabase
        .from('subscriptions')
        .select('status, plan_id, plan_label, starts_at, created_at, expires_at, payment_reference, amount_fcfa')
        .eq('subscriber_id', user.id)
        .eq('subscriber_role', role || 'delegate')
        .in('status', ['active', 'trial'])
        .order('expires_at', { ascending: false })
        .limit(1);

      if (!subErr && subs && subs.length > 0) {
        const latest = subs[0];
        const expMs = new Date(latest.expires_at).getTime();
        saveLocalSubscription(user.id, role, {
          subscriberId: user.id,
          role: role || 'delegate',
          status: latest.status,
          planId: latest.plan_id,
          planLabel: latest.plan_label || latest.plan_id,
          startsAt: new Date(latest.starts_at || latest.created_at).getTime(),
          expiresAt: expMs,
          reference: latest.payment_reference,
          amount: latest.amount_fcfa
        });
      } else if (!subErr && Array.isArray(subs) && subs.length === 0) {
        // Si la base ne retourne aucun abonnement actif, invalider tout cache local potentiellement falsifié
        const existing = getLocalSubscription(user, role);
        if (existing && existing.status === 'active') {
          saveLocalSubscription(user.id, role, Object.assign({}, existing, { status: 'expired', expiresAt: Date.now() - 1000 }));
        }
      }
    } catch (e) { }
    return getStatusInfo(user, role);
  }

  /**
   * Affiche le badge d'abonnement dans le header ou conteneur dédié
   */
  function renderHeaderBadge(containerOrId, userOrRole, roleOrUser) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    const container = typeof containerOrId === 'string'
      ? document.getElementById(containerOrId)
      : containerOrId;
    if (!container) return;

    const info = getStatusInfo(user, role);
    let bg = 'rgba(16,185,129,0.16)';
    let border = 'rgba(16,185,129,0.45)';
    let color = '#34d399';
    let text = `Pro actif (${info.daysLeft} j)`;

    if (!info.isActive) {
      bg = 'rgba(239,68,68,0.18)';
      border = 'rgba(239,68,68,0.48)';
      color = '#fca5a5';
      text = 'Lecture seule · Renouveler';
    } else if (info.isTrial) {
      bg = 'rgba(251,191,36,0.16)';
      border = 'rgba(251,191,36,0.45)';
      color = '#fbbf24';
      text = `Essai Pro (${info.daysLeft} j)`;
    } else if (info.daysLeft <= 7) {
      bg = 'rgba(251,191,36,0.2)';
      border = 'rgba(251,191,36,0.5)';
      color = '#fbbf24';
      text = `Expire dans ${info.daysLeft} j`;
    }

    container.innerHTML = `
      <button type="button" class="pg-sub-header-btn" data-pg-allow-readonly="1" style="display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;background:${bg};border:1px solid ${border};color:${color};font-size:11.5px;font-weight:800;cursor:pointer;white-space:nowrap;transition:all 0.2s;" title="Gérer mon abonnement Pharma-Garde Pro (Échéance : ${esc(info.expiresFormatted)})">
        <span>${esc(text)}</span>
      </button>
    `;

    const btn = container.querySelector('.pg-sub-header-btn');
    if (btn) {
      btn.addEventListener('click', () => openPaywallModal(user, role));
    }
  }

  /**
   * Vérifie les rappels J-7, J-3, J-1, active le mode lecture seule si expiré
   * et affiche une bannière sobre non-intrusive
   */
  function checkAndShowReminders(userOrRole, roleOrUser, targetBannerContainerId) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    const info = getStatusInfo(user, role);
    applyReadOnlyMode(user, role);

    const container = targetBannerContainerId ? document.getElementById(targetBannerContainerId) : null;
    if (!info.reminderLevel) {
      if (container) container.innerHTML = '';
      return info;
    }

    if (container) {
      const isExpired = info.reminderLevel === 'EXPIRED';
      if (isExpired) {
        container.innerHTML = `
          <div class="pg-readonly-banner" data-pg-allow-readonly="1">
            <div>
              <div class="pg-readonly-banner__tag">Mode lecture seule</div>
              <div class="pg-readonly-banner__title">Abonnement Pro arrivé à échéance</div>
              <div class="pg-readonly-banner__desc">
                Vous conservez l'accès en consultation et l'export de vos données (PDF et CSV). Renouvelez votre abonnement par Orange Money ou MTN MoMo pour réactiver les créations et validations.
              </div>
            </div>
            <button type="button" class="btn btn--primary btn--sm" id="pg-sub-reminder-cta" data-pg-allow-readonly="1" style="background:linear-gradient(135deg,#fbbf24,#d97706);color:#0f172a;font-weight:800;border:none;white-space:nowrap;">
              Renouveler l'abonnement
            </button>
          </div>
        `;
      } else {
        container.innerHTML = `
          <div data-pg-allow-readonly="1" style="background:linear-gradient(135deg, rgba(245,158,11,0.14), rgba(217,119,6,0.06));border:1px solid rgba(251,191,36,0.38);border-radius:12px;padding:12px 16px;margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <div style="font-size:13px;font-weight:800;color:#fbbf24;">
                Rappel ${esc(info.reminderLevel)} : votre ${esc(info.planLabel)} expire dans ${info.daysLeft} jour(s)
              </div>
              <div style="font-size:11.5px;color:#cbd5e1;margin-top:2px;">
                Échéance le ${esc(info.expiresFormatted)}. Renouvelez sans perte de jours restants.
              </div>
            </div>
            <button type="button" class="btn btn--primary btn--sm" id="pg-sub-reminder-cta" data-pg-allow-readonly="1" style="background:linear-gradient(135deg,#fbbf24,#d97706);color:#0f172a;font-weight:800;border:none;white-space:nowrap;">
              Renouveler
            </button>
          </div>
        `;
      }
      const cta = container.querySelector('#pg-sub-reminder-cta');
      if (cta) cta.addEventListener('click', () => openPaywallModal(user, role));
    }

    return info;
  }

  /**
   * Gatekeeper écriture : exécute `onAllowed()` si l'abonnement est actif,
   * sinon conserve la lecture seule et ouvre la modale de renouvellement.
   */
  function enforcePaywall(userOrRole, roleOrUser, featureName, onAllowed) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    const info = getStatusInfo(user, role);
    if (info.isActive) {
      if (typeof onAllowed === 'function') onAllowed(info);
      return true;
    }
    applyReadOnlyMode(user, role);
    openPaywallModal(user, role, {
      blockedFeature: featureName || 'cette opération professionnelle',
      onSuccess: onAllowed
    });
    return false;
  }

  function guardWriteAction(userOrRole, roleOrUser, actionLabel, onAllowed) {
    return enforcePaywall(userOrRole, roleOrUser, actionLabel, onAllowed);
  }

  /**
   * Ouvre la modale d'abonnement / Paywall avec paiement Mobile Money (Orange Money & MTN MoMo)
   */
  function openPaywallModal(userOrRole, roleOrUser, options) {
    const { user, role } = normalizeUserAndRole(userOrRole, roleOrUser);
    const opts = options || {};
    const effectiveRole = role || 'delegate';
    const roleConfig = PLANS_BY_ROLE[effectiveRole] || PLANS_BY_ROLE.delegate;
    const info = getStatusInfo(user, effectiveRole);

    let existing = document.getElementById('pg-paywall-modal');
    if (existing) existing.remove();

    const defaultPlan = roleConfig.plans.find(p => p.recommended) || roleConfig.plans[0];
    const defaultPhone = (user && (user.phone || user.whatsapp)) ? String(user.phone || user.whatsapp).replace(/\D/g, '').replace(/^237/, '') : '';

    const modal = document.createElement('div');
    modal.id = 'pg-paywall-modal';
    modal.className = 'modal-overlay active';
    modal.style.zIndex = '9800';

    modal.innerHTML = `
      <div class="modal-content" style="max-width:560px;background:#0f172a;border:1px solid rgba(251,191,36,0.35);border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,0.75);">
        <div class="modal-header" style="background:linear-gradient(135deg,rgba(16,185,129,0.2),rgba(251,191,36,0.12));padding:16px 20px;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;align-items:flex-start;gap:12px;">
          <div>
            <div style="display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:rgba(251,191,36,0.18);color:#fbbf24;font-size:11px;font-weight:800;margin-bottom:6px;">
              PHARMA-GARDE PRO · CAMEROUN
            </div>
            <h3 style="font-size:17px;font-weight:900;color:#fff;margin:0;line-height:1.25;">${esc(roleConfig.title)}</h3>
            <p style="font-size:12px;color:#94a3b8;margin:4px 0 0;line-height:1.4;">${esc(roleConfig.subtitle)}</p>
          </div>
          <button type="button" id="pg-paywall-close" class="btn btn--icon" style="color:#94a3b8;flex-shrink:0;">✕</button>
        </div>

        <div class="modal-body" style="padding:18px 20px 28px;">
          ${opts.blockedFeature ? `
            <div style="background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.4);border-radius:10px;padding:10px 14px;margin-bottom:16px;font-size:12.5px;color:#fca5a5;">
              <strong>Mode lecture seule :</strong> vos données restent consultables et exportables. Renouvelez votre abonnement pour réactiver <em>${esc(opts.blockedFeature)}</em>.
            </div>
          ` : ''}

          <!-- État actuel -->
          <div style="display:flex;justify-content:space-between;align-items:center;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:12px 14px;margin-bottom:16px;flex-wrap:wrap;gap:8px;">
            <div>
              <div style="font-size:11px;color:#94a3b8;text-transform:uppercase;font-weight:700;">Statut actuel du compte</div>
              <div style="font-size:14px;font-weight:800;color:${info.isActive ? '#34d399' : '#fca5a5'};">
                ${info.isActive ? `${esc(info.planLabel)} (${info.daysLeft} jours restants)` : 'Abonnement expiré (mode lecture seule)'}
              </div>
              <div style="font-size:11.5px;color:#64748b;">Échéance : ${esc(info.expiresFormatted)}</div>
            </div>
            ${info.reference && !info.reference.startsWith('TRIAL_') ? `
              <button type="button" id="pg-sub-download-receipt" class="btn btn--secondary btn--sm" style="font-size:11.5px;">
                Télécharger reçu PDF
              </button>
            ` : ''}
          </div>

          <!-- Choix de la formule -->
          <div style="font-size:12px;font-weight:800;color:#fbbf24;text-transform:uppercase;margin-bottom:10px;">
            1. Choisissez votre formule d'abonnement
          </div>
          <div id="pg-plan-cards" style="display:grid;grid-template-columns:1fr;gap:10px;margin-bottom:18px;">
            ${roleConfig.plans.map(p => `
              <label class="pg-plan-option" data-plan="${p.id}" data-amount="${p.amount}" data-days="${p.days}" data-label="${esc(p.label)}" style="display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-radius:12px;border:2px solid ${p.id === defaultPlan.id ? '#10b981' : 'rgba(255,255,255,0.1)'};background:${p.id === defaultPlan.id ? 'rgba(16,185,129,0.12)' : 'rgba(255,255,255,0.03)'};cursor:pointer;transition:all 0.2s;">
                <div style="display:flex;align-items:center;gap:10px;">
                  <input type="radio" name="pg_sub_plan" value="${p.id}" ${p.id === defaultPlan.id ? 'checked' : ''} style="accent-color:#10b981;width:18px;height:18px;">
                  <div>
                    <div style="font-size:14px;font-weight:800;color:#fff;display:flex;align-items:center;gap:8px;">
                      <span>${esc(p.label)}</span>
                      <span style="font-size:10.5px;padding:2px 8px;border-radius:999px;background:rgba(251,191,36,0.2);color:#fbbf24;font-weight:800;">${esc(p.badge)}</span>
                    </div>
                    <div style="font-size:11.5px;color:#94a3b8;margin-top:2px;">Revient à ${esc(p.perMonth)}</div>
                  </div>
                </div>
                <div style="text-align:right;">
                  <div style="font-size:16px;font-weight:900;color:#34d399;">${p.amount.toLocaleString('fr-FR')} FCFA</div>
                </div>
              </label>
            `).join('')}
          </div>

          <!-- Moyen de paiement Mobile Money -->
          <div style="font-size:12px;font-weight:800;color:#fbbf24;text-transform:uppercase;margin-bottom:6px;">
            2. Paiement Mobile Money Direct (NotchPay Sécurisé)
          </div>
          <div style="font-size:11.5px;color:#94a3b8;margin-bottom:10px;padding:8px 11px;border-radius:10px;background:rgba(16,185,129,0.08);border:1px solid rgba(52,211,153,0.28);">
            Votre abonnement (mensuel ou annuel) est encaissé <strong>directement sur le compte officiel NotchPay Pharma-Garde</strong> et active votre compte automatiquement dès confirmation Mobile Money.
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
            <button type="button" class="pg-op-btn active" data-op="om" style="min-height:44px;padding:10px 12px;border-radius:11px;border:2px solid #f97316;background:rgba(249,115,22,0.16);color:#fff;font-weight:800;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;">
              <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#f97316;"></span>
              <span>Orange Money</span>
            </button>
            <button type="button" class="pg-op-btn" data-op="momo" style="min-height:44px;padding:10px 12px;border-radius:11px;border:2px solid rgba(148,163,184,0.24);background:rgba(15,29,44,0.75);color:#fff;font-weight:800;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;">
              <span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#eab308;"></span>
              <span>MTN MoMo</span>
            </button>
          </div>

          <div class="form-group" style="margin-bottom:14px;">
            <label class="form-label" style="font-size:12px;color:#cbd5e1;">Numéro Mobile Money (+237)</label>
            <input type="tel" id="pg-sub-phone" class="form-input" value="${esc(defaultPhone)}" placeholder="Ex: 699 00 11 22" maxlength="14" style="font-size:15px;font-weight:700;">
          </div>

          <div id="pg-sub-feedback" style="display:none;padding:12px;border-radius:10px;margin-bottom:14px;font-size:12.5px;line-height:1.45;"></div>

          <button type="button" id="pg-sub-pay-btn" class="btn btn--primary btn--block btn--lg" style="font-weight:900;">
            Payer ${defaultPlan.amount.toLocaleString('fr-FR')} FCFA via NotchPay et activer
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    let selectedPlan = defaultPlan;
    let selectedOp = 'om';
    let pendingNotchCheck = null;
    let isModalClosed = false;

    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const closeModal = () => { isModalClosed = true; modal.remove(); };
    const closeBtn = modal.querySelector('#pg-paywall-close');
    if (closeBtn) {
      closeBtn.setAttribute('aria-label', 'Fermer');
      closeBtn.addEventListener('click', closeModal);
    }
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    const escHandler = (e) => { if (e.key === 'Escape') { document.removeEventListener('keydown', escHandler); closeModal(); } };
    document.addEventListener('keydown', escHandler);

    const payBtn = modal.querySelector('#pg-sub-pay-btn');
    const feedbackEl = modal.querySelector('#pg-sub-feedback');

    // Sélection de plan
    modal.querySelectorAll('.pg-plan-option').forEach(card => {
      card.addEventListener('click', () => {
        const pid = card.getAttribute('data-plan');
        selectedPlan = roleConfig.plans.find(p => p.id === pid) || defaultPlan;
        pendingNotchCheck = null;
        modal.querySelectorAll('.pg-plan-option').forEach(c => {
          const active = c.getAttribute('data-plan') === pid;
          c.style.borderColor = active ? '#10b981' : 'rgba(255,255,255,0.1)';
          c.style.background = active ? 'rgba(16,185,129,0.12)' : 'rgba(255,255,255,0.03)';
          const r = c.querySelector('input[type="radio"]');
          if (r) r.checked = active;
        });
        payBtn.textContent = `Payer ${selectedPlan.amount.toLocaleString('fr-FR')} FCFA via NotchPay et activer`;
      });
    });

    // Sélection d'opérateur
    modal.querySelectorAll('.pg-op-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedOp = btn.getAttribute('data-op') || 'om';
        pendingNotchCheck = null;
        modal.querySelectorAll('.pg-op-btn').forEach(b => {
          const active = b.getAttribute('data-op') === selectedOp;
          const color = selectedOp === 'om' ? '#f97316' : '#eab308';
          b.style.borderColor = active ? color : 'rgba(148,163,184,0.24)';
          b.style.background = active ? (selectedOp === 'om' ? 'rgba(249,115,22,0.16)' : 'rgba(234,179,8,0.16)') : 'rgba(15,29,44,0.75)';
        });
      });
    });

    // Téléchargement reçu PDF
    const receiptBtn = modal.querySelector('#pg-sub-download-receipt');
    if (receiptBtn) {
      receiptBtn.addEventListener('click', () => downloadSubscriptionReceipt(user, effectiveRole, info));
    }

    // Soumission du paiement
    payBtn.addEventListener('click', async () => {
      const rawPhone = (modal.querySelector('#pg-sub-phone').value || '').replace(/\D/g, '').replace(/^237/, '');
      if (!/^[26]\d{8}$/.test(rawPhone)) {
        feedbackEl.style.display = 'block';
        feedbackEl.style.background = 'rgba(239,68,68,0.15)';
        feedbackEl.style.color = '#fca5a5';
        feedbackEl.textContent = 'Veuillez saisir un numéro Mobile Money camerounais valide à 9 chiffres.';
        return;
      }

      payBtn.disabled = true;
      payBtn.textContent = 'Connexion NotchPay Pharma-Garde...';
      feedbackEl.style.display = 'block';
      feedbackEl.style.background = 'rgba(59,130,246,0.15)';
      feedbackEl.style.color = '#93c5fd';
      feedbackEl.textContent = 'Initialisation de l\'encaissement sécurisé sur le compte NotchPay Pharma-Garde...';

      const activateConfirmedSub = (confirmedRef) => {
        if (!user || !user.id) return;
        const currentInfo = getStatusInfo(user, effectiveRole);
        const baseTime = currentInfo.isActive ? new Date(currentInfo.expiresAt).getTime() : Date.now();
        const newExpMs = baseTime + selectedPlan.days * 24 * 60 * 60 * 1000;

        const newSub = {
          subscriberId: String(user.id),
          role: effectiveRole,
          status: 'active',
          planId: selectedPlan.id,
          planLabel: selectedPlan.label,
          startsAt: Date.now(),
          expiresAt: newExpMs,
          reference: confirmedRef,
          amount: selectedPlan.amount,
          phone: rawPhone,
          method: selectedOp,
          merchant: 'NotchPay Pharma-Garde'
        };

        saveLocalSubscription(String(user.id), effectiveRole, newSub);
        applyReadOnlyMode(user, effectiveRole);
        document.querySelectorAll('.pg-readonly-banner').forEach((b) => b.remove());

        feedbackEl.style.background = 'rgba(16,185,129,0.2)';
        feedbackEl.style.color = '#6ee7b7';
        feedbackEl.innerHTML = `<strong>Paiement NotchPay confirmé. Abonnement ${esc(selectedPlan.label)} activé.</strong><br>Nouvelle échéance : ${new Date(newExpMs).toLocaleDateString('fr-FR')}.`;

        document.querySelectorAll('[data-pg-sub-badge]').forEach(el => {
          renderHeaderBadge(el, user, effectiveRole);
        });

        setTimeout(() => {
          modal.remove();
          if (typeof opts.onSuccess === 'function') opts.onSuccess(getStatusInfo(user, effectiveRole));
        }, 1200);
      };

      try {
        if (!window.supabase || !window.supabase.functions) {
          throw new Error('Passerelle NotchPay indisponible hors-ligne. Vérifiez votre connexion Internet.');
        }

        // Si une transaction NotchPay est déjà en attente de validation PIN, vérifier son statut sans recréer de débit
        if (pendingNotchCheck) {
          payBtn.textContent = 'Vérification NotchPay...';
          const { data: stCheck, error: stErr } = await window.supabase.functions.invoke('subscription-payment', {
            body: {
              action: 'status',
              reference: pendingNotchCheck.notchRef
            }
          });
          if (stErr) throw new Error(await extractEdgeError(stErr, stCheck, 'Impossible de vérifier la transaction NotchPay.'));
          if (stCheck && stCheck.status === 'SUCCESSFUL') {
            const refOk = pendingNotchCheck.internalRef;
            pendingNotchCheck = null;
            activateConfirmedSub(refOk);
            return;
          }
          if (stCheck && stCheck.status === 'FAILED') {
            pendingNotchCheck = null;
            payBtn.disabled = false;
            payBtn.textContent = `Réessayer (${selectedPlan.amount.toLocaleString('fr-FR')} FCFA via NotchPay)`;
            feedbackEl.style.background = 'rgba(239,68,68,0.18)';
            feedbackEl.style.color = '#fca5a5';
            feedbackEl.textContent = 'Paiement refusé ou expiré côté NotchPay. Vous pouvez réessayer.';
            return;
          }
          payBtn.disabled = false;
          payBtn.textContent = 'Revérifier mon paiement NotchPay';
          feedbackEl.style.background = 'rgba(245,158,11,0.16)';
          feedbackEl.style.color = '#fde68a';
          feedbackEl.textContent = 'Transaction toujours en attente sur NotchPay. Validez votre code PIN sur votre téléphone puis recliquez.';
          return;
        }

        if (!user || !user.id) {
          throw new Error('Compte professionnel non authentifié. Veuillez vous reconnecter avant de payer.');
        }

        const { data, error } = await window.supabase.functions.invoke('subscription-payment', {
          body: {
            action: 'collect',
            subscriber_id: user.id,
            subscriber_role: effectiveRole,
            subscriber_name: (user && (user.name || user.full_name || user.company_name || user.last_name)) || 'Professionnel',
            subscriber_email: (user && user.email) || 'pro@pharmagarde.cm',
            plan_id: selectedPlan.id,
            phone: rawPhone,
            method: selectedOp
          }
        });

        if (error) {
          throw new Error(await extractEdgeError(error, data, 'Erreur de communication avec le serveur de paiement NotchPay.'));
        }
        if (!data || !data.success || !data.reference) {
          throw new Error((data && data.error) || 'Impossible d\'initialiser le paiement NotchPay.');
        }

        const notchRef = data.reference;
        const internalRef = data.internal_reference || notchRef;

        if (data.authorization_url && data.direct_charge === false) {
          feedbackEl.innerHTML = `
            <div style="margin-bottom:8px;"><strong>Finalisez votre paiement sécurisé sur NotchPay :</strong></div>
            <a href="${esc(data.authorization_url)}" target="_blank" rel="noopener" class="btn btn--primary btn--sm btn--block" style="margin-bottom:8px;">
              Ouvrir la page sécurisée NotchPay (${selectedPlan.amount.toLocaleString('fr-FR')} FCFA)
            </a>
            <div style="font-size:11.5px;color:#cbd5e1;">Vérification automatique en cours dès validation...</div>
          `;
          try { window.open(data.authorization_url, '_blank', 'noopener'); } catch (e) { }
        } else {
          feedbackEl.textContent = data.message || 'Demande USSD NotchPay envoyée. Confirmez avec votre code PIN Mobile Money.';
        }

        // Polling strict jusqu'à confirmation réelle NotchPay (interrompu si la modale est fermée)
        let confirmed = false;
        for (let i = 0; i < 20; i++) {
          if (isModalClosed) return;
          await new Promise(r => setTimeout(r, 3000));
          if (isModalClosed) return;
          const { data: stData, error: stErr } = await window.supabase.functions.invoke('subscription-payment', {
            body: { action: 'status', reference: notchRef }
          });
          if (stErr) continue;
          if (stData && stData.status === 'SUCCESSFUL') {
            confirmed = true;
            break;
          }
          if (stData && stData.status === 'FAILED') {
            throw new Error('Le paiement Mobile Money NotchPay a été annulé ou refusé.');
          }
        }
        if (isModalClosed) return;

        if (confirmed) {
          pendingNotchCheck = null;
          activateConfirmedSub(internalRef);
          return;
        }

        // Si le client n'a pas encore validé son code PIN au bout de 60s : proposer un bouton de vérification directe sans double débit
        pendingNotchCheck = { notchRef, internalRef };
        payBtn.disabled = false;
        payBtn.textContent = 'J\'ai validé sur mon téléphone — Vérifier NotchPay';
        feedbackEl.style.background = 'rgba(245,158,11,0.16)';
        feedbackEl.style.color = '#fde68a';
        feedbackEl.innerHTML = `<strong>Paiement en attente de validation PIN</strong> (Réf. <code>${esc(notchRef)}</code>). Validez sur votre téléphone puis cliquez sur le bouton ci-dessous pour activer immédiatement.`;
      } catch (err) {
        payBtn.disabled = false;
        payBtn.textContent = `Réessayer (${selectedPlan.amount.toLocaleString('fr-FR')} FCFA via NotchPay)`;
        feedbackEl.style.background = 'rgba(239,68,68,0.18)';
        feedbackEl.style.color = '#fca5a5';
        feedbackEl.textContent = err.message || 'Erreur lors de la validation du paiement NotchPay.';
      }
    });
  }

  /**
   * Génère et télécharge un reçu d'abonnement PDF via PGReports
   */
  function downloadSubscriptionReceipt(user, role, info) {
    if (!window.PGReports) return;
    const entityName = (user && (user.company_name || user.name || ((user.first_name || '') + ' ' + (user.last_name || '')).trim())) || 'Professionnel Pharma-Garde';
    const rolePlans = (PLANS_BY_ROLE[role] && PLANS_BY_ROLE[role].plans) || [];
    const matchedPlan = rolePlans.find(p => p.id === info.planId) || rolePlans[0];
    const resolvedAmount = Number(info.amount) > 0 ? Number(info.amount) : (matchedPlan ? Number(matchedPlan.amount) : 0);
    const statusLabel = info.isTrial
      ? 'PÉRIODE D\'ESSAI'
      : (info.isActive ? 'ACTIF (SYNCHRONISÉ)' : 'EXPIRÉ');
    window.PGReports.exportPDF({
      filename: `Justificatif_Abonnement_PharmaGarde_${info.reference || Date.now()}.pdf`,
      title: 'JUSTIFICATIF RÉCAPITULATIF D\'ABONNEMENT',
      subtitle: 'Licence & Accès Plateforme Santé Pharma-Garde Cameroun',
      entityName,
      entityCode: info.reference || 'SUB-PRO',
      periodLabel: `Valide jusqu'au ${info.expiresFormatted}`,
      kpis: [
        { label: 'Formule souscrite', value: info.planLabel },
        { label: 'Montant déclaré', value: (!info.isTrial && resolvedAmount > 0) ? `${resolvedAmount.toLocaleString('fr-FR')} FCFA` : 'Essai gratuit' },
        { label: 'Statut', value: statusLabel },
        { label: 'Jours restants', value: `${info.daysLeft} jours` }
      ],
      tables: [
        {
          title: 'Détails de la Transaction',
          headers: ['Référence', 'Titulaire', 'Profil', 'Formule', 'Échéance'],
          rows: [[
            info.reference || 'SUB-ACTIF',
            entityName,
            role.toUpperCase(),
            info.planLabel,
            info.expiresFormatted
          ]]
        }
      ]
    });
  }

  let reminderBroadcastChannel = null;

  function unsubscribeReminders() {
    applyReadOnlyMode(null);
    if (reminderBroadcastChannel) {
      try {
        if (window.supabase && typeof window.supabase.removeChannel === 'function') {
          window.supabase.removeChannel(reminderBroadcastChannel);
        }
      } catch (e) { }
      reminderBroadcastChannel = null;
    }
  }

  /**
   * Écoute le canal Broadcast serveur `pg_sub_alerts_<userId>` émis par
   * l'Edge Function `subscription-reminders` (rappels J-7 / J-3 / J-1 / Expiration).
   */
  function subscribeToReminders(user, role, bannerId) {
    if (!user || !user.id || !window.supabase || typeof window.supabase.channel !== 'function') return null;
    unsubscribeReminders();
    const channelName = 'pg_sub_alerts_' + String(user.id);
    try {
      reminderBroadcastChannel = window.supabase
        .channel(channelName)
        .on('broadcast', { event: 'subscription_reminder' }, async (payload) => {
          const data = (payload && payload.payload) || {};
          await syncWithSupabase(user, role).catch(() => { });
          if (bannerId) checkAndShowReminders(user, role, bannerId);
          else applyReadOnlyMode(user, role);
          const msg = data.message || `Rappel abonnement Pharma-Garde (${data.stage || 'échéance proche'}).`;
          if (window.PGNotify && typeof window.PGNotify.alert === 'function') {
            window.PGNotify.alert('Rappel Abonnement Pro', {
              body: msg,
              tag: 'pg_sub_rem_' + (data.stage || 'alert'),
              force: true,
              critical: data.stage === 'expired' || data.stage === 'j1'
            });
          } else if (window.PG && typeof window.PG.toast === 'function') {
            window.PG.toast(msg, 'warning');
          }
        })
        .subscribe();
    } catch (e) { }
    return reminderBroadcastChannel;
  }

  window.PGSubscription = {
    PLANS_BY_ROLE,
    getStatusInfo,
    isReadOnly,
    applyReadOnlyMode,
    guardWriteAction,
    syncWithSupabase,
    renderHeaderBadge,
    checkAndShowReminders,
    subscribeToReminders,
    unsubscribeReminders,
    enforcePaywall,
    openPaywallModal,
    downloadSubscriptionReceipt
  };
})(window);

