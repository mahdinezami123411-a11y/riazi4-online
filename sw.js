const CACHE_NAME = 'riazi4-pwa-shell-v123';
const ASSET_CACHE_NAME = 'riazi4-pwa-assets-v1';
const MAX_ASSET_CACHE_ENTRIES = 120;
const MAX_ASSET_CACHE_BYTES = 50 * 1024 * 1024;
const MAX_SINGLE_ASSET_BYTES = 8 * 1024 * 1024;
const CACHE_TOUCHED_HEADER = 'x-fourami-cache-touched-at';
const CACHE_SIZE_HEADER = 'x-fourami-cache-size';
const APP_SHELL = [
  './',
  './index.html',
  './offline.js?v=20261202-offline-v11',
  './ui-enhancements.js?v=20261202-ui-v1',
  './manifest.webmanifest',
  './icons/app-icon-192.png',
  './icons/app-icon-512.png',
  './assets/persian-vocabulary.json.gz.b64',
  './assets/source-question-banks.json.gz.b64'
];
const REQUIRED_APP_SHELL = new Set(APP_SHELL.slice(0, 5));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const required = APP_SHELL.filter(path => REQUIRED_APP_SHELL.has(path));
    await cache.addAll(required);
    const optional = APP_SHELL.filter(path => !REQUIRED_APP_SHELL.has(path));
    await Promise.all(optional.map(async path => {
      try {
        await cache.add(path);
      } catch (error) {
        console.warn('Optional app-shell resource could not be cached:', path, error);
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all([
        ...keys.filter(key => key.startsWith('riazi4-pwa-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)),
        caches.delete('fourami-book-pages-v1')
      ]))
      .then(() => self.clients.claim())
  );
});

function cacheableResponse(response) {
  return Boolean(response && response.ok && response.type === 'basic');
}

async function measureResponseSize(response) {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && contentLength.trim() !== '') {
    const declaredLength = Number(contentLength);
    if (Number.isFinite(declaredLength) && declaredLength >= 0) return declaredLength;
  }
  const body = response.clone().body;
  if (!body || typeof body.getReader !== 'function') return 0;
  const reader = body.getReader();
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_SINGLE_ASSET_BYTES) {
      await reader.cancel();
      break;
    }
  }
  return size;
}

