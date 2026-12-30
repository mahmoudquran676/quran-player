/* قارئ PDF service worker — caches the whole app shell so it opens with no connection. */
const CACHE = 'pdf-reader-v7';
const ASSETS = [
  './',
  './index.html',
  './app.js',
  './manifest.json',
  './pdf.min.js',
  './pdf.worker.min.js',
  './font-arabic.woff2',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // fetch each shell file past the browser's HTTP cache, so a new build is
      // picked up on the next open instead of up to 10 minutes later
      .then((cache) => Promise.all(ASSETS.map((url) =>
        fetch(new Request(url, { cache: 'reload' })).then((res) => {
          if (res && res.ok) return cache.put(url, res);
        }).catch(() => {})
      )))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // only clean up this app's own caches: the same origin also hosts the Quran app
      .then((keys) => Promise.all(keys.filter((k) => k.indexOf('pdf-reader-') === 0 && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
