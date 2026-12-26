/**
 * Profile-isolated local storage manager.
 * Guarantees strict namespace separation per `profileId` so libraries, reading progress,
 * and Sync v1 settings never leak across Standard, Private, or Stealth NSFW profiles.
 *
 * Large per-profile collections (`library` and `progress`) use a synchronous in-memory
 * cache with IndexedDB write-through (`cbzStore.mjs` v3 `profileData` store) so libraries
 * with 2,000+ works and tens of thousands of chapters never hit the 5-10 MB localStorage cap.
 */
import { getProfileDataRecord, putProfileDataRecord } from "./cbzStore.mjs";
import { detectDefaultLanguage, normalizeLanguage } from "./i18n.mjs";

const REGISTRY_KEY = "msync.v1.registry";
const THEME_KEY = "msync.v1.theme";
const DEVICE_ID_KEY = "msync.v1.deviceId";
const LOCALSTORAGE_MIRROR_MAX_CHARS = 1_500_000;

const LOCALSTORAGE_MIRROR_MAX_WORKS = 1500;
const LOCALSTORAGE_MIRROR_MAX_PROGRESS = 2500;
const DEFERRED_MIRROR_ITEM_THRESHOLD = 250;

const profileDataCache = new Map();
const hydratedProfiles = new Set();
const pendingMirrorTimers = new Map();
const pendingIdbTimers = new Map();

function readJson(key, fallback) {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(key, JSON.stringify(value));
}

function mirrorLargeJsonToLocalStorage(key, value) {
  if (typeof localStorage === "undefined") return;
  try {
    const isArr = Array.isArray(value);
    const count = isArr ? value.length : value && typeof value === "object" ? Object.keys(value).length : 0;
    const maxItems = isArr ? LOCALSTORAGE_MIRROR_MAX_WORKS : LOCALSTORAGE_MIRROR_MAX_PROGRESS;
    if (count > maxItems) {
      // Fast-path: skip expensive JSON.stringify when entry count guarantees exceeding mirror budget.
      localStorage.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized.length <= LOCALSTORAGE_MIRROR_MAX_CHARS) {
      localStorage.setItem(key, serialized);
    } else {
      // Exceeds safe localStorage budget; IndexedDB holds the authoritative copy.
      localStorage.removeItem(key);
    }
  } catch {
    // QuotaExceededError safely ignored — IndexedDB write-through is authoritative.
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }
}

function scheduleLargePersist(key, value, itemCount) {
  if (itemCount <= DEFERRED_MIRROR_ITEM_THRESHOLD) {
    mirrorLargeJsonToLocalStorage(key, value);
    void putProfileDataRecord(key, value).catch(() => {});
    return;
  }
  const prevMirror = pendingMirrorTimers.get(key);
  if (prevMirror) clearTimeout(prevMirror);
  pendingMirrorTimers.set(
    key,
    setTimeout(() => {
      pendingMirrorTimers.delete(key);
      const latest = profileDataCache.get(key);
      if (latest !== undefined) mirrorLargeJsonToLocalStorage(key, latest);
    }, 0),
  );

  const prevIdb = pendingIdbTimers.get(key);
  if (prevIdb) clearTimeout(prevIdb);
  pendingIdbTimers.set(
    key,
    setTimeout(() => {
      pendingIdbTimers.delete(key);
      const latest = profileDataCache.get(key);
      if (latest !== undefined) void putProfileDataRecord(key, latest).catch(() => {});
    }, 50),
  );
}

function shallowContainerCopy(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (Array.isArray(val)) return val.slice();
  if (typeof val === "object") return { ...val };
  return fallback;
}

function libraryKey(profileId) {
  return `msync.v1.profile.${profileId}.library`;
}

function progressKey(profileId) {
  return `msync.v1.profile.${profileId}.progress`;
}

function syncOpSigsKey(profileId) {
  return `msync.v1.profile.${profileId}.syncOpSigs`;
}

/**
 * Hydrates a profile's `library`, `progress`, and `syncOpSigs` from IndexedDB into the synchronous
 * write-through cache, transparently migrating any legacy `localStorage` data on first run.
 */
