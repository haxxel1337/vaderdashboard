'use strict';

const appRoot = new URL(self.registration.scope);
const cachePrefix = `vaderdashboard:${appRoot.pathname}:`;
const shellCache = `${cachePrefix}v1`;
const appUrl = (path) => new URL(path, appRoot).href;
const indexUrl = appUrl('index.html');
const assets = new Set([
  'app.js', 'sources.js', 'styles.css', 'manifest.json', 'apple-touch-icon.png',
  'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
].map(appUrl));

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(shellCache).then((cache) =>
    cache.addAll([indexUrl, ...assets].map((url) => new Request(url, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(cachePrefix) && name !== shellCache)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function networkFirst(request, key) {
  const cache = await caches.open(shellCache);
  let response;
  try {
    response = await fetch(request);
  } catch {
    return (await cache.match(key)) || Response.error();
  }
  if (response.ok && !response.redirected) {
    // En full cache får inte blockera ett fungerande nätverkssvar.
    try { await cache.put(key, response.clone()); } catch { /* cachen kan vara full */ }
  } else if (response.status >= 500) {
    return (await cache.match(key)) || response;
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== appRoot.origin) return;
  const assetUrl = `${url.origin}${url.pathname}`;
  if (request.mode === 'navigate' && (assetUrl === appRoot.href || assetUrl === indexUrl)) {
    event.respondWith(networkFirst(request, indexUrl));
  } else if (assets.has(assetUrl)) {
    event.respondWith(networkFirst(request, assetUrl));
  }
});
