const CACHE_NAME = 'courses-buenos-shell-v8';
const MEDIA_CACHE = 'courses-buenos-media-v1';
const MEDIA_CACHE_MAX_ENTRIES = 250;
const APP_SHELL = [
  '/',
  '/styles.css',
  '/dist/app.bundle.js',
  '/manifest.webmanifest',
  '/assets/icon-512.png',
  '/assets/logo.png',
  '/invite',
  '/invite.css',
  '/invite.js',
];

function trimMediaCache(cache) {
  return cache.keys().then(function (keys) {
    if (keys.length <= MEDIA_CACHE_MAX_ENTRIES) return;
    const toDelete = keys.slice(0, keys.length - MEDIA_CACHE_MAX_ENTRIES);
    return Promise.all(toDelete.map(function (k) { return cache.delete(k); }));
  }).catch(function () {});
}

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(
        APP_SHELL.map(function (url) {
          return cache.add(url).catch(function () {});
        })
      );
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE_NAME && k !== MEDIA_CACHE; }).map(function (k) {
          return caches.delete(k);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  let url;
  try {
    url = new URL(e.request.url);
  } catch (_) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // #135 : images authentifiées servies par /api/media/* en cache-first (immutables par ID)
  if (url.pathname.startsWith('/api/media/')) {
    e.respondWith(
      caches.open(MEDIA_CACHE).then(function (cache) {
        return cache.match(e.request).then(function (cached) {
          if (cached) return cached;
          return fetch(e.request).then(function (res) {
            if (res && res.ok && res.status === 200) {
              const clone = res.clone();
              cache.put(e.request, clone).then(function () {
                return trimMediaCache(cache);
              }).catch(function () {});
            }
            return res;
          });
        });
      })
    );
    return;
  }

  if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) return;

  const isNav = e.request.mode === 'navigate';
  const shouldCache = isNav || APP_SHELL.indexOf(url.pathname) > -1;

  e.respondWith(
    fetch(e.request).then(function (res) {
      if (shouldCache && res && res.ok && res.type === 'basic') {
        const clone = res.clone();
        caches.open(CACHE_NAME).then(function (cache) {
          cache.put(e.request, clone).catch(function () {});
        }).catch(function () {});
      }
      return res;
    }).catch(function () {
      return caches.match(e.request).then(function (cached) {
        if (cached) return cached;
        if (isNav) {
          return caches.match(url.pathname === '/invite' ? '/invite' : '/');
        }
        return new Response('Hors-ligne', { status: 503, statusText: 'Offline' });
      });
    })
  );
});