function responseWithCacheMetadata(response, measuredSize=null) {
  const headers = new Headers(response.headers);
  const savedSize = headers.get(CACHE_SIZE_HEADER);
  const declaredLength = headers.get('content-length');
  const size = measuredSize!==null ? measuredSize : (savedSize!==null ? Number(savedSize) : (declaredLength!==null&&declaredLength.trim()!=='' ? Number(declaredLength) : 0));
  headers.set(CACHE_TOUCHED_HEADER, String(Date.now()));
  headers.set(CACHE_SIZE_HEADER, String(size));
  return new Response(response.clone().body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function trimAssetCache(cache) {
  const entries = await Promise.all((await cache.keys()).map(async request => {
    const response = await cache.match(request);
    const size = Math.max(0, Number(response?.headers.get(CACHE_SIZE_HEADER)) || 0);
    const touched = Number(response?.headers.get(CACHE_TOUCHED_HEADER)) || 0;
    return { request, size, touched };
  }));
  let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  let count = entries.length;
  entries.sort((a, b) => a.touched - b.touched);
  for (const entry of entries) {
    if (count <= MAX_ASSET_CACHE_ENTRIES && totalBytes <= MAX_ASSET_CACHE_BYTES) break;
    if (await cache.delete(entry.request)) {
      count--;
      totalBytes -= entry.size;
    }
  }
}

async function cacheAsset(cacheName, request, response) {
  if (!cacheableResponse(response)) return;
  const size = await measureResponseSize(response);
  if (size > MAX_SINGLE_ASSET_BYTES) return;
  try {
    const cache = await caches.open(cacheName);
    await cache.put(request, responseWithCacheMetadata(response,size));
    if (cacheName === ASSET_CACHE_NAME) await trimAssetCache(cache);
  } catch (error) {
    console.warn('Could not update offline asset cache:', new URL(request.url).pathname, error);
    if (cacheName !== ASSET_CACHE_NAME) return;
    try {
      const cache = await caches.open(ASSET_CACHE_NAME);
      await trimAssetCache(cache);
      await cache.put(request, responseWithCacheMetadata(response,size));
      await trimAssetCache(cache);
    } catch (retryError) {
      console.warn('Could not cache asset after pruning old entries:', new URL(request.url).pathname, retryError);
    }
  }
}

async function touchCachedEntry(cache, request, response) {
  try {
    await cache.put(request, responseWithCacheMetadata(response));
  } catch {}
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Never intercept external requests, including Supabase authentication/data APIs.
  if (url.origin !== self.location.origin) return;

  // Textbook page images, page maps, and book PDFs are deliberately online-only.
  const isTextbookAsset =
    url.pathname.includes('/assets/book-pages/') ||
    url.pathname.endsWith('/assets/math-fourth.pdf') ||
    url.pathname.endsWith('/assets/books/persian-pages.pdf');
  if (isTextbookAsset) {
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(() => Response.error()));
    return;
  }

  // The HTML may still reference the previous query string for offline.js.
  // Always serve the exact current version pre-cached in APP_SHELL.
  if (url.pathname.endsWith('/offline.js')) {
    event.respondWith((async () => {
      const latestUrl = new URL('./offline.js?v=20261202-offline-v11', self.registration.scope).href;
      try {
        const cache = await caches.open(CACHE_NAME);
        const saved = await cache.match(latestUrl);
        if (saved) return saved;
        const response = await fetch(latestUrl);
        if (response && response.ok) await cache.put(latestUrl, response.clone());
        return response;
      } catch (error) {
        try {
          const fallback = await caches.match(request);
          if (fallback) return fallback;
        } catch {}
        return Response.error();
      }
    })());
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then(cache => cache.put('./index.html', copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => (await caches.match(request)) || (await caches.match('./index.html')) || Response.error())
    );
    return;
  }

  const isOfflineAsset =
    request.destination === 'image' ||
    request.destination === 'audio' ||
    url.pathname.includes('/assets/book-pages/') ||
    url.pathname.endsWith('/assets/math-fourth.pdf') ||
    url.pathname.endsWith('/assets/books/persian-pages.pdf') ||
    url.pathname.endsWith('/assets/source-question-banks.json.gz.b64') ||
    url.pathname.endsWith('/assets/persian-vocabulary.json.gz.b64');

  if (isOfflineAsset) {
    event.respondWith((async () => {
      let response;
      try {
        response = await fetch(request);
        if (cacheableResponse(response)) await cacheAsset(ASSET_CACHE_NAME, request, response.clone());
        return response;
      } catch (error) {
        try {
          const cache = await caches.open(ASSET_CACHE_NAME);
          const saved = await cache.match(request);
          if (saved) {
            await touchCachedEntry(cache, request, saved.clone());
            return saved;
          }
          const shellSaved = await caches.match(request);
          if (shellSaved) return shellSaved;
        } catch {}
        return Response.error();
      }
    })());
    return;
  }

  const isStaticAsset =
    ['script', 'style', 'font', 'image', 'audio', 'video', 'manifest'].includes(request.destination) ||
    (/\.(?:css|js|mjs|woff2?|ttf|otf|eot|svg|png|jpe?g|webp|gif|ico|json|webmanifest)$/i.test(url.pathname) && url.pathname.includes('/assets/'));
  if (!isStaticAsset) return;

  // Network-first keeps same-origin static files current when online; the bounded
  // cache is used only as an offline fallback. API and personal routes are not cached.
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (cacheableResponse(response)) await cacheAsset(ASSET_CACHE_NAME, request, response.clone());
      return response;
    } catch (error) {
      try {
        const cache = await caches.open(ASSET_CACHE_NAME);
        const saved = await cache.match(request);
        if (saved) {
          await touchCachedEntry(cache, request, saved.clone());
          return saved;
        }
        const shellSaved = await caches.match(request);
        if (shellSaved) return shellSaved;
      } catch {}
      return Response.error();
    }
  })());
});
