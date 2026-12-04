/**
 * @file sw.js — Offline-First Service Worker for Israel Wealth Vault PWA
 */

const CACHE_NAME = 'israel-wealth-vault-v2';

const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/main.css',
  './vendor/decimal.js',
  './vendor/dexie.min.js',
  './vendor/xlsx.full.min.js',
  './vendor/chart.umd.min.js',
  './js/money.js',
  './js/tauri-bridge.js',
  './js/vault.js',
  './js/quote-worker.js',
  './js/db.js',
  './js/parser.js',
  './js/rules.js',
  './js/analytics.js',
  './js/investments.js',
  './js/app.js',
  './assets/icons/icon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './tests.html',
  './js/tests.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.map((key) => (key !== CACHE_NAME ? caches.delete(key) : Promise.resolve())))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // Never cache outbound quote requests; serve local static assets cache-first
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then((networkResponse) => {
        if (!networkResponse || networkResponse.status !== 200) return networkResponse;
        const clone = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return networkResponse;
      });
    }).catch(() => caches.match('./index.html'))
  );
});
