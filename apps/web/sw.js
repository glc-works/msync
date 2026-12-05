const CACHE_NAME = "msync-pwa-v10";
const APP_SHELL = [
  "./",
  "./index.html",
  "./privacy.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icon.svg",
  "./catalog/anchor-snapshot.json",
  "./src/app.mjs",
  "./src/cbzStore.mjs",
  "./src/readerPrefs.mjs",
  "./src/store.mjs",
  "./src/wasmBridge.mjs",
  "./wasm/msync_wasm.js",
  "./wasm/msync_wasm_bg.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ||
        fetch(event.request).then((res) => {
          if (res.ok && res.type === "basic") {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return res;
        }),
    ),
  );
});
