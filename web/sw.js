const CACHE_NAME = 'aiu-spy-twin-v5';
const IMAGE_CACHE_NAME = 'aiu-spy-feishu-images-v1';
const SHELL_ASSETS = ['/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== IMAGE_CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;

  // Cache-First for immutable content-addressed Feishu images
  if (url.origin === self.location.origin && url.pathname.startsWith('/api/v1/feishu/image/')) {
    const canonicalReq = new Request(url.origin + url.pathname, { method: 'GET' });
    event.respondWith(
      caches.open(IMAGE_CACHE_NAME).then((cache) =>
        cache.match(canonicalReq).then((cachedHit) => {
          if (cachedHit) return cachedHit;
          return fetch(event.request).then((res) => {
            if (res && res.ok) {
              cache.put(canonicalReq, res.clone()).catch(() => {});
            }
            return res;
          });
        }),
      ),
    );
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (
          response &&
          response.ok &&
          url.origin === self.location.origin &&
          url.pathname.startsWith('/assets/')
        ) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request)),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'SET_BADGE') return;
  const count = Math.max(0, Number(data.count) || 0);
  if (typeof self.navigator?.setAppBadge === 'function') {
    if (count > 0) self.navigator.setAppBadge(count).catch(() => {});
    else if (typeof self.navigator?.clearAppBadge === 'function') {
      self.navigator.clearAppBadge().catch(() => {});
    }
  }
});
