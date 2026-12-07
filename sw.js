// Кэш оболочки приложения, чтобы оно открывалось даже без сети.
// Прогресс хранится НЕ здесь (а в IndexedDB), поэтому обновление кэша прогресс не трогает.
const CACHE = 'fogmap-shell-v1';
const SHELL = [
  './', './index.html', './style.css', './app.js', './manifest.json', './icon.svg',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const isShell = SHELL.some((s) => url.href === new URL(s, self.location).href);
  if (!isShell) return; // тайлы карты и геокодер — всегда из сети
  // Сначала сеть (чтобы получать обновления), при отсутствии сети — кэш
  e.respondWith(
    fetch(e.request)
      .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request))
  );
});
