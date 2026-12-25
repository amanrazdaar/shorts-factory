// Unified Service Worker: offline app shell cache + optional COOP/COEP isolation for GitHub Pages
const CACHE_NAME = 'shorts-factory-v2';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/styles.js',
  './js/hook.js',
  './js/analyzer.js',
  './js/transcriber.js',
  './js/music.js',
  './js/ffmpeg-engine.js',
  './js/metadata.js',
  './js/ass.js',
  './vendor/ffmpeg/index.js',
  './vendor/ffmpeg/classes.js',
  './vendor/ffmpeg/const.js',
  './vendor/ffmpeg/errors.js',
  './vendor/ffmpeg/types.js',
  './vendor/ffmpeg/utils.js',
  './vendor/ffmpeg/worker.js',
  './vendor/util/index.js',
  './vendor/util/const.js',
  './vendor/util/errors.js',
  './vendor/util/types.js',
  './vendor/fonts/DejaVuSans-Bold.ttf',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(APP_SHELL.map((url) => cache.add(url)));
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Add cross-origin isolation headers on same-origin navigation responses when missing
// (enables SharedArrayBuffer on GitHub Pages without a custom server)
function withIsolationHeaders(response) {
  if (!response || response.status === 0 || response.type === 'opaque') {
    return response;
  }
  const existingCoop = response.headers.get('Cross-Origin-Opener-Policy');
  const existingCoep = response.headers.get('Cross-Origin-Embedder-Policy');
  if (existingCoop && existingCoep) return response;

  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Skip range requests, blob URLs, and cross-origin model/CDN downloads
  if (req.headers.has('range') || url.protocol === 'blob:' || url.origin !== self.location.origin) {
    return;
  }

  // Never cache local ffmpeg-core.wasm duplicates if user puts one locally (browser handles HTTP cache)
  if (url.pathname.endsWith('ffmpeg-core.wasm')) {
    event.respondWith(fetch(req));
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {});
          return withIsolationHeaders(res);
        })
        .catch(async () => {
          const cached = await caches.match('./index.html');
          return cached ? withIsolationHeaders(cached) : new Response('Offline', { status: 503 });
        })
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return withIsolationHeaders(cached);
      return fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return withIsolationHeaders(res);
      });
    })
  );
});