export async function hydrateProfileDataFromIdb(profileId, { force = false } = {}) {
  const pid = String(profileId || "default");
  if (!force && hydratedProfiles.has(pid)) {
    return false;
  }
  const libK = libraryKey(pid);
  const progK = progressKey(pid);
  const sigsK = syncOpSigsKey(pid);
  try {
    const [idbLib, idbProg, idbSigs] = await Promise.all([
      getProfileDataRecord(libK).catch(() => null),
      getProfileDataRecord(progK).catch(() => null),
      getProfileDataRecord(sigsK).catch(() => null),
    ]);

    if (idbLib && Array.isArray(idbLib.value) && idbLib.value.length > 0) {
      profileDataCache.set(libK, idbLib.value);
    } else {
      const legacyLib = readJson(libK, null);
      if (Array.isArray(legacyLib) && legacyLib.length > 0) {
        profileDataCache.set(libK, legacyLib);
        void putProfileDataRecord(libK, legacyLib).catch(() => {});
      } else if (idbLib && Array.isArray(idbLib.value)) {
        profileDataCache.set(libK, idbLib.value);
      }
    }

    const idbProgValid = idbProg && idbProg.value && typeof idbProg.value === "object" && !Array.isArray(idbProg.value);
    const idbProgCount = idbProgValid ? Object.keys(idbProg.value).length : 0;
    if (idbProgValid && idbProgCount > 0) {
      profileDataCache.set(progK, idbProg.value);
    } else {
      const legacyProg = readJson(progK, null);
      if (legacyProg && typeof legacyProg === "object" && !Array.isArray(legacyProg)) {
        profileDataCache.set(progK, legacyProg);
        if (Object.keys(legacyProg).length > 0) {
          void putProfileDataRecord(progK, legacyProg).catch(() => {});
        }
      } else if (idbProgValid) {
        profileDataCache.set(progK, idbProg.value);
      }
    }

    const idbSigsValid = idbSigs && idbSigs.value && typeof idbSigs.value === "object" && !Array.isArray(idbSigs.value);
    if (idbSigsValid && Object.keys(idbSigs.value).length > 0) {
      profileDataCache.set(sigsK, idbSigs.value);
    } else {
      const legacySigs = readJson(sigsK, null);
      if (legacySigs && typeof legacySigs === "object" && !Array.isArray(legacySigs)) {
        profileDataCache.set(sigsK, legacySigs);
        if (Object.keys(legacySigs).length > 0) {
          void putProfileDataRecord(sigsK, legacySigs).catch(() => {});
        }
      } else if (idbSigsValid) {
        profileDataCache.set(sigsK, idbSigs.value);
      }
    }

    hydratedProfiles.add(pid);
    return true;
  } catch {
    return false;
  }
}

