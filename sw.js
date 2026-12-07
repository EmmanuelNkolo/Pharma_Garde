/* Pharma-Garde — Service Worker v34.0 (réseau d'abord, précache intégral résilient)
 * • Priorité réseau afin que chaque déploiement soit visible immédiatement.
 * • Précache tolérant aux erreurs individuelles (Promise.allSettled) couvrant
 *   100 % des 6 espaces HTML, feuilles CSS et modules JS.
 * • Fallback hors-ligne strict : index.html uniquement pour les navigations HTML
 *   (jamais de HTML renvoyé pour du JS, CSS ou JSON).
 */
const CACHE_NAME = 'pharma-garde-v34.0';
const CORE = [
  '/',
  '/index.html',
  '/pharmacien.html',
  '/delegue.html',
  '/grossiste.html',
  '/medecin.html',
  '/etablissement.html',
  '/manifest.json',
  // Feuilles de styles complètes (11 fichiers)
  '/css/design-system.css',
  '/css/pro.css',
  '/css/pharma-auth.css',
  '/css/espace-pharmacie-v2.css',
  '/css/delegue-theme.css',
  '/css/grossiste.css',
  '/css/pg-connect.css',
  '/css/pg-share.css',
  '/css/admin-portal.css',
  '/css/wellness-v12.css',
  '/css/pro-polish-v15.css',
  // Core & Données
  '/js/core/supabaseClient.js',
  '/js/core/core.js',
  '/js/core/i18n.js',
  '/js/core/geolocation.js',
  '/js/data/medicines.js',
  '/js/data/pharmacies.js',
  '/js/data/health-facilities-cm.js',
  // Modules Partagés
  '/js/shared/network.js',
  '/js/shared/charts.js',
  '/js/shared/reports.js',
  '/js/shared/pg-connect.js',
  '/js/shared/pg-messaging.js',
  '/js/shared/pg-ux-polish.js',
  '/js/shared/pg-webrtc.js',
  '/js/shared/pg-share.js',
  '/js/shared/pro-geolocation.js',
  '/js/shared/subscription.js',
  '/js/shared/push-notifications.js',
  '/js/shared/patient-dmp.js',
  '/js/shared/admin-portal.js',
  // Espace Patient
  '/js/client/location-intel.js',
  '/js/client/pharmacy-service.js',
  '/js/client/payment.js',
  '/js/client/patient-pro.js',
  '/js/client/patient-dmp-ui.js',
  '/js/client/patient-care.js',
  '/js/client/app.js',
  // Espace Pharmacie
  '/js/pharmacie/pharmacien.js',
  '/js/pharmacie/pharmacie-spaces-controller.js',
  '/js/pharmacie/pharmacy-pro.js',
  '/js/pharmacie/pharmacy-erp.js',
  // Espace Médecin
  '/js/medecin/store.js',
  '/js/medecin/doctor-dpi.js',
  '/js/medecin/app.js',
  // Espace Établissement (Labos / Hôpitaux)
  '/js/etablissement/store.js',
  '/js/etablissement/lab-results-module.js',
  '/js/etablissement/lab-sil-pro.js',
  '/js/etablissement/hospital-sih.js',
  '/js/etablissement/app.js',
  // Espace Délégué Médical
  '/js/delegue/delegate-pro.js',
  '/js/delegue/delegue.js',
  // Espace Grossiste-Répartiteur
  '/js/grossiste/auth.js',
  '/js/grossiste/catalog.js',
  '/js/grossiste/orders.js',
  '/js/grossiste/campaigns.js',
  '/js/grossiste/stats.js',
  '/js/grossiste/wholesaler-pro.js',
  '/js/grossiste/app.js',
  // Icônes PWA
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
  '/favicon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(
        CORE.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => null))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // API & services externes temps réel : jamais mis en cache par le SW
  if (
    url.hostname.includes('supabase.co') ||
    url.hostname.includes('overpass') ||
    url.hostname.includes('nominatim') ||
    url.hostname.includes('project-osrm.org') ||
    url.hostname.includes('notchpay.co')
  ) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  const isNavigation = req.mode === 'navigate' ||
    (req.headers.get('accept') || '').includes('text/html');

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (isNavigation) {
          const fallback = await caches.match('/index.html');
          if (fallback) return fallback;
        }
        return new Response('', { status: 503, statusText: 'Offline - Asset unavailable' });
      })
  );
});

// Réception Web Push & Ouverture / Focus direct de l'application
self.addEventListener('push', (event) => {
  let data = { title: 'Pharma-Garde Cameroun', body: 'Nouvelle notification temps réel.', url: '/index.html' };
  try {
    if (event.data) {
      const parsed = event.data.json();
      data = Object.assign(data, parsed || {});
    }
  } catch (e) {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon || '/icon-192.png',
      badge: data.badge || '/icon-192.png',
      tag: data.tag || 'pg_push',
      vibrate: [180, 80, 180],
      data: { url: data.url || '/index.html' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification && event.notification.data && event.notification.data.url) || '/index.html';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url && client.url.includes(targetUrl.replace(/^\//, '')) && 'focus' in client) {
          return client.focus();
        }
      }
      if (clientsList.length > 0 && 'focus' in clientsList[0]) {
        return clientsList[0].focus();
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
