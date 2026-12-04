/**
 * Pharma-Garde v26.0 — Espace Grossiste : Campagnes B2B, Arrivages & Ruptures Réelles
 * • Zéro campagne / alerte fictive (`DEFAULT_CAMPAIGNS` & `DEFAULT_RUPTURE_ALERTS` supprimés)
 * • Toutes les campagnes (publication, alerte délégués seuils bas, suppression) persistées sur Supabase
 * • Correction `alert_threshold` (au lieu de `min_threshold`) sur `notifyDelegatesLowStock`
 * • 100 % délégation `data-gcamp-action` (zéro onclick inline), liens WhatsApp/Tel réels sur ruptures
 * Expose : window.GrossisteCampaigns
 */
(function (window) {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  let campaigns = [];
  let ruptureAlerts = [];
  let delegatedBound = false;
  let isSavingCampaign = false;

  function esc(v) {
    if (window.PGNetwork && typeof window.PGNetwork.escapeHtml === 'function') {
      return window.PGNetwork.escapeHtml(v);
    }
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function sanitizePhoneDigits(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('00237')) d = d.slice(5);
    else if (d.startsWith('237') && d.length > 9) d = d.slice(3);
    return d.slice(0, 9);
  }

  function normalizeCampaign(c) {
    if (!c) return c;
    c.offer_type = c.offer_type || 'arrivage';
    c.campaign_type = c.campaign_type || (c.offer_type === 'arrivage' ? 'arrival' : (c.offer_type === 'remise' || c.offer_type === 'gratuites' ? 'promo' : 'tension'));
    c.offer_details = c.offer_details || c.description || '';
    c.description = c.description || c.offer_details || '';
    return c;
  }

  function getActiveWholesaler(explicitWs) {
    return explicitWs || (window.GrossisteApp && window.GrossisteApp.getCurrentWholesaler ? window.GrossisteApp.getCurrentWholesaler() : null);
  }

  function resetState() {
    campaigns = [];
    ruptureAlerts = [];
    const cEl = document.getElementById('grossiste-campaigns-list');
    if (cEl) cEl.innerHTML = '';
    const aEl = document.getElementById('grossiste-rupture-alerts-list');
    if (aEl) aEl.innerHTML = '';
  }

  async function syncWithSupabase(wholesalerId) {
    if (!window.supabase) {
      campaigns = [];
      ruptureAlerts = [];
      return campaigns;
    }
    try {
      let campQuery = window.supabase
        .from('wholesaler_campaigns')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(80);

      if (wholesalerId && UUID_RE.test(String(wholesalerId))) {
        campQuery = campQuery.eq('wholesaler_id', wholesalerId);
      } else {
        campQuery = campQuery.eq('is_active', true);
      }

      const [campRes, alertRes] = await Promise.all([
        campQuery,
        window.supabase
          .from('stock_alerts')
          .select('id, product_name, urgency, message, pharmacy_id, pharmacy_lat, pharmacy_lng, created_at, pharmacy:pharmacy_id(id, name, phone, city, quarter, address, lat, lng)')
          .eq('is_resolved', false)
          .order('created_at', { ascending: false })
          .limit(30)
      ]);

      campaigns = (!campRes.error && Array.isArray(campRes.data))
        ? campRes.data.map(normalizeCampaign)
        : [];

      if (alertRes.error) {
        console.warn('[GrossisteCampaigns] stock_alerts query error:', alertRes.error.message);
      }
      ruptureAlerts = (!alertRes.error && Array.isArray(alertRes.data))
        ? alertRes.data.map((a) => {
            const ph = a.pharmacy || {};
            return {
              id: a.id,
              pharmacy_id: ph.id || a.pharmacy_id || '',
              pharmacy_name: ph.name || 'Pharmacie',
              pharmacy_city: ph.city || 'Cameroun',
              pharmacy_phone: ph.phone || '',
              pharmacy_address: ph.address || ph.quarter || '',
              pharmacy_lat: Number(ph.lat || a.pharmacy_lat || 0) || null,
              pharmacy_lng: Number(ph.lng || a.pharmacy_lng || 0) || null,
              product_name: a.product_name || 'Produit',
              urgency: a.urgency || 'urgent',
              message: a.message || 'Rupture de stock signalée par l\'officine.',
              created_at: a.created_at
            };
          })
        : [];
    } catch (e) {
      console.error('[GrossisteCampaigns] sync error:', e);
      campaigns = [];
      ruptureAlerts = [];
    }
    return campaigns;
  }

  async function loadCampaigns(wholesalerId) {
    const wid = wholesalerId !== undefined ? wholesalerId : (getActiveWholesaler() && getActiveWholesaler().id);
    return syncWithSupabase(wid);
  }

  function bindDelegated() {
    if (delegatedBound) return;
    delegatedBound = true;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-gcamp-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-gcamp-action');
      const id = btn.getAttribute('data-id') || '';
      if (act === 'delete') deleteCampaign(id);
      else if (act === 'alert-identity') openAlertPharmacyIdentity(id);
    });
  }

  function renderCampaignsAndAlerts() {
    bindDelegated();
    const campContainer = document.getElementById('grossiste-campaigns-list');
    if (campContainer) {
      if (campaigns.length === 0) {
        campContainer.innerHTML = '<div class="grossiste-card" style="text-align:center;color:#cbd5e1;">Aucune campagne ou arrivage B2B publié pour le moment.</div>';
      } else {
        campContainer.innerHTML = campaigns.map((c) => {
          const audBadge = c.target_audience === 'both'
            ? '🏥 Pharmacies &amp; 💼 Délégués'
            : c.target_audience === 'delegates'
              ? '💼 Délégués Médicaux'
              : '🏥 Pharmacies d\'Officine';
          const safeId = esc(c.id);
          return `
            <div class="grossiste-card" style="border-color:rgba(16,185,129,0.3);">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;">
                <div style="flex:1;min-width:200px;">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                    <span style="background:rgba(251,191,36,0.2);color:#fbbf24;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:800;text-transform:uppercase;">
                      🎁 ${esc(c.offer_type || 'Arrivage')}
                    </span>
                    <span style="font-size:11.5px;color:#34d399;font-weight:700;">Cible : ${audBadge}</span>
                  </div>
                  <h4 style="font-size:15px;font-weight:900;color:#fff;margin:4px 0;">${esc(c.title)}</h4>
                  <div style="font-size:13px;font-weight:700;color:#93c5fd;">
                    💊 ${esc(c.product_name)}${c.lab_name ? ` · <span style="color:#cbd5e1;">Labo : ${esc(c.lab_name)}</span>` : ''}
                  </div>
                  ${c.offer_details ? `<p style="font-size:12.5px;color:#cbd5e1;margin:8px 0;line-height:1.45;">${esc(c.offer_details)}</p>` : ''}
                  <div style="font-size:11px;color:#cbd5e1;">
                    📍 Zones : ${esc((c.target_cities || ['Cameroun']).join(', '))} · Tarif cession : <strong>${Number(c.unit_price || 0).toLocaleString('fr-FR')} FCFA</strong> (Min. ${Number(c.min_quantity || 1)} btes)
                  </div>
                </div>
                <div style="text-align:right;min-width:110px;">
                  <div style="font-size:12px;color:#34d399;font-weight:800;">👁️ ${Number(c.views_count || 0)} vue(s)</div>
                  <div style="font-size:12px;color:#fbbf24;font-weight:800;margin-top:2px;">🛒 ${Number(c.orders_count || 0)} cmd</div>
                  <button type="button" class="btn btn--ghost btn--sm" style="margin-top:8px;color:#f87171;font-size:11px;" data-gcamp-action="delete" data-id="${safeId}">
                    🗑️ Retirer
                  </button>
                </div>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    const alertsContainer = document.getElementById('grossiste-rupture-alerts-list');
    if (alertsContainer) {
      if (ruptureAlerts.length === 0) {
        alertsContainer.innerHTML = '<div class="grossiste-card" style="text-align:center;color:#cbd5e1;">Aucune alerte de rupture non résolue signalée par les officines.</div>';
      } else {
        const wsName = (getActiveWholesaler() && getActiveWholesaler().company_name) || 'Grossiste Pharma-Garde';
        alertsContainer.innerHTML = ruptureAlerts.map((a) => {
          const urgColor = a.urgency === 'critical' ? '#ef4444' : a.urgency === 'urgent' ? '#f59e0b' : '#3b82f6';
          const cleanPh = sanitizePhoneDigits(a.pharmacy_phone);
          const waText = encodeURIComponent(`Bonjour ${a.pharmacy_name}, ici ${wsName} via Pharma-Garde. Nous avons vu votre alerte rupture sur ${a.product_name} et pouvons organiser votre réapprovisionnement.`);
          const safeId = esc(a.id);
          return `
            <div class="grossiste-card" style="border-left:4px solid ${urgColor};padding:14px;">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
                <div style="flex:1;min-width:180px;">
                  <div style="font-size:14px;font-weight:900;color:#fff;">
                    ⚠️ Rupture : <span style="color:#fbbf24;">${esc(a.product_name)}</span>
                  </div>
                  <div style="font-size:12.5px;color:#34d399;font-weight:700;margin-top:2px;">
                    🏥 ${esc(a.pharmacy_name)} (${esc(a.pharmacy_city)})
                  </div>
                  <div style="font-size:12px;color:#cbd5e1;margin-top:4px;">${esc(a.message)}</div>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="btn btn--secondary btn--sm" style="color:#93c5fd;border-color:rgba(96,165,250,0.38);white-space:nowrap;" data-gcamp-action="alert-identity" data-id="${safeId}">
                    🪪 Identité &amp; GPS
                  </button>
                  ${cleanPh ? `
                    <a href="https://wa.me/237${cleanPh}?text=${waText}" target="_blank" rel="noopener noreferrer" class="btn btn--primary btn--sm" style="background:linear-gradient(135deg,#10b981,#059669);font-weight:800;text-decoration:none;white-space:nowrap;">
                      💬 Proposer Réappro
                    </a>
                    <a href="tel:+237${cleanPh}" class="btn btn--secondary btn--sm" style="text-decoration:none;white-space:nowrap;">
                      📞 Appeler
                    </a>
                  ` : ''}
                </div>
              </div>
            </div>
          `;
        }).join('');
      }
    }
  }

  function openNewCampaignModal(currentWholesaler) {
    const pushModal = () => {
      const m = document.getElementById('grossiste-campaign-modal');
      if (m) m.classList.add('active');
    };
    if (window.PGSubscription) {
      window.PGSubscription.enforcePaywall(
        currentWholesaler,
        'wholesaler',
        'la diffusion de campagnes B2B aux Pharmacies & Délégués',
        pushModal
      );
    } else {
      pushModal();
    }
  }

  async function saveCampaignFromModal(currentWholesaler) {
    if (isSavingCampaign) return;
    const ws = getActiveWholesaler(currentWholesaler);
    if (!ws || !UUID_RE.test(String(ws.id || '')) || !window.supabase) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Session grossiste authentifiée requise.', 'error');
      return;
    }

    const title = (document.getElementById('gcamp-title')?.value || '').trim();
    const product = (document.getElementById('gcamp-product')?.value || '').trim();
    const unitPrice = Number(document.getElementById('gcamp-price')?.value || 0);
    const minQty = parseInt(document.getElementById('gcamp-minqty')?.value || '1', 10);

    if (!title || !product) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Veuillez indiquer le titre de la campagne et le produit concerné.', 'error');
      return;
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(minQty) || minQty < 1) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Prix unitaire (>= 0) et quantité minimale (>= 1) invalides.', 'error');
      return;
    }

    const offerType = document.getElementById('gcamp-type')?.value || 'arrivage';
    const targetAudience = document.getElementById('gcamp-audience')?.value || 'both';
    const payload = {
      wholesaler_id: ws.id,
      wholesaler_name: ws.company_name || 'Grossiste-Répartiteur',
      title,
      product_name: product,
      lab_name: (document.getElementById('gcamp-lab')?.value || '').trim() || null,
      offer_type: ['arrivage', 'remise', 'gratuites', 'lot', 'urgence'].includes(offerType) ? offerType : 'arrivage',
      unit_price: unitPrice,
      min_quantity: minQty,
      target_audience: ['pharmacies', 'delegates', 'both'].includes(targetAudience) ? targetAudience : 'both',
      offer_details: (document.getElementById('gcamp-details')?.value || '').trim() || null,
      target_cities: Array.isArray(ws.delivery_zones) && ws.delivery_zones.length > 0 ? ws.delivery_zones : [ws.city || 'Douala'],
      views_count: 0,
      orders_count: 0,
      is_active: true
    };

    isSavingCampaign = true;
    try {
      const { data, error } = await window.supabase
        .from('wholesaler_campaigns')
        .insert([payload])
        .select('*')
        .single();
      if (error) throw error;

      campaigns.unshift(normalizeCampaign(data));
      renderCampaignsAndAlerts();
      const modal = document.getElementById('grossiste-campaign-modal');
      if (modal) modal.classList.remove('active');
      ['gcamp-title', 'gcamp-product', 'gcamp-lab', 'gcamp-price', 'gcamp-details'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast('📢 Campagne B2B publiée et enregistrée sur Supabase !', 'success');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Échec publication campagne : ' + (err.message || 'erreur serveur'), 'error');
    } finally {
      isSavingCampaign = false;
    }
  }

  async function deleteCampaign(id) {
    const ws = getActiveWholesaler();
    if (!ws || !UUID_RE.test(String(ws.id || '')) || !window.supabase) return;
    try {
      const { error } = await window.supabase
        .from('wholesaler_campaigns')
        .delete()
        .eq('id', id)
        .eq('wholesaler_id', ws.id);
      if (error) throw error;

      campaigns = campaigns.filter((c) => String(c.id) !== String(id));
      renderCampaignsAndAlerts();
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast('🗑️ Campagne retirée.', 'info');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Impossible de retirer la campagne : ' + (err.message || 'erreur serveur'), 'error');
    }
  }

  function openAlertPharmacyIdentity(alertId) {
    const a = ruptureAlerts.find((item) => String(item.id) === String(alertId));
    if (!a || !window.PGProGeo) return;
    window.PGProGeo.openActorModal('pharmacy', {
      id: a.pharmacy_id,
      name: a.pharmacy_name,
      city: a.pharmacy_city || 'Douala',
      phone: a.pharmacy_phone || '',
      address: a.pharmacy_address || a.pharmacy_city || 'Douala',
      lat: a.pharmacy_lat,
      lng: a.pharmacy_lng
    });
  }

  /**
   * Publie réellement une alerte stock bas sur `wholesaler_campaigns` (target_audience = 'delegates')
   * en utilisant la colonne réelle `alert_threshold` (jamais de produits fictifs).
   */
  async function notifyDelegatesLowStock(currentWholesaler) {
    const ws = getActiveWholesaler(currentWholesaler);
    if (!ws || !UUID_RE.test(String(ws.id || '')) || !window.supabase) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Session grossiste authentifiée requise.', 'error');
      return;
    }
    const catalog = window.GrossisteCatalog ? window.GrossisteCatalog.getCatalog() : [];
    const lowItems = catalog.filter((c) => Number(c.stock_quantity || 0) <= Number(c.alert_threshold ?? 20));
    if (lowItems.length === 0) {
      if (window.GrossisteApp) {
        window.GrossisteApp.toast('✅ Aucune référence sous seuil d\'alerte dans votre catalogue actuel.', 'info');
      }
      return;
    }

    const prodNames = lowItems.slice(0, 5).map((c) => c.product_name).join(', ');
    const payload = {
      wholesaler_id: ws.id,
      wholesaler_name: ws.company_name || 'Grossiste-Répartiteur',
      title: `🤝 Demande Dotation Laboratoires : ${prodNames}`.slice(0, 180),
      product_name: prodNames.slice(0, 180),
      lab_name: Array.from(new Set(lowItems.slice(0, 5).map((c) => c.lab_name).filter(Boolean))).join(', ') || null,
      offer_type: 'urgence',
      unit_price: Number(lowItems[0].wholesale_price || 0),
      min_quantity: 10,
      target_audience: 'delegates',
      offer_details: `Flux tendu constaté sur ${lowItems.length} référence(s) sous seuil : ${prodNames}.`,
      target_cities: Array.isArray(ws.delivery_zones) && ws.delivery_zones.length > 0 ? ws.delivery_zones : [ws.city || 'Douala'],
      views_count: 0,
      orders_count: 0,
      is_active: true
    };

    try {
      const { data, error } = await window.supabase
        .from('wholesaler_campaigns')
        .insert([payload])
        .select('*')
        .single();
      if (error) throw error;

      campaigns.unshift(normalizeCampaign(data));
      renderCampaignsAndAlerts();
      if (window.GrossisteApp) {
        window.GrossisteApp.refreshAllKpis();
        window.GrossisteApp.toast(`🤝 Alerte transmise aux Délégués Médicaux pour ${lowItems.length} référence(s) sous seuil !`, 'success');
      }
    } catch (err) {
      if (window.GrossisteApp) window.GrossisteApp.toast('❌ Échec de publication de l\'alerte : ' + (err.message || 'erreur serveur'), 'error');
    }
  }

  window.GrossisteCampaigns = {
    loadCampaigns,
    syncWithSupabase,
    resetState,
    getCampaigns: () => campaigns.slice(),
    renderCampaignsAndAlerts,
    openNewCampaignModal,
    saveCampaignFromModal,
    deleteCampaign,
    openAlertPharmacyIdentity,
    notifyDelegatesLowStock
  };
})(window);
