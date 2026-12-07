/**
 * Pharma-Garde v34.0 — Module UX Sobre, Charte Zéro Bruit & Guide par Espace
 * ──────────────────────────────────────────────────────────────────────────
 * 1. Charte éditoriale sobre (« zéro émoji / zéro ! ») appliquée à tous les
 *    toasts, bannières et notifications des 6 espaces via `PGUx.cleanMessage()`.
 * 2. Guide de démarrage contextuel (`? Guide`) adapté à chaque espace métier
 *    (Patient, Officine, Médecin, Laboratoire/Hôpital, Délégué, Grossiste)
 *    avec navigation retour sobre et zéro gestionnaire inline.
 *
 * Expose : window.PGUx
 */
(function (window) {
  'use strict';

  // Retire les émojis pictographiques, dingbats, sélecteurs de variation et ZWJ
  // tout en conservant intacts accents, chiffres, devises (FCFA), unités (°C, %) et ponctuation utile.
  const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{2B00}-\u{2BFF}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu;

  function esc(s) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') {
      return window.PGNetwork.escapeHtml(s);
    }
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /**
   * Applique la charte éditoriale sobre : zéro émoji, zéro point d'exclamation,
   * espacement normalisé et ponctuation propre.
   */
  function cleanMessage(input) {
    if (input == null) return '';
    let s = String(input);
    // 1. Retrait des symboles/émojis décoratifs
    s = s.replace(EMOJI_RE, '');
    // 2. Retrait des points d'exclamation (sans casser ? / . / : ni les ellipses ...)
    s = s.replace(/([.?:,;])\s*!+/g, '$1');
    s = s.replace(/\s*!+/g, '.');
    // 3. Nettoyage des espaces et séparateurs orphelins en début de chaîne
    s = s.replace(/\s+([.,;])/g, '$1');
    s = s.replace(/[ \t]{2,}/g, ' ');
    s = s.replace(/^[\s·•\-—:]+/, '');
    s = s.replace(/\s+\n/g, '\n').replace(/\n\s+/g, '\n');
    return s.trim();
  }

  const SPACES_GUIDE = {
    patient: {
      spaceLabel: 'Espace Patient et Visiteur',
      summary: 'Trouvez rapidement une pharmacie ouverte ou de garde, un laboratoire ou un hôpital autour de votre position, et gérez votre dossier médical personnel.',
      steps: [
        {
          title: 'Localiser votre zone',
          detail: 'Activez le GPS ou choisissez votre ville et votre quartier parmi les 58 départements du Cameroun. Utilisez les filtres Pharmacies, Labos et Hôpitaux sur la carte.'
        },
        {
          title: 'Rechercher vos médicaments',
          detail: 'Saisissez une liste ou photographiez votre ordonnance (OCR local). Le Pass 24 h (100 FCFA) permet d\'interroger les officines proches et de réserver vos produits.'
        },
        {
          title: 'Consulter un médecin ou réserver un examen',
          detail: 'Accédez aux médecins inscrits à l\'ONMC (téléconsultation 48 h et ordonnance sécurisée ORD) ainsi qu\'aux laboratoires et hôpitaux proches.'
        },
        {
          title: 'Suivre votre Carnet Médical (DMP)',
          detail: 'Retrouvez vos ordonnances, comptes-rendus d\'analyses et rappels de prises dans votre coffre protégé par code PIN.'
        }
      ],
      backHref: null,
      backLabel: 'Changer d\'espace'
    },
    pharmacy: {
      spaceLabel: 'Espace Officine et ERP Pharmacie',
      summary: 'Gérez en un seul endroit les demandes patients, le planning de garde, la caisse comptoir FEFO, le registre stupéfiants et le réapprovisionnement grossistes.',
      steps: [
        {
          title: 'Déclarer l\'état d\'ouverture et les gardes',
          detail: 'Mettez à jour votre statut (Ouvert, De garde, Fermé) et votre planning de garde. Les patients de votre zone voient votre statut en temps réel.'
        },
        {
          title: 'Connecter votre stock (mode manuel ou PUSH HTTPS)',
          detail: 'Importez votre catalogue ou générez une clé connecteur dans l\'onglet Stock afin que votre logiciel de caisse synchronise vos disponibilités toutes les 10 minutes.'
        },
        {
          title: 'Encaisser au comptoir (ERP) et tracer les lots',
          detail: 'Utilisez l\'espace ERP pour les ventes POS, le déstockage FEFO par lot, le tiers-payant (CNPS et mutuelles), l\'ordonnancier réglementaire et la clôture Z.'
        },
        {
          title: 'Réapprovisionner auprès des grossistes',
          detail: 'Consultez les suggestions de réapprovisionnement, passez vos commandes B2B et contre-signez vos bons de livraison (BL).'
        }
      ],
      backHref: 'index.html',
      backLabel: 'Retour à l\'accueil'
    },
    doctor: {
      spaceLabel: 'Espace Médecin (ONMC) et DPI',
      summary: 'Réalisez vos téléconsultations 48 h (audio/vidéo intégrée), tenez le dossier patient longitudinal (SOAP) et émettez des ordonnances et certificats signés.',
      steps: [
        {
          title: 'Compléter votre profil et votre disponibilité',
          detail: 'Vérifiez votre numéro ONMC, votre signature numérique et vos créneaux de consultation anti-conflit.'
        },
        {
          title: 'Gérer les consultations et la salle vidéo',
          detail: 'Ouvrez les sessions patients payées, échangez via la messagerie sécurisée ou lancez la téléconsultation audio/vidéo intégrée.'
        },
        {
          title: 'Rédiger le dossier DPI (SOAP) et prescrire',
          detail: 'Enregistrez constantes, antécédents et notes SOAP. Émettez des ordonnances ORD traçables en officine, des bons d\'examens EXM et des certificats PDF signés.'
        },
        {
          title: 'Suivre vos honoraires',
          detail: 'Consultez l\'historique de vos consultations et les reversements Mobile Money (Orange Money et MTN MoMo).'
        }
      ],
      backHref: 'index.html',
      backLabel: 'Retour à l\'accueil'
    },
    facility: {
      spaceLabel: 'Espace Laboratoire (SIL) et Hôpital / Clinique (Mini-SIH)',
      summary: 'Pilotez le circuit analytique complet (prélèvements, étiquettes Code-39, double validation N1/N2, facturation) et l\'hospitalisation (tri P1 à P4, lits, DPI, PUI, quitus).',
      steps: [
        {
          title: 'Publier vos examens et services',
          detail: 'Renseignez votre catalogue d\'analyses ou vos services hospitaliers, vos horaires et votre localisation exacte pour les patients.'
        },
        {
          title: 'Traiter les prélèvements et résultats (SIL)',
          detail: 'Enregistrez les échantillons, imprimez les étiquettes Code-39 locales, effectuez la double validation technicien puis biologiste et publiez directement vers le DMP patient.'
        },
        {
          title: 'Piloter les admissions et lits (Mini-SIH)',
          detail: 'Suivez les urgences (tri P1 à P4), l\'occupation des lits en temps réel, les constantes vitales, la pharmacie interne (PUI) et le compte-rendu d\'hospitalisation (CRH).'
        },
        {
          title: 'Connecter votre automate ou facturer',
          detail: 'Utilisez la facturation avec tiers-payant et quitus de sortie, ou raccordez votre SIL/SIH via la clé webhook sécurisée.'
        }
      ],
      backHref: 'index.html',
      backLabel: 'Retour à l\'accueil'
    },
    delegate: {
      spaceLabel: 'Espace Délégué Médical',
      summary: 'Planifiez vos visites officines, répondez aux alertes de rupture signalées par les pharmacies et suivez vos promotions laboratoires.',
      steps: [
        {
          title: 'Sélectionner votre secteur et vos laboratoires',
          detail: 'Renseignez les laboratoires que vous représentez et votre ville d\'intervention sur le territoire camerounais.'
        },
        {
          title: 'Suivre les alertes ruptures en temps réel',
          detail: 'Recevez instantanément les besoins urgents publiés par les officines de votre zone et proposez un approvisionnement.'
        },
        {
          title: 'Planifier et tracer vos visites',
          detail: 'Enregistrez vos rendez-vous en pharmacie, vos comptes-rendus de visite et vos promotions commerciales.'
        },
        {
          title: 'Exporter vos rapports d\'activité',
          detail: 'Téléchargez vos bilans mensuels au format PDF ou CSV à tout moment, y compris en mode consultation.'
        }
      ],
      backHref: 'index.html',
      backLabel: 'Retour à l\'accueil'
    },
    wholesaler: {
      spaceLabel: 'Espace Grossiste-Répartiteur B2B',
      summary: 'Publiez votre catalogue professionnel, recevez les commandes officielles des pharmacies et suivez vos livraisons et bons signés.',
      steps: [
        {
          title: 'Maintenir votre catalogue B2B à jour',
          detail: 'Importez ou mettez à jour vos références, prix officiels, disponibilités et lots à date courte.'
        },
        {
          title: 'Traiter les commandes officines',
          detail: 'Validez les commandes entrantes, ajustez les statuts de préparation et échangez directement avec le pharmacien sur le fil de commande.'
        },
        {
          title: 'Suivre les livraisons et signatures BL',
          detail: 'Émettez vos bons de livraison et enregistrez la contre-signature numérique à la réception en officine.'
        },
        {
          title: 'Diffuser vos arrivages et analyser le CA',
          detail: 'Informez les pharmacies et délégués de vos réapprovisionnements critiques et exportez vos indicateurs B2B.'
        }
      ],
      backHref: 'index.html',
      backLabel: 'Retour à l\'accueil'
    }
  };

  function detectSpace() {
    try {
      const explicit = document.body && document.body.getAttribute('data-pg-space');
      if (explicit && SPACES_GUIDE[explicit]) return explicit;
      const p = String((window.location && window.location.pathname) || '').toLowerCase();
      if (p.includes('pharmacien')) return 'pharmacy';
      if (p.includes('medecin')) return 'doctor';
      if (p.includes('etablissement')) return 'facility';
      if (p.includes('delegue')) return 'delegate';
      if (p.includes('grossiste')) return 'wholesaler';
    } catch (e) {}
    return 'patient';
  }

  let activeEscHandler = null;

  function closeGuide() {
    const existing = document.getElementById('pg-guide-modal');
    if (existing) existing.remove();
    if (activeEscHandler) {
      document.removeEventListener('keydown', activeEscHandler);
      activeEscHandler = null;
    }
  }

  function openGuide(spaceKey) {
    const key = (spaceKey && SPACES_GUIDE[spaceKey]) ? spaceKey : detectSpace();
    const cfg = SPACES_GUIDE[key] || SPACES_GUIDE.patient;
    closeGuide();

    const modal = document.createElement('div');
    modal.id = 'pg-guide-modal';
    modal.className = 'modal-overlay active pg-guide-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'pg-guide-title');
    modal.setAttribute('data-pg-allow-readonly', '1');

    const stepsHtml = cfg.steps.map((st, idx) => `
      <li class="pg-guide-step">
        <span class="pg-guide-step__num">${idx + 1}</span>
        <div class="pg-guide-step__body">
          <div class="pg-guide-step__title">${esc(st.title)}</div>
          <div class="pg-guide-step__detail">${esc(st.detail)}</div>
        </div>
      </li>
    `).join('');

    modal.innerHTML = `
      <div class="modal-content pg-guide-dialog">
        <div class="pg-guide-header">
          <div>
            <div class="pg-guide-eyebrow">Guide de démarrage</div>
            <h3 id="pg-guide-title" class="pg-guide-title">${esc(cfg.spaceLabel)}</h3>
          </div>
          <button type="button" class="btn btn--icon pg-guide-close" data-pgux-close-guide="1" aria-label="Fermer le guide">✕</button>
        </div>
        <div class="pg-guide-body">
          <p class="pg-guide-summary">${esc(cfg.summary)}</p>
          <ol class="pg-guide-list">${stepsHtml}</ol>
        </div>
        <div class="pg-guide-footer">
          ${cfg.backHref ? `<a href="${esc(cfg.backHref)}" class="btn btn--ghost btn--sm">← ${esc(cfg.backLabel)}</a>` : '<span></span>'}
          <div style="display:flex;gap:8px;align-items:center;">
            <button type="button" class="btn btn--secondary btn--sm" data-pgux-open-support="1" data-pg-role="${esc(key)}">Contacter le support</button>
            <button type="button" class="btn btn--primary btn--sm" data-pgux-close-guide="1">Compris</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    activeEscHandler = (e) => {
      if (e.key === 'Escape') closeGuide();
    };
    document.addEventListener('keydown', activeEscHandler);
  }

  function bindGlobalDelegation() {
    if (typeof document === 'undefined' || document._pgUxBound) return;
    document._pgUxBound = true;

    document.addEventListener('click', (e) => {
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;

      const openBtn = target.closest('[data-pgux-open-guide]');
      if (openBtn) {
        e.preventDefault();
        const explicitSpace = openBtn.getAttribute('data-pgux-open-guide');
        openGuide(explicitSpace && explicitSpace !== '1' ? explicitSpace : detectSpace());
        return;
      }

      if (target.closest('[data-pgux-close-guide]') || target.id === 'pg-guide-modal') {
        e.preventDefault();
        closeGuide();
        return;
      }

      const supBtn = target.closest('[data-pgux-open-support]');
      if (supBtn) {
        e.preventDefault();
        const role = supBtn.getAttribute('data-pg-role') || detectSpace();
        closeGuide();
        if (window.PGMessaging && typeof window.PGMessaging.openSupportTicketModal === 'function') {
          window.PGMessaging.openSupportTicketModal({ role });
        } else {
          const fallbackBtn = document.querySelector('[data-pg-open-ticket]');
          if (fallbackBtn) fallbackBtn.click();
        }
      }
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bindGlobalDelegation, { once: true });
    } else {
      bindGlobalDelegation();
    }
  }

  window.PGUx = {
    cleanMessage,
    detectSpace,
    openGuide,
    closeGuide,
    SPACES_GUIDE
  };
})(window);
