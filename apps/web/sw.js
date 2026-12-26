const CACHE_NAME = "msync-pwa-v61";
const APP_SHELL = [
  "./",
  "./index.html",
  "./privacy.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icon.svg",
  "./favicon.svg",
  "./favicon.ico",
  "./apple-touch-icon.png",
  "./icon-192.png",
  "./icon-512.png",
  "./brand/komikumo-latin-horizontal-primary.svg",
  "./brand/komikumo-latin-horizontal-reverse.svg",
  "./brand/komikumo-mark-primary.svg",
  "./brand/kumo-wave.svg",
  "./brand/kumo-reading.svg",
  "./catalog/anchor-snapshot.json",
  "./src/app.mjs",
  "./src/i18n.mjs",
  "./src/cbzStore.mjs",
  "./src/readerPrefs.mjs",
  "./src/store.mjs",
  "./src/wasmBridge.mjs",
  "./src/modules/runtime.mjs",
  "./src/modules/domainMigration.mjs",
  "./src/modules/haptics.mjs",
  "./src/modules/sharedLists.mjs",
  "./src/modules/sourceAssistant.mjs",
  "./src/modules/coverLoader.mjs",
  "./src/modules/dropdownMenu.mjs",
  "./src/modules/canonicalLibrary.mjs",
  "./src/modules/libraryView.mjs",
  "./src/modules/homeSearchView.mjs",
  "./src/modules/workDetailView.mjs",
  "./src/modules/profileVaultView.mjs",
  "./src/modules/findProfileModal.mjs",
  "./src/modules/readerManager.mjs",
  "./src/modules/syncManager.mjs",
  "./src/modules/pluginsManager.mjs",
  "./src/modules/downloadManager.mjs",
  "./src/modules/socialManager.mjs",
  "./src/modules/trackersManager.mjs",
  "./src/modules/apkExtensionsManager.mjs",
  "./src/modules/creatorsManager.mjs",
  "./src/modules/backupManager.mjs",
  "./src/modules/migrationManager.mjs",
  "./src/modules/readingStats.mjs",
  "./src/modules/updateDiagnostics.mjs",
  "./src/modules/coverTheme.mjs",
  "./src/modules/searchGroups.mjs",
  "./src/modules/usageStats.mjs",
  "./packages/core-ts/src/index.mjs",
  "./packages/core-ts/src/diagnostics.mjs",
  "./packages/core-ts/src/glcOAuth.mjs",
  "./packages/core-ts/src/migration.mjs",
  "./packages/core-ts/src/openFormats.mjs",
  "./packages/core-ts/src/profileSession.mjs",
  "./packages/core-ts/src/providers.mjs",
  "./packages/core-ts/src/sourcePluginClient.mjs",
  "./packages/core-ts/src/syncClient.mjs",
  "./packages/core-ts/src/trackers.mjs",
  "./wasm/msync_wasm.js",
  "./wasm/msync_wasm_bg.wasm",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(APP_SHELL.map((url) => cache.add(url))))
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

  // Heavy immutable WASM binary stays cache-first; app shell HTML/CSS/JS uses network-first
  // with offline cache fallback so UI updates land immediately without stale SW caches.
  if (url.pathname.endsWith(".wasm")) {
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
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(event.request)),
  );
});