export function clearProfileDataMemoryCache(profileId = null) {
  if (!profileId) {
    profileDataCache.clear();
    hydratedProfiles.clear();
    for (const t of pendingMirrorTimers.values()) clearTimeout(t);
    for (const t of pendingIdbTimers.values()) clearTimeout(t);
    pendingMirrorTimers.clear();
    pendingIdbTimers.clear();
    return;
  }
  const pid = String(profileId);
  const libK = libraryKey(pid);
  const progK = progressKey(pid);
  profileDataCache.delete(libK);
  profileDataCache.delete(progK);
  hydratedProfiles.delete(pid);
  for (const k of [libK, progK]) {
    const tm = pendingMirrorTimers.get(k);
    if (tm) clearTimeout(tm);
    pendingMirrorTimers.delete(k);
    const ti = pendingIdbTimers.get(k);
    if (ti) clearTimeout(ti);
    pendingIdbTimers.delete(k);
  }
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

/**
 * O(1) read-only view of the cached profile library (do not mutate the returned array).
 */
export function peekProfileLibrary(profileId) {
  const key = libraryKey(profileId);
  if (profileDataCache.has(key)) {
    return profileDataCache.get(key);
  }
  const legacy = readJson(key, []);
  const safe = Array.isArray(legacy) ? legacy : [];
  if (safe.length > 0) profileDataCache.set(key, safe);
  return safe;
}

export function loadProfileLibrary(profileId) {
  return shallowContainerCopy(peekProfileLibrary(profileId), []);
}

export function saveProfileLibrary(profileId, works) {
  const key = libraryKey(profileId);
  const safeWorks = Array.isArray(works) ? works.slice() : [];
  profileDataCache.set(key, safeWorks);
  scheduleLargePersist(key, safeWorks, safeWorks.length);
}

/**
 * O(1) read-only view of the cached profile progress map (do not mutate the returned object).
 * Preserving object identity allows WeakMap-indexed progress summaries to stay warm across renders.
 */
export function peekProfileProgress(profileId) {
  const key = progressKey(profileId);
  if (profileDataCache.has(key)) {
    return profileDataCache.get(key);
  }
  const legacy = readJson(key, {});
  const safe = legacy && typeof legacy === "object" && !Array.isArray(legacy) ? legacy : {};
  if (Object.keys(safe).length > 0) profileDataCache.set(key, safe);
  return safe;
}

export function loadProfileProgress(profileId) {
  return shallowContainerCopy(peekProfileProgress(profileId), {});
}

export function saveProfileProgress(profileId, progressMap) {
  const key = progressKey(profileId);
  const safeProgress =
    progressMap && typeof progressMap === "object" && !Array.isArray(progressMap)
      ? { ...progressMap }
      : {};
  profileDataCache.set(key, safeProgress);
  scheduleLargePersist(key, safeProgress, Object.keys(safeProgress).length);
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

const SYNC_CONNECTION_FIELDS = [
  "backend",
  "baseUrl",
  "username",
  "password",
  "s3Region",
  "s3Bucket",
  "glcAppApiUrl",
  "scopedPath",
  "glcAccountEmail",
];

function readProfileSyncConfig(profileId) {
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

/**
 * A profile with `linkedToMain` always syncs through Main's current connection, so signing Main out or
 * in again applies to it too. Main's GL ID sign-in tokens are left out: only storage access is shared.
 */
export function loadProfileSyncConfig(profileId) {
  const cfg = readProfileSyncConfig(profileId);
  if (!cfg.linkedToMain || profileId === "default") return cfg;
  const main = readProfileSyncConfig("default");
  const linked = { ...cfg };
  for (const field of SYNC_CONNECTION_FIELDS) {
    if (main[field] === undefined) delete linked[field];
    else linked[field] = main[field];
  }
  if (cfg.baseUrl !== main.baseUrl || cfg.username !== main.username) {
    // Uploaded files recorded for another account don't exist on this one.
    delete linked.snapshotFile;
    delete linked.snapshotSeq;
    delete linked.opFiles;
  }
  return linked;
}

export function saveProfileSyncConfig(profileId, cfg) {
  writeJson(`msync.v1.profile.${profileId}.syncConfig`, cfg);
}

export function loadProfilePeerHeads(profileId) {
  const val = readJson(`msync.v1.profile.${profileId}.peerHeads`, {});
  return val && typeof val === "object" && !Array.isArray(val) ? val : {};
}

export function saveProfilePeerHeads(profileId, heads) {
  writeJson(
    `msync.v1.profile.${profileId}.peerHeads`,
    heads && typeof heads === "object" && !Array.isArray(heads) ? heads : {},
  );
}

export function loadProfileSyncOpSignatures(profileId) {
  const key = syncOpSigsKey(profileId);
  if (profileDataCache.has(key)) {
    const cached = profileDataCache.get(key);
    return cached && typeof cached === "object" && !Array.isArray(cached) ? { ...cached } : {};
  }
  const val = readJson(key, {});
  const safe = val && typeof val === "object" && !Array.isArray(val) ? val : {};
  profileDataCache.set(key, safe);
  return { ...safe };
}

export function saveProfileSyncOpSignatures(profileId, sigs) {
  const key = syncOpSigsKey(profileId);
  const safe = sigs && typeof sigs === "object" && !Array.isArray(sigs) ? { ...sigs } : {};
  profileDataCache.set(key, safe);
  scheduleLargePersist(key, safe, Object.keys(safe).length);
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

// Local device-only per-source credentials (cookie / bearer / basic). Never sent to msync-api.
export function loadProfilePluginAuth(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.pluginAuthLocal`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfilePluginAuth(profileId, authMap) {
  writeJson(`msync.v1.profile.${profileId}.pluginAuthLocal`, authMap || {});
}

export function loadProfilePluginRepoTombstones(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.pluginRepoTombstones`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfilePluginRepoTombstones(profileId, tombstones) {
  writeJson(`msync.v1.profile.${profileId}.pluginRepoTombstones`, tombstones || {});
}

export function loadProfileInstalledPluginTombstones(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.installedPluginTombstones`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileInstalledPluginTombstones(profileId, tombstones) {
  writeJson(`msync.v1.profile.${profileId}.installedPluginTombstones`, tombstones || {});
}

export function loadProfileSyncedExtensionStores(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.syncedExtensionStores`, []);
  return Array.isArray(list) ? list : [];
}

export function saveProfileSyncedExtensionStores(profileId, stores) {
  writeJson(`msync.v1.profile.${profileId}.syncedExtensionStores`, Array.isArray(stores) ? stores : []);
}

export function loadProfileCategories(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.categories`, []);
  return Array.isArray(list) ? list : [];
}

export function saveProfileCategories(profileId, categories) {
  writeJson(`msync.v1.profile.${profileId}.categories`, Array.isArray(categories) ? categories : []);
}

export function loadProfileTracks(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.tracks`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileTracks(profileId, tracks) {
  writeJson(`msync.v1.profile.${profileId}.tracks`, tracks && typeof tracks === "object" ? tracks : {});
}

export function loadProfileTrackerAuth(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.trackerAuthLocal`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileTrackerAuth(profileId, authMap) {
  writeJson(`msync.v1.profile.${profileId}.trackerAuthLocal`, authMap && typeof authMap === "object" ? authMap : {});
}

export function loadCorsRelayConfig() {
  const cfg = readJson("msync.v1.corsRelay", { enabled: false, url: "", token: "", updatedAtMs: 0 });
  return {
    enabled: Boolean(cfg?.enabled),
    url: String(cfg?.url || "").trim(),
    token: String(cfg?.token || "").trim(),
    updatedAtMs: Number(cfg?.updatedAtMs) || 0,
  };
}

export function saveCorsRelayConfig(cfg) {
  writeJson("msync.v1.corsRelay", {
    enabled: Boolean(cfg?.enabled),
    url: String(cfg?.url || "").trim(),
    token: String(cfg?.token || "").trim(),
    updatedAtMs: Number(cfg?.updatedAtMs) || Date.now(),
  });
}

export function loadUpdateAlertsConfig() {
  const cfg = readJson("msync.v1.updateAlerts", { enabled: false, lastCheckedAtMs: 0 });
  return {
    enabled: Boolean(cfg?.enabled),
    lastCheckedAtMs: Number(cfg?.lastCheckedAtMs) || 0,
  };
}

export function saveUpdateAlertsConfig(cfg) {
  writeJson("msync.v1.updateAlerts", {
    enabled: Boolean(cfg?.enabled),
    lastCheckedAtMs: Number(cfg?.lastCheckedAtMs) || 0,
  });
}

const START_TAB_KEY = "msync.v1.startTab";

export function loadStartTab() {
  const saved = localStorage.getItem(START_TAB_KEY);
  return saved === "library" ? "library" : "home";
}

export function saveStartTab(tab) {
  localStorage.setItem(START_TAB_KEY, tab === "library" ? "library" : "home");
}

export function loadProfileRecentSearches(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.recentSearches`, []);
  return Array.isArray(list) ? list.slice(0, 6) : [];
}

export function saveProfileRecentSearches(profileId, list) {
  writeJson(`msync.v1.profile.${profileId}.recentSearches`, Array.isArray(list) ? list.slice(0, 6) : []);
}

const ONBOARDING_SEEN_KEY = "msync.v1.onboardingSeen";

export function loadOnboardingSeen() {
  return localStorage.getItem(ONBOARDING_SEEN_KEY) === "1";
}

export function saveOnboardingSeen(seen = true) {
  if (seen) localStorage.setItem(ONBOARDING_SEEN_KEY, "1");
  else localStorage.removeItem(ONBOARDING_SEEN_KEY);
}

const LANG_KEY = "msync.v1.lang";

export function loadLanguage() {
  const saved = localStorage.getItem(LANG_KEY);
  if (saved) return normalizeLanguage(saved);
  return detectDefaultLanguage();
}

export function saveLanguage(lang) {
  localStorage.setItem(LANG_KEY, normalizeLanguage(lang));
}

export function loadDownloadPrefs(profileId) {
  const cfg = readJson(`msync.v1.profile.${profileId}.downloadPrefs`, {
    autoDownloadNewChapters: false,
    autoDeleteReadDownloads: false,
  });
  return {
    autoDownloadNewChapters: Boolean(cfg?.autoDownloadNewChapters),
    autoDeleteReadDownloads: Boolean(cfg?.autoDeleteReadDownloads),
  };
}

export function saveDownloadPrefs(profileId, prefs) {
  writeJson(`msync.v1.profile.${profileId}.downloadPrefs`, {
    autoDownloadNewChapters: Boolean(prefs?.autoDownloadNewChapters),
    autoDeleteReadDownloads: Boolean(prefs?.autoDeleteReadDownloads),
  });
}

export function loadAutoBackupConfig(profileId) {
  const cfg = readJson(`msync.v1.profile.${profileId}.autoBackup`, {
    interval: "daily", // "off" | "daily" | "weekly"
    maxKeep: 5,
    lastBackupAtMs: 0,
  });
  const validIntervals = new Set(["off", "daily", "weekly"]);
  return {
    interval: validIntervals.has(cfg?.interval) ? cfg.interval : "daily",
    maxKeep: Math.max(1, Math.min(10, Number(cfg?.maxKeep) || 5)),
    lastBackupAtMs: Number(cfg?.lastBackupAtMs) || 0,
  };
}

export function saveAutoBackupConfig(profileId, cfg) {
  const validIntervals = new Set(["off", "daily", "weekly"]);
  writeJson(`msync.v1.profile.${profileId}.autoBackup`, {
    interval: validIntervals.has(cfg?.interval) ? cfg.interval : "daily",
    maxKeep: Math.max(1, Math.min(10, Number(cfg?.maxKeep) || 5)),
    lastBackupAtMs: Number(cfg?.lastBackupAtMs) || 0,
  });
}

const GRID_COLUMNS_KEY = "msync.v1.gridColumns";

export function loadGridColumns() {
  const n = Number(localStorage.getItem(GRID_COLUMNS_KEY));
  return Number.isFinite(n) && n >= 2 && n <= 8 ? Math.trunc(n) : 0; // 0 = Auto
}

export function saveGridColumns(cols) {
  const n = Number(cols);
  if (Number.isFinite(n) && n >= 2 && n <= 8) {
    localStorage.setItem(GRID_COLUMNS_KEY, String(Math.trunc(n)));
  } else {
    localStorage.removeItem(GRID_COLUMNS_KEY);
  }
}

const USAGE_STATS_KEY = "msync.v1.usageStats";
let usageStatsOffUntilReload = false;

/** Anonymous usage stats are on unless the user turned them off. */
export function loadUsageStatsEnabled() {
  return !usageStatsOffUntilReload && localStorage.getItem(USAGE_STATS_KEY) !== "0";
}

/** Returns false when the choice could not be stored. An "off" still counts until the app reloads. */
export function saveUsageStatsEnabled(enabled) {
  usageStatsOffUntilReload = !enabled;
  try {
    localStorage.setItem(USAGE_STATS_KEY, enabled ? "1" : "0");
    return true;
  } catch {
    return false;
  }
}

const BIOMETRIC_LOCK_KEY = "msync.v1.biometricLock";

export function loadBiometricLockEnabled() {
  return localStorage.getItem(BIOMETRIC_LOCK_KEY) === "1";
}

export function saveBiometricLockEnabled(enabled) {
  if (enabled) localStorage.setItem(BIOMETRIC_LOCK_KEY, "1");
  else localStorage.removeItem(BIOMETRIC_LOCK_KEY);
}


