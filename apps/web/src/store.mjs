/**
 * Profile-isolated local storage manager.
 * Guarantees strict namespace separation per `profileId` so libraries, reading progress,
 * and Sync v1 settings never leak across Standard, Private, or Stealth NSFW profiles.
 */
const REGISTRY_KEY = "msync.v1.registry";
const THEME_KEY = "msync.v1.theme";
const DEVICE_ID_KEY = "msync.v1.deviceId";

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function getOrCreateDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    const rand = crypto.getRandomValues(new Uint8Array(6));
    const hex = Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
    id = `web-${hex}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

export function loadTheme() {
  return localStorage.getItem(THEME_KEY) || "charcoal";
}

export function saveTheme(theme) {
  localStorage.setItem(THEME_KEY, theme);
}

export function loadRegistry() {
  return readJson(REGISTRY_KEY, null);
}

export function saveRegistry(registry) {
  writeJson(REGISTRY_KEY, registry);
}

export function loadProfileLibrary(profileId) {
  return readJson(`msync.v1.profile.${profileId}.library`, []);
}

export function saveProfileLibrary(profileId, works) {
  writeJson(`msync.v1.profile.${profileId}.library`, works);
}

export function loadProfileProgress(profileId) {
  return readJson(`msync.v1.profile.${profileId}.progress`, {});
}

export function saveProfileProgress(profileId, progressMap) {
  writeJson(`msync.v1.profile.${profileId}.progress`, progressMap);
}

export function loadProfileWorkEvents(profileId) {
  return readJson(`msync.v1.profile.${profileId}.workEvents`, []);
}

export function saveProfileWorkEvents(profileId, events) {
  writeJson(`msync.v1.profile.${profileId}.workEvents`, events);
}

export function loadProfileReaderPrefs(profileId) {
  return readJson(`msync.v1.profile.${profileId}.readerPrefs`, {
    dimPercent: 0,
    tint: "none",
    autoCropMargins: false,
    tapZone: "default",
    preloadNextChapter: true,
  });
}

export function saveProfileReaderPrefs(profileId, prefs) {
  writeJson(`msync.v1.profile.${profileId}.readerPrefs`, prefs);
}

export function loadProfileSyncConfig(profileId) {
  return readJson(`msync.v1.profile.${profileId}.syncConfig`, {
    backend: "webdav",
    baseUrl: "",
    username: "",
    password: "",
    s3Region: "auto",
    s3Bucket: "",
    e2eSaltHex: "00112233445566778899aabbccddeeff",
    headSeq: 0,
  });
}

export function saveProfileSyncConfig(profileId, cfg) {
  writeJson(`msync.v1.profile.${profileId}.syncConfig`, cfg);
}

export function loadProviderConfig() {
  return readJson("msync.v1.providers", {
    type: "suwayomi",
    baseUrl: "http://127.0.0.1:4567",
    sourceId: "0",
    authHeader: "",
  });
}

export function saveProviderConfig(cfg) {
  writeJson("msync.v1.providers", cfg);
}

export function loadProfilePluginRepos(profileId) {
  return readJson(`msync.v1.profile.${profileId}.pluginRepos`, []);
}

export function saveProfilePluginRepos(profileId, repos) {
  writeJson(`msync.v1.profile.${profileId}.pluginRepos`, repos);
}

export function loadProfileInstalledPlugins(profileId) {
  return readJson(`msync.v1.profile.${profileId}.installedPlugins`, []);
}

export function saveProfileInstalledPlugins(profileId, plugins) {
  writeJson(`msync.v1.profile.${profileId}.installedPlugins`, plugins);
}
