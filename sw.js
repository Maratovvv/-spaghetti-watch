/* Service worker: кэш оболочки и модели, чтобы приложение открывалось быстро и без сети. */
const CACHE = "spaghetti-watch-v2";
const SHELL = ["./", "index.html", "style.css", "logic.js", "app.js", "manifest.webmanifest",
               "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const isModel = url.pathname.endsWith(".onnx");

  if (isModel) {                       // модель большая: сначала кэш
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  e.respondWith(fetch(req).then((res) => {   // остальное: сеть, при ошибке кэш
    if (res.ok && (url.origin === location.origin || url.hostname === "cdn.jsdelivr.net")) {
      const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy));
    }
    return res;
  }).catch(() => caches.match(req)));
});
