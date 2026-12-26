import { ProfileSessionController } from "../../../packages/core-ts/src/index.mjs";
import { loadMsyncWasm, unwrapEnvelope } from "./wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
} from "./readerPrefs.mjs";
import {
  getOrCreateDeviceId,
  hydrateProfileDataFromIdb,
  loadTheme,
  saveTheme,
  loadStartTab,
  saveStartTab,
  loadOnboardingSeen,
  saveOnboardingSeen,
  loadRegistry,
  saveRegistry,
  peekProfileLibrary,
  saveProfileLibrary,
  loadProfileProgress,
  saveProfileProgress,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  loadProfileRecentSearches,
  saveProfileRecentSearches,
  loadProfileInstalledPlugins,
  loadProfileCategories,
  loadProfileTracks,
  loadUpdateAlertsConfig,
  saveUpdateAlertsConfig,
  loadLanguage,
  saveLanguage,
  loadProviderConfig,
  saveProviderConfig,
  loadGridColumns,
  saveGridColumns,
  loadBiometricLockEnabled,
  saveBiometricLockEnabled,
  loadUsageStatsEnabled,
  saveUsageStatsEnabled,
} from "./store.mjs";
import { applyTranslationsToDocument, getLanguageMeta, t } from "./i18n.mjs";
import {
  VIEW_TITLES,
  bytesToBase64,
  detectDeviceDownloadRecommendation,
  escapeHtml,
  extractClipboardSourceUrl,
  getAndroidDistributionFlavor,
  getOnlineProviderBinding,
  isAndroidBiometricAvailable,
  isApkExtensionsSupported,
  isNativeAndroidRuntime,
  isNativeAppRuntime,
  requestAndroidBiometricAuth,
  setApkExtensionsOptedIn,
  shouldGuideToAddSource,
} from "./modules/runtime.mjs";
import { createUsageStats, resolveUsageStatsTarget } from "./modules/usageStats.mjs";
import { observeLazyCovers } from "./modules/coverLoader.mjs";
import { createDropdownMenu } from "./modules/dropdownMenu.mjs";
import {
  MIGRATION_DISMISS_KEY,
  PRIMARY_WEB_ORIGIN,
  buildMigrationSnapshot,
  getOriginMigrationState,
  restoreMigrationSnapshot,
} from "./modules/domainMigration.mjs";
import {
  createCanonicalLibraryController,
  getWorkProgressSummary,
  mergeWorksIntoPrimary,
  toCanonicalWorkPayload,
} from "./modules/canonicalLibrary.mjs";
import { createLibraryView } from "./modules/libraryView.mjs";
import { createHomeSearchView } from "./modules/homeSearchView.mjs";
import { createWorkDetailView } from "./modules/workDetailView.mjs";
import { createProfileVaultView } from "./modules/profileVaultView.mjs";
import { createReaderManager } from "./modules/readerManager.mjs";
import { createSyncManager } from "./modules/syncManager.mjs";
import { createPluginsManager } from "./modules/pluginsManager.mjs";
import { createDownloadManager } from "./modules/downloadManager.mjs";
import {
  createSocialManager,
  getCatalogContribChoice,
  isCatalogAutoContributeEnabled,
  profileAllowsAutoContribution,
  setCatalogAutoContributeEnabled,
} from "./modules/socialManager.mjs";
import { createTrackersManager } from "./modules/trackersManager.mjs";
import { createApkExtensionsManager } from "./modules/apkExtensionsManager.mjs";
import { createCreatorsManager } from "./modules/creatorsManager.mjs";
import { createBackupManager } from "./modules/backupManager.mjs";
import { createMigrationManager } from "./modules/migrationManager.mjs";
import { createSourceAssistant } from "./modules/sourceAssistant.mjs";
import { isHapticsEnabled, setHapticsEnabled, triggerHaptic } from "./modules/haptics.mjs";
import { computeReadingStats, formatReadingWrappedText } from "./modules/readingStats.mjs";
import { saveSavedSearch, saveSourceGroup } from "./modules/searchGroups.mjs";

const initialStartTab = loadStartTab();

const VALID_THEMES = {
  charcoal: { meta: "#202124", light: false },
  amoled: { meta: "#000000", light: false },
  paper: { meta: "#FFF8E8", light: true },
  catppuccin: { meta: "#1e1e2e", light: false },
  nord: { meta: "#2e3440", light: false },
  tokyonight: { meta: "#1a1b26", light: false },
};

const state = {
  bridge: null,
  session: null,
  deviceId: getOrCreateDeviceId(),
  activeView: initialStartTab,
  previousView: initialStartTab,
  homeActivityTab: "updates",
  browseTab: "online",
  searchScope: "all",
  searchQuery: "",
  activeSourceGroupId: null,
  statusFilter: "all",
  selectedCategory: "",
  libraryLayout: "compact",
  gridColumns: loadGridColumns(),
  sortBy: "title",
  incognitoMode: false,
  selectedWorkId: null,
  selectionMode: false,
  selectedWorkIds: new Set(),
  selectedTags: new Set(),
  pendingTachibk: null,
  pinBuffer: "",
  detailWorkId: null,
  detailWork: null,
  anchorCatalog: null,
  homeDirty: true,
  libraryDirty: true,
  searchDirty: true,
  homeRendered: false,
  libraryRendered: false,
  searchRendered: false,
  syncLoadingMessage: "",
  reader: {
    title: "",
    mode: "webtoon",
    pageIndex: 0,
    urls: [],
    meta: null,
    looseFiles: null,
    chapterQueue: null,
    chapterQueueIndex: -1,
    preloadedNext: null,
    prefs: normalizeReaderPrefs(),
  },
};

const $ = (id) => document.getElementById(id);

function showToast(message) {
  const el = $("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.remove("show"), 2800);
}

function showConfirmSheet({ title = "Confirm Action", message = "", confirmLabel = "Confirm" } = {}) {
  const modal = $("modal-confirm-sheet");
  if (!modal) {
    return Promise.resolve(window.confirm(message || title));
  }
  return new Promise((resolve) => {
    const titleEl = $("confirm-sheet-title");
    const msgEl = $("confirm-sheet-message");
    const okBtn = $("btn-confirm-sheet-ok");
    const cancelBtn = $("btn-confirm-sheet-cancel");
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (okBtn) okBtn.textContent = confirmLabel;

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      modal.classList.remove("open");
      okBtn?.removeEventListener("click", onOk);
      cancelBtn?.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      resolve(val);
    };
    const onOk = () => {
      triggerHaptic("light");
      finish(true);
    };
    const onCancel = () => {
      triggerHaptic("tick");
      finish(false);
    };
    const onBackdrop = (ev) => {
      if (ev.target === modal) finish(false);
    };

    okBtn?.addEventListener("click", onOk);
    cancelBtn?.addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    triggerHaptic("light");
    modal.classList.add("open");
  });
}

function applyTheme(theme) {
  const normalized = VALID_THEMES[theme] ? theme : "charcoal";
  const cfg = VALID_THEMES[normalized];
  if (normalized === "charcoal") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", normalized);
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", cfg.meta);
  }
  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.themePick === normalized));
  });
  try {
    const bridge = window.__MSYNC_ANDROID_BRIDGE__;
    if (typeof bridge?.setThemeSurface === "function") {
      bridge.setThemeSurface(cfg.light, cfg.meta);
    } else {
      bridge?.setThemeMode?.(cfg.light);
    }
  } catch {
    // ignore outside native Android
  }
  saveTheme(normalized);
}

function applyGridColumns(cols) {
  const n = Number(cols);
  state.gridColumns = Number.isFinite(n) && n >= 2 && n <= 8 ? Math.trunc(n) : 0;
  saveGridColumns(state.gridColumns);
  const grid = $("library-grid");
  if (grid) {
    if (state.gridColumns >= 2) {
      grid.classList.add("custom-cols");
      grid.style.setProperty("--lib-cols", String(state.gridColumns));
    } else {
      grid.classList.remove("custom-cols");
      grid.style.removeProperty("--lib-cols");
    }
  }
  if ($("library-cols-range")) {
    $("library-cols-range").value = String(state.gridColumns >= 2 ? state.gridColumns : 1);
  }
  if ($("library-cols-val")) {
    $("library-cols-val").textContent = state.gridColumns >= 2 ? `${state.gridColumns} cols` : "Auto";
  }
}

const usageStats = createUsageStats({
  target: resolveUsageStatsTarget({
    doc: document,
    hostname: window.location.hostname,
    isNativeApp: isNativeAppRuntime(),
    nativeBridge: window.__MSYNC_ANDROID_BRIDGE__,
  }),
  nativeBridge: window.__MSYNC_ANDROID_BRIDGE__,
  getProfile: () => state.session?.activeProfile || null,
  isIncognito: () => state.incognitoMode,
  isEnabled: loadUsageStatsEnabled,
  nav: navigator,
  fetchFn: (...args) => fetch(...args),
});

function renderUsageStatsRow() {
  if ($("btn-toggle-usage-stats")) $("btn-toggle-usage-stats").hidden = !usageStats.isAvailable;
  $("btn-toggle-usage-stats")?.setAttribute("aria-checked", String(loadUsageStatsEnabled()));
}

function setIncognitoMode(enabled) {
  state.incognitoMode = Boolean(enabled);
  usageStats.syncNativeTelemetry();
  if ($("btn-incognito-pill")) $("btn-incognito-pill").hidden = !state.incognitoMode;
  $("btn-toggle-incognito")?.setAttribute("aria-checked", String(state.incognitoMode));
  try {
    if (state.incognitoMode) {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(true);
    } else if (!state.session?.getActiveProfile?.()?.isPrivate) {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(false);
    }
  } catch {
    // ignore outside native Android
  }
}

function getLocalizedViewTitle(viewId) {
  const lang = loadLanguage();
  const keyMap = {
    home: "navHome",
    library: "navLibrary",
    browse: "navBrowse",
    search: "navSearch",
  };
  return keyMap[viewId] ? t(keyMap[viewId], lang) : VIEW_TITLES[viewId] || "Komikumo";
}

function applyLanguage(lang) {
  const normalized = applyTranslationsToDocument(lang);
  saveLanguage(normalized);
  const titleEl = $("topbar-title");
  if (titleEl) titleEl.textContent = getLocalizedViewTitle(state.activeView);
}

function syncStartTabControls() {
  const startTab = loadStartTab();
  document.querySelectorAll("[data-start-tab]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.startTab === startTab));
  });
}

function setAccountSubPane(subPane = "main") {
  const lang = loadLanguage();
  const panes = {
    main: { el: $("account-pane-main"), title: t("accountTitle", lang) },
    sync: { el: $("account-pane-sync"), title: t("accountCloudSync", lang) },
    vault: { el: $("account-pane-vault"), title: t("accountProfiles", lang) },
    backup: { el: $("account-pane-backup"), title: t("accountBackup", lang) },
    privacy: { el: $("account-pane-privacy"), title: t("accountPrivacy", lang) },
    appearance: { el: $("account-pane-appearance"), title: t("accountAppearance", lang) },
    general: { el: $("account-pane-general"), title: t("accountGeneral", lang) },
    about: { el: $("account-pane-about"), title: t("accountHelpAbout", lang) },
  };
  const target = panes[subPane] ? subPane : "main";
  for (const [key, cfg] of Object.entries(panes)) {
    if (cfg.el) cfg.el.hidden = key !== target;
  }
  const titleEl = $("account-sheet-title");
  if (titleEl) titleEl.textContent = panes[target].title;
  const backLabel = $("account-back-label");
  if (backLabel) {
    backLabel.textContent = target === "main" ? getLocalizedViewTitle(state.activeView) : t("accountTitle", lang);
  }
  if (target === "main") {
    const activeTheme = document.querySelector('[data-theme-pick][aria-pressed="true"] .account-row-text');
    if ($("account-theme-meta")) $("account-theme-meta").textContent = activeTheme?.textContent || "";
  } else if (target === "sync") {
    void appCtx.sync?.renderDiagnosticsPanel?.();
  } else if (target === "backup") {
    void appCtx.backups?.renderAutoBackupPanel?.();
  } else if (target === "vault") {
    const bioAvailable = isAndroidBiometricAvailable();
    if ($("vault-biometric-card")) $("vault-biometric-card").hidden = !bioAvailable;
    if ($("biometric-lock-toggle")) $("biometric-lock-toggle").checked = loadBiometricLockEnabled();
  }
}

function openAccountSheet(subPane = "main") {
  renderStatusFooter();
  syncStartTabControls();
  setAccountSubPane(subPane);
  $("modal-account")?.classList.add("open");
}

function closeAccountSheet() {
  $("modal-account")?.classList.remove("open");
}

function goBackInAccount() {
  if ($("account-pane-main")?.hidden) setAccountSubPane("main");
  else closeAccountSheet();
}

function openDownloadsModal() {
  const modal = $("modal-downloads");
  if (!modal) return;
  const rec = detectDeviceDownloadRecommendation();
  const targetPlatform =
    rec.os === "android"
      ? "android"
      : rec.os === "windows" || rec.os === "macos" || rec.os === "linux" || rec.os === "desktop"
        ? "desktop"
        : "web";
  modal.querySelectorAll("[data-download-platform]").forEach((row) => {
    const plat = row.dataset.downloadPlatform;
    const isRec = plat === targetPlatform;
    row.classList.toggle("active", isRec);
    const badge = row.querySelector("[data-rec-badge]");
    if (badge) badge.hidden = !isRec;
  });
  const noteEl = $("downloads-recommended-note");
  if (noteEl) {
    noteEl.innerHTML = `Detected <strong>${escapeHtml(rec.osLabel)}</strong> — ${escapeHtml(rec.note)} · <a href="./privacy.html" target="_blank" rel="noopener">Privacy Policy</a>`;
  }
  modal.classList.add("open");
}

function switchView(rawViewId) {
  // Backward-compatible aliases so existing sync/reader/migrate callers keep working seamlessly.
  if (rawViewId === "vault") {
    openAccountSheet("sync");
    return;
  }
  if (rawViewId === "migrate") {
    openAccountSheet("backup");
    return;
  }
  const viewId = rawViewId === "sources" ? "browse" : rawViewId;
  if (viewId === "reader") {
    if (state.activeView !== "reader") {
      state.previousView = state.activeView;
    }
    document.body.classList.add("immersive-reader");
    setNativeKeepScreenOn(true);
    setNativeVolumeKeysEnabled(Boolean(state.reader?.prefs?.volumeKeysTurnPages));
  } else {
    document.body.classList.remove("immersive-reader");
    document.body.classList.remove("reader-chrome-hidden");
    setNativeKeepScreenOn(false);
    setNativeImmersiveMode(false);
    setNativeVolumeKeysEnabled(false);
  }

  state.activeView = viewId;
  usageStats.countView(viewId);
  if (viewId !== "library" && state.selectionMode) {
    state.selectionMode = false;
    state.selectedWorkIds.clear();
  }
  if ($("library-bulk-bar")) {
    $("library-bulk-bar").hidden = !(state.selectionMode && viewId === "library");
  }
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewId}`));
  document.querySelectorAll("[data-view]").forEach((btn) => {
    if (btn.dataset.view === viewId) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  });

  const titleEl = $("topbar-title");
  if (titleEl) titleEl.textContent = getLocalizedViewTitle(viewId);
  const tools = $("library-topbar-tools");
  if (tools) tools.hidden = viewId !== "library";

  renderTopbarSubtitle();

  const needsHomeRender = viewId === "home" && (state.homeDirty || !state.homeRendered);
  const needsLibraryRender = viewId === "library" && (state.libraryDirty || !state.libraryRendered);
  const needsSearchRender = viewId === "search" && (state.searchDirty || !state.searchRendered);

  if (needsHomeRender || needsLibraryRender || needsSearchRender) {
    // Let the browser paint the active tab highlight and view switch immediately before heavy DOM work.
    requestAnimationFrame(() => {
      if (state.activeView !== viewId) return;
      if (viewId === "home" && (state.homeDirty || !state.homeRendered)) {
        state.homeDirty = false;
        state.homeRendered = true;
        renderHome();
      } else if (viewId === "library" && (state.libraryDirty || !state.libraryRendered)) {
        state.libraryDirty = false;
        state.libraryRendered = true;
        renderLibrary();
      } else if (viewId === "search" && (state.searchDirty || !state.searchRendered)) {
        state.searchDirty = false;
        state.searchRendered = true;
        renderSearchView();
      }
    });
  } else if (viewId === "browse") {
    renderBrowseSummary();
    if (typeof appCtx !== "undefined") appCtx?.plugins?.maybeAutoLoadBrowseFeed?.();
  }
}

function getActiveProfile() {
  return state.session ? state.session.activeProfile : { profileId: "default", displayName: "Main", authPolicy: "NONE" };
}

function getLibrary() {
  return peekProfileLibrary(getActiveProfile().profileId);
}

function setLibrary(works) {
  saveProfileLibrary(getActiveProfile().profileId, works);
  state.homeDirty = true;
  state.libraryDirty = true;
  state.searchDirty = true;
  appCtx?.sync?.scheduleAutoPush?.("library");
}

function setProgress(profileId, progressMap) {
  saveProfileProgress(profileId, progressMap);
  state.homeDirty = true;
  state.libraryDirty = true;
  state.searchDirty = true;
  appCtx?.sync?.scheduleAutoPush?.("progress");
}

function renderTopbarSubtitle() {
  const el = $("topbar-subtitle");
  if (!el) return;
  let text = "";
  if (state.activeView === "library") {
    const count = getLibrary().length;
    text = count > 0 ? String(count) : "";
  } else if (state.activeView === "reader" && state.reader.urls.length) {
    text = `${state.reader.pageIndex + 1} / ${state.reader.urls.length}`;
  }
  el.textContent = text;
  el.hidden = !text;
}

function isSyncConfiguredForProfile(profileId) {
  const syncCfg = loadProfileSyncConfig(profileId);
  return Boolean(
    ((syncCfg?.backend === "glc_drive" || syncCfg?.backend === "glc") &&
      (syncCfg.glcAccessToken || syncCfg.password || syncCfg.baseUrl)) ||
      (syncCfg?.backend === "webdav" && syncCfg.baseUrl) ||
      (syncCfg?.backend === "s3" && (syncCfg.s3Bucket || syncCfg.baseUrl)),
  );
}

function renderProfileHeader() {
  const active = getActiveProfile();
  const ns = state.session ? `${state.session.activeSyncDevicesPrefix}/` : "devices/";
  const isConfigured = isSyncConfiguredForProfile(active.profileId);
  const syncCfg = loadProfileSyncConfig(active.profileId);
  const initial = (active.displayName || "M").trim().charAt(0).toUpperCase() || "M";
  if ($("active-profile-name")) $("active-profile-name").textContent = active.displayName;
  if ($("active-profile-ns")) {
    $("active-profile-ns").textContent = isConfigured
      ? syncCfg.glcAccountEmail || "Cloud Sync"
      : "Offline";
  }
  if ($("sync-namespace-display")) $("sync-namespace-display").textContent = ns;
  if ($("btn-quick-lock")) $("btn-quick-lock").hidden = active.profileId === "default" || active.authPolicy === "NONE";
  if ($("topbar-avatar-initial")) $("topbar-avatar-initial").textContent = initial;
  if ($("rail-avatar-initial")) $("rail-avatar-initial").textContent = initial;
  if ($("account-avatar-initial")) $("account-avatar-initial").textContent = initial;
  if ($("account-profile-name")) $("account-profile-name").textContent = active.displayName;
  renderStatusFooter();
}

function renderStatusFooter() {
  const active = getActiveProfile();
  const syncCfg = loadProfileSyncConfig(active.profileId);
  const backendMap = {
    glc_drive: "GLC Sync",
    glc: "GLC Sync",
    webdav: "WebDAV",
    s3: "S3 / R2",
    none: "Offline",
  };
  const isConfigured = isSyncConfiguredForProfile(active.profileId);
  const backendLabel = isConfigured ? backendMap[syncCfg.backend] || "Cloud Sync" : "Offline";
  const autoState = typeof appCtx !== "undefined" ? appCtx?.sync?.getAutoSyncState?.() : null;
  const syncPhaseLabel =
    autoState?.phase === "syncing"
      ? " · Syncing…"
      : autoState?.phase === "pending"
        ? " · Saving…"
        : "";

  const syncText = $("status-bar-sync");
  if (syncText) {
    syncText.textContent = isConfigured
      ? `${syncCfg.glcAccountEmail ? `${syncCfg.glcAccountEmail} · ` : ""}${backendLabel}${syncPhaseLabel}`
      : `${backendLabel} · ${active.displayName}`;
  }
  const syncDot = $("topbar-sync-dot");
  if (syncDot) {
    syncDot.classList.toggle("configured", isConfigured);
    syncDot.classList.toggle("error", autoState?.phase === "error");
  }
  const syncBtn = $("btn-topbar-sync");
  if (syncBtn) {
    syncBtn.classList.toggle("syncing", autoState?.phase === "syncing");
    syncBtn.setAttribute(
      "aria-label",
      autoState?.phase === "syncing" ? "Syncing library…" : "Sync now",
    );
  }
  const accSub = $("account-sync-subtitle");
  if (accSub) {
    accSub.textContent =
      isConfigured && syncCfg.glcAccountEmail
        ? `${syncCfg.glcAccountEmail}${syncPhaseLabel}`
        : isConfigured
          ? `${backendLabel}${syncPhaseLabel}`
          : "Offline";
  }
  const accSyncBadge = $("account-sync-badge");
  if (accSyncBadge) accSyncBadge.textContent = isConfigured ? backendLabel : "Offline";
  const accSignInBtn = $("btn-account-glc-signin");
  if (accSignInBtn) accSignInBtn.hidden = isConfigured;
  const accProfilesBadge = $("account-profiles-badge");
  if (accProfilesBadge && state.session) {
    const visibleCount = (state.session.visibleProfiles || []).length;
    accProfilesBadge.textContent = String(visibleCount);
  }

  const dot = $("footer-sync-dot");
  if (dot) {
    dot.classList.toggle("ready", Boolean(state.bridge));
  }
  const titlesEl = $("status-bar-titles");
  if (titlesEl) {
    const count = getLibrary().length;
    titlesEl.textContent = `${count} ${count === 1 ? "title" : "titles"}`;
  }
  const coreEl = $("status-bar-core");
  const accCoreEl = $("account-core-version");
  if (state.bridge?.coreInfo) {
    try {
      const info = unwrapEnvelope(state.bridge.coreInfo());
      if (info?.version) {
        const label = `msync-core v${info.version}`;
        if (coreEl) coreEl.textContent = label;
        if (accCoreEl) accCoreEl.textContent = label;
      }
    } catch {
      // keep default label
    }
  }
}

/* ---------- EXTRACTED VIEW & LIBRARY CONTROLLERS (DELEGATION WRAPPERS) ---------- */
function renderLibrary() {
  state.libraryDirty = false;
  state.libraryRendered = true;
  return libraryView.renderLibrary();
}
function renderHome() {
  state.homeDirty = false;
  state.homeRendered = true;
  return homeSearchView.renderHome();
}
function renderBrowseSummary() { return homeSearchView.renderBrowseSummary(); }
function renderSearchView() {
  state.searchDirty = false;
  state.searchRendered = true;
  return homeSearchView.renderSearchView();
}
function loadAnchorCatalogOnce() { return homeSearchView.loadAnchorCatalogOnce(); }
function openWorkDetail(work, opts) { return workDetailView.openWorkDetail(work, opts); }
function markNextChapterReadForWork(workId) { return canonical.markNextChapterReadForWork(workId); }
function markNextChapterReadForSelected() { return canonical.markNextChapterReadForSelected(); }
function enrichActiveLibraryFromCatalog(cat) { return canonical.enrichActiveLibraryFromCatalog(cat); }
function upsertWorkWithCanonicalMatch(works, cand) { return canonical.upsertWorkWithCanonicalMatch(works, cand); }
function splitMergedWork(workId) { return canonical.splitMergedWork(workId); }
function handleTachibkFile(file) { return profileVaultView.handleTachibkFile(file); }
function handleTachibkBytes(bytes, label) { return profileVaultView.handleTachibkBytes(bytes, label); }
function updateNormalizerLab() { return profileVaultView.updateNormalizerLab(); }
function renderVault() { return profileVaultView.renderVault(); }
function lockToSafeProfile() { return profileVaultView.lockToSafeProfile(); }
function openPinModal() { return profileVaultView.openPinModal(); }
function renderPinDots() { return profileVaultView.renderPinDots(); }
function submitPinUnlock() { return profileVaultView.submitPinUnlock(); }

async function triggerQuickSync() {
  const active = getActiveProfile();
  if (!isSyncConfiguredForProfile(active.profileId)) {
    openAccountSheet("sync");
    showToast("Configure GLC Drive, WebDAV, or S3 to sync across devices");
    return;
  }
  const btn = $("btn-topbar-sync");
  btn?.classList.add("syncing");
  try {
    await pullSyncPeers();
    await pushSyncSnapshot();
    if (state.activeView === "library") renderLibrary();
    else state.libraryDirty = true;
    if (state.activeView === "home") renderHome();
    else state.homeDirty = true;
  } finally {
    btn?.classList.remove("syncing");
  }
}

function onActiveProfileChanged({ skipInitialActiveRender = false } = {}) {
  const profileId = getActiveProfile().profileId;
  state.searchQuery = "";
  state.selectedCategory = "";
  state.selectionMode = false;
  state.selectedWorkIds.clear();
  state.homeDirty = true;
  state.libraryDirty = true;
  state.searchDirty = true;
  if ($("global-search-input")) $("global-search-input").value = "";
  resetReaderOnProfileSwitch();
  hydrateReaderPrefs();
  renderSyncWifiOnlySwitch();
  usageStats.syncNativeTelemetry();
  usageStats.countView(state.activeView);

  const renderActiveViewOnly = () => {
    renderProfileHeader();
    hydrateSyncForm();
    if (!skipInitialActiveRender) {
      if (state.activeView === "home") renderHome();
      else if (state.activeView === "library") renderLibrary();
      else if (state.activeView === "search") renderSearchView();
      else if (state.activeView === "browse") renderBrowseSummary();
    }
    // Defer secondary hidden panels off the critical boot/profile-switch frame.
    setTimeout(() => {
      if (getActiveProfile().profileId !== profileId) return;
      renderBrowseSummary();
      renderVault();
      renderOfflineCbzShelf();
      renderPortablePluginsPanel();
      plugins?.renderChapterUpdateCategoryFilter?.();
      plugins?.renderDeadSourceAlerts?.();
      downloads?.hydrateDownloadPrefs?.();
      downloads?.refreshOfflineIndex?.();
      trackers?.renderTrackerIntegrationsPanel?.();
    }, 0);
  };

  renderActiveViewOnly();
  void hydrateProfileDataFromIdb(profileId).then((hydrated) => {
    if (hydrated && getActiveProfile().profileId === profileId) {
      state.homeDirty = true;
      state.libraryDirty = true;
      state.searchDirty = true;
      if (state.activeView === "home") renderHome();
      else if (state.activeView === "library") renderLibrary();
      else if (state.activeView === "search") renderSearchView();
    }
  });
}

function showNativeNotification(channel, id, title, body) {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.showNotification === "function") {
      window.__MSYNC_ANDROID_BRIDGE__.showNotification(
        String(channel || "updates"),
        Number(id) || 2001,
        String(title || "Komikumo"),
        String(body || ""),
      );
      return true;
    }
  } catch {
    // ignore outside native Android
  }
  return false;
}

function updateNativeDownloadProgress(active, title, body, progress, max) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.updateDownloadProgress?.(
      Boolean(active),
      String(title || ""),
      String(body || ""),
      Number(progress) || 0,
      Number(max) || 0,
    );
  } catch {
    // ignore outside native Android
  }
}

function requestNativeNotificationPermission() {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.requestNotificationPermission === "function") {
      window.__MSYNC_ANDROID_BRIDGE__.requestNotificationPermission();
      return true;
    }
  } catch {
    // ignore outside native Android
  }
  return false;
}

function setNativeKeepScreenOn(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setKeepScreenOn?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

function setNativeImmersiveMode(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setImmersiveMode?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

function setNativeVolumeKeysEnabled(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setVolumeKeysEnabled?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

const SKIPPED_UPDATE_TAG_KEY = "msync.v1.skippedUpdateTag";
let pendingUpdateInfo = null;
let appUpdateDownloading = false;

function getSkippedUpdateTag() {
  try {
    return localStorage.getItem(SKIPPED_UPDATE_TAG_KEY) || "";
  } catch {
    return "";
  }
}

function setSkippedUpdateTag(tag) {
  try {
    if (tag) localStorage.setItem(SKIPPED_UPDATE_TAG_KEY, String(tag));
    else localStorage.removeItem(SKIPPED_UPDATE_TAG_KEY);
  } catch {
    // ignore storage errors
  }
}

function formatBytesMb(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return "";
  return `${(n / 1_048_576).toFixed(1)} MB`;
}

function tr(key, vars = null) {
  let s = t(key, state.lang || "en");
  if (vars && typeof vars === "object") {
    for (const [k, v] of Object.entries(vars)) {
      s = s.replaceAll(`{${k}}`, String(v ?? ""));
    }
  }
  return s;
}

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith("**") && raw.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = raw.slice(2, -2);
      parent.appendChild(strong);
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      const code = document.createElement("code");
      code.textContent = raw.slice(1, -1);
      code.style.cssText = "font-size:0.9em; padding:1px 5px; border-radius:4px; background:var(--surface-2, rgba(255,255,255,0.08));";
      parent.appendChild(code);
    }
    lastIdx = match.index + raw.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

function renderReleaseNotesMarkdown(container, markdownText) {
  container.textContent = "";
  const lines = String(markdownText || "").replace(/\r\n/g, "\n").split("\n");
  let listEl = null;
  const flushList = () => {
    if (listEl) {
      container.appendChild(listEl);
      listEl = null;
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      flushList();
      const h = document.createElement("div");
      h.style.cssText = "font-weight:700; margin:8px 0 4px; font-size:13px;";
      appendInlineMarkdown(h, headingMatch[1]);
      container.appendChild(h);
      continue;
    }
    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      if (!listEl) {
        listEl = document.createElement("ul");
        listEl.style.cssText = "margin:4px 0 8px; padding-left:18px; display:flex; flex-direction:column; gap:4px;";
      }
      const li = document.createElement("li");
      appendInlineMarkdown(li, bulletMatch[1]);
      listEl.appendChild(li);
      continue;
    }
    flushList();
    const p = document.createElement("p");
    p.style.cssText = "margin:0 0 6px;";
    appendInlineMarkdown(p, line);
    container.appendChild(p);
  }
  flushList();
}

function renderHomeAppUpdateBanner(info = pendingUpdateInfo) {
  const banner = $("home-app-update-banner");
  if (!banner) return;
  if (!info?.hasUpdate || !info?.latestTag || getSkippedUpdateTag() === info.latestTag) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  const version = info.latestVersion ? `v${info.latestVersion}` : info.latestTag;
  const sizeHint = formatBytesMb(info.assetSizeBytes);
  const titleText = tr("updateBannerTitle", { version });
  const subText = tr("updateBannerSub", {
    current: info.currentVersion || "",
    size: sizeHint ? ` · ${sizeHint}` : "",
  });
  banner.hidden = false;
  banner.innerHTML = `
    <div style="min-width:0; flex:1 1 200px;">
      <div style="font-weight:700; font-size:13.5px;">${escapeHtml(titleText)}</div>
      <div class="muted" style="font-size:12px; margin-top:2px;">${escapeHtml(subText)}</div>
    </div>
    <div class="row" style="gap:6px; flex-shrink:0;">
      <button class="btn btn-primary btn-sm" type="button" data-app-upd-open="1">${escapeHtml(tr("updateWhatsNewBtn"))}</button>
      <button class="btn btn-ghost btn-sm" type="button" data-app-upd-skip="1" aria-label="${escapeHtml(tr("updateSkipBtn"))}">×</button>
    </div>
  `;
  banner.querySelector("[data-app-upd-open]")?.addEventListener("click", () => {
    triggerHaptic("light");
    openAppUpdateSheet(info);
  });
  banner.querySelector("[data-app-upd-skip]")?.addEventListener("click", () => {
    triggerHaptic("tick");
    setSkippedUpdateTag(info.latestTag);
    banner.hidden = true;
    banner.innerHTML = "";
  });
}

function renderDomainMigrationBanner() {
  const banner = $("home-domain-migration-banner");
  if (!banner) return;
  const dismissed = (() => {
    try {
      return window.sessionStorage?.getItem(MIGRATION_DISMISS_KEY) === "1";
    } catch {
      return false;
    }
  })();
  const migration = getOriginMigrationState({
    hostname: window.location?.hostname || "",
    search: window.location?.search || "",
    isNativeAndroid: isNativeAndroidRuntime(),
    isNativeTauri: Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__),
    storage: window.localStorage,
    dismissed,
  });

  if (migration.mode === "none") {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }

  const isId = loadLanguage() === "id";
  banner.hidden = false;

  if (migration.mode === "import") {
    banner.innerHTML = `
      <div style="min-width:0; flex:1 1 220px;">
        <div style="font-weight:700; font-size:13.5px;">${isId ? "Pulihkan data dari msync-app.glcode.id" : "Restore data from msync-app.glcode.id"}</div>
        <div class="muted" style="font-size:12px; margin-top:2px;">${
          isId
            ? "Pilih file komikumo-migration-backup.json yang baru diunduh untuk memulihkan pustaka, progres baca, kategori, dan plugin lokalmu."
            : "Select your downloaded komikumo-migration-backup.json file to restore your local library, progress, categories, and portable plugins."
        }</div>
      </div>
      <div class="row" style="gap:6px; flex-shrink:0; flex-wrap:wrap;">
        <input type="file" accept="application/json,.json" data-mig-file="1" hidden />
        <button class="btn btn-primary btn-sm" type="button" data-mig-import-btn="1">${isId ? "Pilih File Migrasi" : "Choose Migration File"}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-mig-dismiss="1" aria-label="Dismiss">×</button>
      </div>
    `;
    const fileInput = banner.querySelector("[data-mig-file]");
    banner.querySelector("[data-mig-import-btn]")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const { restoredKeys } = restoreMigrationSnapshot(text, window.localStorage);
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("migrate");
        window.history.replaceState({}, "", cleanUrl.toString());
        showToast(
          isId
            ? `Berhasil memulihkan ${restoredKeys} data lokal. Memuat ulang Komikumo…`
            : `Restored ${restoredKeys} local items. Reloading Komikumo…`,
        );
        window.setTimeout(() => window.location.reload(), 650);
      } catch (err) {
        showToast(err?.message || "Failed to import migration snapshot.");
      }
    });
    banner.querySelector("[data-mig-dismiss]")?.addEventListener("click", () => {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("migrate");
      window.history.replaceState({}, "", cleanUrl.toString());
      banner.hidden = true;
      banner.innerHTML = "";
    });
    return;
  }

  const title = isId ? "Komikumo kini hadir di app.komikumo.com" : "Komikumo moved to app.komikumo.com";
  const subtitle = migration.hasLocalData
    ? isId
      ? "Domain lama tetap aktif selama transisi. Ekspor snapshot lokalmu dulu (tanpa kehilangan data) atau sinkronkan via Cloud Sync lalu buka domain baru."
      : "This legacy domain stays active during transition. Export your local snapshot (zero data loss) or sync via Cloud Sync before opening the new domain."
    : isId
      ? "Buka domain resmi baru app.komikumo.com untuk pengalaman Komikumo terbaru."
      : "Switch to the new official domain app.komikumo.com for the latest Komikumo experience.";

  banner.innerHTML = `
    <div style="min-width:0; flex:1 1 220px;">
      <div style="font-weight:700; font-size:13.5px;">${escapeHtml(title)}</div>
      <div class="muted" style="font-size:12px; margin-top:2px;">${escapeHtml(subtitle)}</div>
    </div>
    <div class="row" style="gap:6px; flex-shrink:0; flex-wrap:wrap;">
      ${
        migration.hasLocalData
          ? `<button class="btn btn-primary btn-sm" type="button" data-mig-export="1">${
              isId ? "Ekspor & Buka app.komikumo.com" : "Export & Open app.komikumo.com"
            }</button>`
          : `<a class="btn btn-primary btn-sm" href="${PRIMARY_WEB_ORIGIN}/" rel="noopener">${
              isId ? "Buka app.komikumo.com ↗" : "Open app.komikumo.com ↗"
            }</a>`
      }
      ${
        migration.hasCloudSync
          ? `<a class="btn btn-sm" href="${PRIMARY_WEB_ORIGIN}/" rel="noopener">${
              isId ? "Sudah Sync? Buka Domain Baru ↗" : "Synced? Open New Domain ↗"
            }</a>`
          : ""
      }
      <button class="btn btn-ghost btn-sm" type="button" data-mig-dismiss="1" aria-label="Dismiss">×</button>
    </div>
  `;

  banner.querySelector("[data-mig-export]")?.addEventListener("click", () => {
    try {
      const snap = buildMigrationSnapshot(window.localStorage, window.location.origin);
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "komikumo-migration-backup.json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(
        isId
          ? "Snapshot lokal diunduh. Membuka app.komikumo.com…"
          : "Local snapshot downloaded. Opening app.komikumo.com…",
      );
      window.setTimeout(() => {
        window.open(`${PRIMARY_WEB_ORIGIN}/?migrate=1`, "_blank", "noopener");
      }, 400);
    } catch (err) {
      showToast(err?.message || "Could not export migration snapshot.");
    }
  });

  banner.querySelector("[data-mig-dismiss]")?.addEventListener("click", () => {
    try {
      window.sessionStorage?.setItem(MIGRATION_DISMISS_KEY, "1");
    } catch {
      // ignore storage restrictions
    }
    banner.hidden = true;
    banner.innerHTML = "";
  });
}

function openAppUpdateSheet(info = pendingUpdateInfo) {
  const modal = $("modal-app-update");
  if (!modal || !info) return;
  const verLabel = info.latestVersion ? `v${info.latestVersion}` : info.latestTag || "New Version";
  const sizeHint = formatBytesMb(info.assetSizeBytes);
  if ($("app-update-title")) $("app-update-title").textContent = tr("updateModalTitle", { version: verLabel });
  if ($("app-update-subtitle")) {
    const curText = tr("updateModalCurrent", { current: info.currentVersion || "" });
    const sizeText = sizeHint ? ` · ${tr("updateModalSize", { size: sizeHint })}` : "";
    $("app-update-subtitle").textContent = `${curText}${sizeText}`;
  }
  if ($("app-update-notes")) {
    const rawNotes = String(info.releaseNotes || "").trim();
    renderReleaseNotesMarkdown($("app-update-notes"), rawNotes || tr("updateNotesFallback"));
  }
  const hasDirectApk = Boolean(info.downloadUrl);
  const canInApp = hasDirectApk && Boolean(window.__MSYNC_ANDROID_BRIDGE__?.canInstallInAppUpdate?.());
  const installBtn = $("btn-app-update-install");
  if (installBtn) {
    installBtn.disabled = appUpdateDownloading;
    installBtn.textContent = appUpdateDownloading
      ? tr("updateDownloading")
      : canInApp
        ? tr("updateDownloadInstallBtn")
        : hasDirectApk
          ? tr("updateDownloadApkBtn")
          : tr("updateOpenReleaseBtn");
  }
  const progWrap = $("app-update-progress-wrap");
  if (progWrap && !appUpdateDownloading) progWrap.hidden = true;
  modal.classList.add("open");
}

function startAppUpdateInstall(info = pendingUpdateInfo) {
  const targetUrl = info?.downloadUrl || info?.releaseUrl || "";
  if (!targetUrl) return;
  const bridge = window.__MSYNC_ANDROID_BRIDGE__;
  if (info?.downloadUrl && typeof bridge?.startInAppUpdate === "function" && bridge?.canInstallInAppUpdate?.()) {
    if (appUpdateDownloading) return;
    appUpdateDownloading = true;
    const progWrap = $("app-update-progress-wrap");
    const progFill = $("app-update-progress-fill");
    const progLabel = $("app-update-progress-label");
    const installBtn = $("btn-app-update-install");
    if (progWrap) progWrap.hidden = false;
    if (progFill) progFill.style.width = "4%";
    if (progLabel) progLabel.textContent = tr("updateStartingDownload", { tag: info.latestTag || "" });
    if (installBtn) {
      installBtn.disabled = true;
      installBtn.textContent = tr("updateDownloading");
    }
    window.__MSYNC_ANDROID_APP_UPDATE_PROGRESS__ = (jsonStr) => {
      try {
        const ev = JSON.parse(jsonStr);
        const phase = String(ev?.phase || "");
        const done = Number(ev?.downloadedBytes) || 0;
        const total = Number(ev?.totalBytes) || 0;
        const msg = String(ev?.message || "");
        if (progWrap) progWrap.hidden = false;
        if (progLabel && msg) progLabel.textContent = msg;
        if (progFill) {
          const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : phase === "installing" ? 100 : 25;
          progFill.style.width = `${pct}%`;
        }
        if (phase === "installing") {
          appUpdateDownloading = false;
          triggerHaptic("confirm");
          if (installBtn) {
            installBtn.disabled = false;
            installBtn.textContent = tr("updateInstallAgain");
          }
        } else if (phase === "permission_required") {
          appUpdateDownloading = false;
          triggerHaptic("threshold");
          showToast(msg || tr("updatePermToast"));
          if (installBtn) {
            installBtn.disabled = false;
            installBtn.textContent = tr("updateDownloadInstallBtn");
          }
        } else if (phase === "error" || phase === "unsupported") {
          appUpdateDownloading = false;
          triggerHaptic("reject");
          showToast(msg || tr("updateFailedToast"));
          if (installBtn) {
            installBtn.disabled = false;
            installBtn.textContent = tr("updateRetryBtn");
          }
        }
      } catch {
        // ignore malformed progress payload
      }
    };
    bridge.startInAppUpdate(info.downloadUrl, info.latestTag || info.latestVersion || "update");
    return;
  }
  bridge?.openExternalUrl?.(targetUrl);
}

function checkNativeAppUpdate({ silent = false } = {}) {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.checkAppUpdate !== "function") {
      if (!silent) showToast(tr("updateCheckerUnavailable"));
      return;
    }
    if (!silent) showToast(tr("updateCheckingToast"));
    window.__MSYNC_ANDROID_UPDATE_RESULT__ = (jsonStr) => {
      try {
        const res = JSON.parse(jsonStr);
        const badge = $("account-update-badge");
        if (res?.hasUpdate && res?.latestTag) {
          pendingUpdateInfo = res;
          if (badge) {
            badge.textContent = res.latestTag;
            badge.className = "tag-badge accent";
            badge.hidden = false;
          }
          renderHomeAppUpdateBanner(res);
          if (!silent) {
            setSkippedUpdateTag("");
            renderHomeAppUpdateBanner(res);
            openAppUpdateSheet(res);
          } else if (getSkippedUpdateTag() !== res.latestTag) {
            showToast(tr("updateAvailableToast", { tag: res.latestTag }));
          }
        } else {
          if (badge) {
            badge.textContent = res?.currentVersion ? `v${res.currentVersion}` : tr("updateUpToDateBadge");
            badge.className = "tag-badge";
            badge.hidden = false;
          }
          if (!silent) showToast(tr("updateUpToDateToast", { version: res?.currentVersion || "" }));
        }
      } catch {
        if (!silent) showToast(tr("updateCheckErrorToast"));
      }
    };
    window.__MSYNC_ANDROID_BRIDGE__.checkAppUpdate(Boolean(silent));
  } catch {
    if (!silent) showToast(tr("updateCheckErrorToast"));
  }
}

const appCtx = {
  state,
  $,
  showToast,
  showConfirmSheet,
  getActiveProfile,
  getLibrary,
  setLibrary,
  setProgress,
  getWorkProgressSummary,
  renderLibrary,
  renderHome,
  renderStatusFooter,
  renderTopbarSubtitle,
  syncFilterSheetControls: () => syncFilterSheetControls(),
  onActiveProfileChanged,
  switchView,
  toCanonicalWorkPayload,
  mergeWorksIntoPrimary,
  upsertWorkWithCanonicalMatch,
  openWorkDetail,
  handleTachibkBytes,
  getAndroidDistributionFlavor,
  isApkExtensionsSupported,
  showNativeNotification,
  updateNativeDownloadProgress,
  requestNativeNotificationPermission,
  setNativeImmersiveMode,
  setNativeVolumeKeysEnabled,
};

const canonical = createCanonicalLibraryController(appCtx);
const libraryView = createLibraryView(appCtx);
const homeSearchView = createHomeSearchView(appCtx);
const workDetailView = createWorkDetailView(appCtx);
const profileVaultView = createProfileVaultView(appCtx);
appCtx.canonical = canonical;

const reader = createReaderManager(appCtx);
const sync = createSyncManager(appCtx);
const plugins = createPluginsManager(appCtx);
const apkExt = createApkExtensionsManager(appCtx);
appCtx.apkExt = apkExt;
const creators = createCreatorsManager(appCtx);
appCtx.creators = creators;
const downloads = createDownloadManager(
  Object.assign(Object.create(appCtx), {
    activeProfileAllowsNsfw: () => plugins.activeProfileAllowsNsfw(),
    loadReaderChapter: (...args) => reader.loadReaderChapter(...args),
    revokeReaderUrls: (...args) => reader.revokeReaderUrls(...args),
    renderOfflineCbzList: (...args) => reader.renderOfflineCbzShelf(...args),
    onQueueUpdated: () => state.refreshDetailChapterDownloads?.(),
  }),
);
const social = createSocialManager(
  Object.assign(Object.create(appCtx), {
    switchView: (...args) => switchView(...args),
    scheduleSyncPush: (...args) => sync.scheduleSyncPush?.(...args),
    startGlcOAuthSignIn: (...args) => sync.startGlcOAuthSignIn(...args),
  }),
);
const trackers = createTrackersManager(appCtx);
const backups = createBackupManager(appCtx);
const migration = createMigrationManager(
  Object.assign(Object.create(appCtx), {
    activeProfileAllowsNsfw: () => plugins.activeProfileAllowsNsfw(),
  }),
);
appCtx.reader = reader;
appCtx.sync = sync;
appCtx.plugins = plugins;
appCtx.downloads = downloads;
appCtx.social = social;
appCtx.shareCategoryAsList = (...args) => social.shareCategoryAsList(...args);
appCtx.importSharedList = (...args) => social.importSharedList(...args);
appCtx.getCategoryListBadge = (...args) => social.getCategoryListBadge(...args);
appCtx.syncFollowedLists = (...args) => social.syncFollowedLists(...args);
appCtx.unfollowCategoryList = (...args) => social.unfollowCategoryList(...args);
appCtx.trackers = trackers;
appCtx.backups = backups;
appCtx.migration = migration;
const sourceAssistant = createSourceAssistant(
  Object.assign(Object.create(appCtx), {
    activeProfileAllowsNsfw: () => plugins.activeProfileAllowsNsfw(),
  }),
);
appCtx.sourceAssistant = sourceAssistant;

const {
  openCbzBytes,
  openCbzFile,
  resetReaderOnProfileSwitch,
  renderOfflineCbzShelf,
  openLooseFolderFiles,
  packLooseFolderToCbz,
  hydrateReaderPrefs,
  saveAndApplyReaderPrefs,
  openQueuedChapter,
  persistReaderProgress,
  renderReaderStage,
  stepReader,
  setUserReadingMode,
  toggleAutoScroll,
  stopAutoScroll,
} = reader;

const {
  startGlcOAuthSignIn,
  handleGlcOAuthCallbackOnBoot,
  signOutAndRevokeGlcOAuth,
  updateSyncBackendFields,
  hydrateSyncForm,
  readSyncForm,
  runSyncDryRun,
  pushSyncSnapshot,
  pullSyncPeers,
  startLiveSyncPolling,
  isSyncWifiOnlyEnabled,
  setSyncWifiOnlyEnabled,
  renderSyncWifiOnlySwitch,
} = sync;

const {
  hydrateProviderForm,
  saveRelayConfigFromForm,
  testCorsRelay,
  loadWorkOnlineChapters,
  listSuwayomiSources,
  searchProvider,
  renderPortablePluginsPanel,
  addSignedPluginRepo,
  refreshAllPluginRepos,
  importLocalPluginBundleFile,
  searchPortablePlugin,
  checkOnlineChapterUpdates,
  retryFailedChapterUpdates,
} = plugins;

function syncFilterSheetControls() {
  document.querySelectorAll(".sheet-seg-btn[data-layout]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.layout === state.libraryLayout));
  });
  document.querySelectorAll(".sheet-seg-btn[data-sort]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.sort === state.sortBy));
  });
  if ($("library-cols-range")) {
    $("library-cols-range").value = String(state.gridColumns >= 2 ? state.gridColumns : 1);
  }
  if ($("library-cols-val")) {
    $("library-cols-val").textContent = state.gridColumns >= 2 ? `${state.gridColumns} cols` : "Auto";
  }
}

/* ---------- EVENT WIRING ---------- */
function bindEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Topbar Sync Ring & Account Sheet (Apple Books-style)
  $("btn-topbar-sync")?.addEventListener("click", triggerQuickSync);
  $("btn-topbar-account")?.addEventListener("click", () => openAccountSheet("main"));
  $("btn-open-account-rail")?.addEventListener("click", () => openAccountSheet("main"));
  $("btn-account-back")?.addEventListener("click", goBackInAccount);
  // The desktop rail stays reachable beside the page.
  document.querySelectorAll("[data-view]").forEach((btn) => btn.addEventListener("click", closeAccountSheet));
  document.querySelectorAll("[data-account-sub]").forEach((btn) => {
    btn.addEventListener("click", () => setAccountSubPane(btn.dataset.accountSub));
  });

  // Preferences inside Account Sheet: Start Screen, Theme (6 presets), Incognito, Diagnostics, Biometric
  document.querySelectorAll("[data-start-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.startTab === "library" ? "library" : "home";
      saveStartTab(next);
      syncStartTabControls();
      showToast(`Default start screen set to ${next === "home" ? "Home" : "Library"}`);
    });
  });

  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.themePick || "charcoal");
    });
  });

  const appIconRow = $("account-app-icon-row");
  const androidIconBridge = window.__MSYNC_ANDROID_BRIDGE__;
  if (appIconRow && typeof androidIconBridge?.setAppIcon === "function") {
    appIconRow.hidden = false;
    const syncAppIconButtons = (activeId) => {
      document.querySelectorAll("[data-app-icon-pick]").forEach((btn) => {
        btn.setAttribute("aria-pressed", String(btn.dataset.appIconPick === activeId));
      });
    };
    let activeIconId =
      typeof androidIconBridge.getAppIcon === "function"
        ? String(androidIconBridge.getAppIcon() || "default")
        : "default";
    syncAppIconButtons(activeIconId);
    document.querySelectorAll("[data-app-icon-pick]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextId = btn.dataset.appIconPick || "default";
        if (nextId === activeIconId) return;
        const ok = Boolean(androidIconBridge.setAppIcon(nextId));
        if (ok) {
          activeIconId = nextId;
          syncAppIconButtons(nextId);
          triggerHaptic("light");
          const label = btn.querySelector("span")?.textContent || nextId;
          showToast(tr("appIconUpdated", { name: label }));
        } else {
          triggerHaptic("reject");
          showToast(tr("appIconUpdateFailed"));
        }
      });
    });
  }

  $("btn-toggle-incognito")?.addEventListener("click", () => {
    setIncognitoMode(!state.incognitoMode);
    showToast(
      state.incognitoMode
        ? "Incognito Mode ON — reading history & auto-sync paused"
        : "Incognito Mode OFF",
    );
  });
  $("btn-incognito-pill")?.addEventListener("click", () => {
    setIncognitoMode(false);
    showToast("Incognito Mode OFF");
  });

  renderUsageStatsRow();
  $("btn-toggle-usage-stats")?.addEventListener("click", () => {
    if (!saveUsageStatsEnabled(!loadUsageStatsEnabled())) {
      showToast("Storage is full. This choice lasts until you close the app.");
    }
    usageStats.syncNativeTelemetry();
    renderUsageStatsRow();
  });

  $("library-cols-range")?.addEventListener("input", (ev) => {
    const val = Number(ev.target.value);
    applyGridColumns(val <= 1 ? 0 : val);
  });

  $("btn-refresh-sync-diagnostics")?.addEventListener("click", () => {
    void sync.renderDiagnosticsPanel();
    showToast("Diagnostics refreshed");
  });
  $("btn-copy-sync-diagnostics")?.addEventListener("click", async () => {
    const text = await sync.buildDiagnosticsText();
    if ($("sync-diagnostics-text")) $("sync-diagnostics-text").textContent = text;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Sync diagnostics copied");
    } catch {
      showToast("Diagnostics refreshed — select text to copy");
    }
  });

  $("biometric-lock-toggle")?.addEventListener("change", async (ev) => {
    const wantsEnable = Boolean(ev.target.checked);
    if (wantsEnable) {
      const res = await requestAndroidBiometricAuth("Enable Biometric Lock", "Verify to lock Komikumo with biometrics");
      if (!res.ok) {
        ev.target.checked = false;
        showToast(res.message || "Biometric verification cancelled");
        return;
      }
    }
    saveBiometricLockEnabled(wantsEnable);
    showToast(wantsEnable ? "Biometric App Lock enabled" : "Biometric App Lock disabled");
  });

  $("btn-pin-biometric")?.addEventListener("click", async () => {
    const res = await requestAndroidBiometricAuth("Unlock Komikumo Exp", "Use fingerprint, face, or device PIN");
    if (res.ok) {
      $("modal-pin")?.classList.remove("open");
      document.body.classList.remove("privacy-shield");
      showToast("Unlocked via biometrics");
    } else if (res.message) {
      showToast(res.message);
    }
  });

  downloads.wireDownloadPrefEvents();
  backups.wireBackupEvents();
  migration.wireMigrationEvents();

  const onPickLanguage = (rawLang) => {
    const meta = getLanguageMeta(rawLang);
    applyLanguage(meta.code);
    if ($("account-pane-general")?.hidden === false) setAccountSubPane("general");
    showToast(meta.toast);
  };
  $("select-language")?.addEventListener("change", (ev) => {
    onPickLanguage(ev.target.value);
  });
  $("select-onboarding-language")?.addEventListener("change", (ev) => {
    onPickLanguage(ev.target.value);
  });
  document.querySelectorAll("[data-lang-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onPickLanguage(btn.dataset.langPick);
    });
  });

  // Zero-source onboarding helpers shared by Home, Library empty state, Browse, and Welcome modal
  const getZeroSourceState = () => {
    const pid = getActiveProfile().profileId;
    const installed = loadProfileInstalledPlugins(pid);
    const apkSources = apkExt.getInstalledApkSources();
    const provCfg = loadProviderConfig();
    const hasServerProvider = Boolean(provCfg?.baseUrl && provCfg.baseUrl !== "http://127.0.0.1:4567");
    return {
      workCount: getLibrary().length,
      pluginCount: installed.length,
      apkCount: apkSources.length,
      hasServerProvider,
    };
  };
  const openAddSourceDrawer = () => {
    const el = $("drawer-plugin-setup");
    if (el) {
      el.hidden = false;
      $("plugin-repo-url")?.focus();
    }
  };
  const navigateToAddFirstSource = () => {
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    openAddSourceDrawer();
  };
  const navigateToCreatorsShelf = () => {
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = true;
    switchView("browse");
    const shelf = $("creators-shelf-panel");
    if (shelf) {
      shelf.scrollIntoView?.({ behavior: "smooth", block: "start" });
      shelf.classList.add("creators-highlight");
      setTimeout(() => shelf.classList.remove("creators-highlight"), 1400);
    }
  };

  // Home Hub controls (Onboarding, Updates | History switcher, Clear history)
  $("btn-home-setup-sync")?.addEventListener("click", () => openAccountSheet("sync"));
  $("btn-home-import-tachibk")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-home-try-creators")?.addEventListener("click", navigateToCreatorsShelf);
  $("btn-home-open-browse")?.addEventListener("click", () => {
    const srcState = getZeroSourceState();
    if (srcState.pluginCount === 0 && srcState.apkCount === 0 && !srcState.hasServerProvider) {
      navigateToAddFirstSource();
    } else {
      switchView("browse");
    }
  });
  $("btn-home-goto-library")?.addEventListener("click", () => switchView("library"));

  document.querySelectorAll("[data-home-activity]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.homeActivityTab = btn.dataset.homeActivity === "history" ? "history" : "updates";
      document.querySelectorAll("[data-home-activity]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderHome();
    });
  });

  $("btn-home-check-updates")?.addEventListener("click", async () => {
    const btn = $("btn-home-check-updates");
    if (btn) btn.disabled = true;
    try {
      await checkOnlineChapterUpdates({ silent: false });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("btn-home-retry-failed-updates")?.addEventListener("click", async () => {
    const btn = $("btn-home-retry-failed-updates");
    if (btn) btn.disabled = true;
    try {
      await retryFailedChapterUpdates();
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("btn-home-clear-history")?.addEventListener("click", () => {
    const profileId = getActiveProfile().profileId;
    setProgress(profileId, {});
    renderHome();
    renderLibrary();
    showToast("Cleared reading history for active profile");
  });

  // Browse 2-tab & collapsible source setup drawers
  document.querySelectorAll("[data-browse-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.browseTab = btn.dataset.browseTab === "local" ? "local" : "online";
      document.querySelectorAll("[data-browse-tab]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderBrowseSummary();
    });
  });
  $("btn-toggle-plugin-setup")?.addEventListener("click", () => {
    const el = $("drawer-plugin-setup");
    if (el) el.hidden = !el.hidden;
  });
  $("btn-browse-empty-add")?.addEventListener("click", openAddSourceDrawer);
  $("btn-browse-try-creators")?.addEventListener("click", navigateToCreatorsShelf);
  $("btn-plugin-paste-url")?.addEventListener("click", async () => {
    const inputEl = $("plugin-repo-url");
    try {
      if (!navigator.clipboard?.readText) {
        inputEl?.focus();
        showToast("Long-press or press Ctrl+V to paste your source link");
        return;
      }
      const raw = await navigator.clipboard.readText();
      const extracted = extractClipboardSourceUrl(raw);
      if (!extracted) {
        inputEl?.focus();
        showToast("No valid source link found in clipboard");
        return;
      }
      if (inputEl) {
        inputEl.value = extracted;
        inputEl.focus();
      }
      showToast("Pasted source link — tap Add Source to continue");
    } catch {
      inputEl?.focus();
      showToast("Long-press or press Ctrl+V to paste your source link");
    }
  });
  $("btn-close-plugin-setup")?.addEventListener("click", () => {
    if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = true;
  });
  document.querySelectorAll("[data-plugin-feed]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.pluginFeed === "latest" ? "latest" : "popular";
      document.querySelectorAll("[data-plugin-feed]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      if ($("plugin-search-query")) $("plugin-search-query").value = "";
      searchPortablePlugin({ mode });
    });
  });
  $("plugin-active-select")?.addEventListener("change", () => {
    const activeFeed = document.querySelector("[data-plugin-feed][aria-pressed='true']")?.dataset.pluginFeed || "popular";
    searchPortablePlugin({ mode: activeFeed, silent: true });
  });
  const toggleServerDrawer = () => {
    const details = $("browse-advanced-details");
    if (details) details.open = true;
    const el = $("drawer-server-setup");
    if (el) el.hidden = !el.hidden;
  };
  $("btn-toggle-server-setup")?.addEventListener("click", toggleServerDrawer);
  $("btn-browse-edit-server")?.addEventListener("click", toggleServerDrawer);
  $("btn-close-server-setup")?.addEventListener("click", () => {
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = true;
  });
  $("btn-browser-limit-devices")?.addEventListener("click", openDownloadsModal);
  $("btn-browser-limit-advanced")?.addEventListener("click", () => {
    const details = $("browse-advanced-details");
    if (details) {
      details.open = true;
      details.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    }
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = false;
  });

  const browseLocalDrop = $("browse-local-dropzone");
  browseLocalDrop?.addEventListener("dragover", (e) => {
    e.preventDefault();
    browseLocalDrop.classList.add("dragover");
  });
  browseLocalDrop?.addEventListener("dragleave", () => browseLocalDrop.classList.remove("dragover"));
  browseLocalDrop?.addEventListener("drop", (e) => {
    e.preventDefault();
    browseLocalDrop.classList.remove("dragover");
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length === 1 && /\.(cbz|zip|pdf)$/i.test(files[0].name)) openCbzFile(files[0]);
    else openLooseFolderFiles(files);
  });

  // Dedicated Universal Search tab
  const globalSearchInput = $("global-search-input");
  const recordSearchTerm = (term) => {
    const clean = term.trim();
    if (!clean || clean.length < 2) return;
    const pid = getActiveProfile().profileId;
    const prev = loadProfileRecentSearches(pid).filter((t) => t.toLowerCase() !== clean.toLowerCase());
    saveProfileRecentSearches(pid, [clean, ...prev].slice(0, 6));
  };
  globalSearchInput?.addEventListener("input", (ev) => {
    state.searchQuery = ev.target.value;
    renderSearchView();
  });
  globalSearchInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      recordSearchTerm(globalSearchInput.value);
      renderSearchView();
    }
  });
  $("btn-clear-global-search")?.addEventListener("click", () => {
    state.searchQuery = "";
    if (globalSearchInput) globalSearchInput.value = "";
    renderSearchView();
    globalSearchInput?.focus();
  });
  $("btn-clear-recent-searches")?.addEventListener("click", () => {
    saveProfileRecentSearches(getActiveProfile().profileId, []);
    renderSearchView();
  });
  document.querySelectorAll("[data-search-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.searchScope = btn.dataset.searchScope || "all";
      renderSearchView();
    });
  });
  $("btn-search-run-online")?.addEventListener("click", () => {
    const q = state.searchQuery.trim();
    if (!q) return;
    recordSearchTerm(q);
    const pid = getActiveProfile().profileId;
    const installed = loadProfileInstalledPlugins(pid);
    const apkSources = apkExt.getInstalledApkSources();
    const provCfg = loadProviderConfig();
    const hasConfiguredServer = Boolean(provCfg?.baseUrl && provCfg.baseUrl !== "http://127.0.0.1:4567");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    if (installed.length > 0 && $("plugin-search-query")) {
      $("plugin-search-query").value = q;
      searchPortablePlugin();
    } else if (apkSources.length > 0 && $("apk-ext-search-query")) {
      $("apk-ext-search-query").value = q;
      $("btn-apk-browse-search")?.click();
    } else if (hasConfiguredServer && $("prov-query")) {
      $("prov-query").value = q;
      searchProvider();
    } else {
      if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = false;
      showToast("Add a BYOR plugin repo, Android extension, or Suwayomi/Komga server first");
    }
  });

  // Immersive Reader back & display settings toggle
  $("btn-reader-back")?.addEventListener("click", () => {
    stopAutoScroll({ silent: true });
    switchView(state.previousView && state.previousView !== "reader" ? state.previousView : loadStartTab());
  });
  $("btn-reader-autoscroll")?.addEventListener("click", () => {
    toggleAutoScroll();
  });
  $("btn-toggle-reader-prefs")?.addEventListener("click", () => {
    const bar = $("reader-prefs-bar");
    const btn = $("btn-toggle-reader-prefs");
    if (!bar || !btn) return;
    bar.hidden = !bar.hidden;
    btn.setAttribute("aria-expanded", String(!bar.hidden));
  });

  // Global keyboard shortcuts (1-4 tabs, / -> Search, Escape -> close sheets/reader)
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      const accountOnTop = !document.querySelector(".backdrop.open:not(#modal-account)");
      if (accountOnTop && $("modal-account")?.classList.contains("open")) goBackInAccount();
      $("modal-library-filter")?.classList.remove("open");
      $("modal-work-detail")?.classList.remove("open");
      $("modal-downloads")?.classList.remove("open");
      $("modal-pin")?.classList.remove("open");
      $("modal-create-profile")?.classList.remove("open");
      return;
    }
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (ev.key === "/") {
      ev.preventDefault();
      switchView("search");
      $("global-search-input")?.focus();
    } else if (state.activeView !== "reader" && !document.querySelector(".backdrop.open")) {
      if (ev.key === "1") switchView("home");
      else if (ev.key === "2") switchView("library");
      else if (ev.key === "3") switchView("browse");
      else if (ev.key === "4") switchView("search");
    }
  });

  // Mihon-style Filter, Sort & Display sheet
  const filterModal = $("modal-library-filter");
  $("btn-toggle-filter")?.addEventListener("click", () => {
    syncFilterSheetControls();
    filterModal?.classList.add("open");
  });
  $("btn-close-filter-sheet")?.addEventListener("click", () => filterModal?.classList.remove("open"));
  filterModal?.addEventListener("click", (ev) => {
    if (ev.target === filterModal) filterModal.classList.remove("open");
  });
  $("btn-reset-library-filters")?.addEventListener("click", () => {
    state.selectedTags.clear();
    state.sortBy = "title";
    state.libraryLayout = "compact";
    syncFilterSheetControls();
    renderLibrary();
  });

  document.querySelectorAll(".lib-tab[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.statusFilter = btn.dataset.status || "all";
      document.querySelectorAll(".lib-tab[data-status]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderLibrary();
    });
  });

  document.querySelectorAll(".sheet-seg-btn[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.layout;
      state.libraryLayout = next === "list" || next === "comfortable" ? next : "compact";
      syncFilterSheetControls();
      renderLibrary();
    });
  });

  document.querySelectorAll(".sheet-seg-btn[data-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.sort;
      state.sortBy = next === "unread" || next === "recent" ? next : "title";
      syncFilterSheetControls();
      renderLibrary();
    });
  });

  const openSelectedWorkDetail = () => {
    const work = getLibrary().find((w) => w.workId === state.selectedWorkId);
    if (work) openWorkDetail(work, { autoLoadChapters: true });
  };
  $("btn-inspector-full")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-read")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-mark-next")?.addEventListener("click", markNextChapterReadForSelected);
  $("btn-status-sync")?.addEventListener("click", () => openAccountSheet("main"));

  $("btn-goto-migrate")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-empty-add-source")?.addEventListener("click", navigateToAddFirstSource);
  $("btn-empty-migrate")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-empty-reader")?.addEventListener("click", () => {
    state.browseTab = "local";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "local"));
    });
    switchView("browse");
  });

  const exportActiveProfileTachibk = () => {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const works = getLibrary();
    if (!works.length) {
      showToast("Active profile library is empty — nothing to export.");
      return;
    }
    try {
      const bytes = state.bridge.exportTachibkBytes(JSON.stringify(works), Date.now());
      const safeName = getActiveProfile().displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "profile";
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = `msync-${safeName}-${dateStr}.tachibk`;
      if (typeof window.__MSYNC_ANDROID_BRIDGE__?.saveExportFile === "function") {
        window.__MSYNC_ANDROID_BRIDGE__.saveExportFile(
          filename,
          "application/gzip",
          bytesToBase64(bytes),
        );
        showToast(`Choose where to save ${filename} (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
        return;
      }
      const blob = new Blob([bytes], { type: "application/gzip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`Exported ${works.length} titles to .tachibk (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
    } catch (err) {
      showToast(`Export failed: ${err.message}`);
    }
  };
  $("btn-migrate-export").addEventListener("click", exportActiveProfileTachibk);

  $("btn-add-manual-work").addEventListener("click", () => {
    const title = prompt("Manga / Manhwa title:");
    if (!title || !title.trim()) return;
    const rawTags = (prompt("Tags (comma-separated, e.g. aksi, komedi, isekai):") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const canonicalTags = rawTags.map((t) => {
      try {
        return state.bridge ? unwrapEnvelope(state.bridge.canonicalizeTag(t)).id : t.toLowerCase();
      } catch {
        return t.toLowerCase();
      }
    });
    const candidate = {
      workId: `msw_${Date.now().toString(36)}`,
      canonicalTitle: title.trim(),
      canonicalTags: Array.from(new Set(canonicalTags)),
      externalIds: {},
      sourceBindings: [{ provider: "manual", url: "local" }],
    };
    const res = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
    setLibrary(res.works);
    renderLibrary();
    showToast(
      res.action === "suggested"
        ? `Added "${title.trim()}" — possible duplicate detected`
        : `Added "${title.trim()}"`,
    );
  });

  // Reader events
  $("input-cbz-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) openCbzFile(ev.target.files[0]);
    ev.target.value = "";
  });
  $("input-folder-files").addEventListener("change", (ev) => {
    if (ev.target.files?.length) openLooseFolderFiles(ev.target.files);
    ev.target.value = "";
  });
  $("btn-reader-pack-cbz").addEventListener("click", packLooseFolderToCbz);
  $("reader-mode").addEventListener("change", (ev) => {
    setUserReadingMode(ev.target.value);
  });
  $("btn-reader-prev").addEventListener("click", () => stepReader(-1));
  $("btn-reader-next").addEventListener("click", () => stepReader(1));
  $("reader-range").addEventListener("input", (ev) => {
    state.reader.pageIndex = Number(ev.target.value);
    persistReaderProgress();
    renderReaderStage();
  });
  $("btn-reader-fullscreen").addEventListener("click", () => {
    const stage = $("reader-stage");
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen?.();
  });

  const readerStage = $("reader-stage");
  readerStage.addEventListener("dragover", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.add("dragover");
  });
  readerStage.addEventListener("dragleave", () => $("cbz-dropzone")?.classList.remove("dragover"));
  readerStage.addEventListener("drop", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.remove("dragover");
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length === 1 && /\.(cbz|zip|pdf)$/i.test(files[0].name)) {
      openCbzFile(files[0]);
    } else {
      openLooseFolderFiles(files);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (state.activeView !== "reader" || !state.reader.urls.length) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "ArrowRight") stepReader(state.reader.mode === "ltr" ? 1 : -1);
    else if (e.key === "ArrowLeft") stepReader(state.reader.mode === "ltr" ? -1 : 1);
    else if (e.key === " ") {
      e.preventDefault();
      stepReader(1);
    } else if (e.key.toLowerCase() === "f") {
      $("btn-reader-fullscreen").click();
    }
  });

  // Migrate events
  $("input-tachibk-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) handleTachibkFile(ev.target.files[0]);
    ev.target.value = "";
  });
  const tDrop = $("tachibk-dropzone");
  tDrop.addEventListener("dragover", (e) => {
    e.preventDefault();
    tDrop.classList.add("dragover");
  });
  tDrop.addEventListener("dragleave", () => tDrop.classList.remove("dragover"));
  tDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    tDrop.classList.remove("dragover");
    if (e.dataTransfer?.files?.[0]) handleTachibkFile(e.dataTransfer.files[0]);
  });

  $("btn-commit-tachibk").addEventListener("click", () => {
    if (!state.pendingTachibk) return;
    const profileId = getActiveProfile().profileId;
    let current = getLibrary();
    const existingIds = new Set(current.map((w) => w.workId));
    let added = 0;
    let linked = 0;
    for (const work of state.pendingTachibk.works) {
      if (existingIds.has(work.workId)) continue;
      const res = upsertWorkWithCanonicalMatch(current, work);
      current = res.works;
      if (res.action === "linked") {
        linked += 1;
      } else {
        existingIds.add(work.workId);
        added += 1;
      }
    }
    setLibrary(current);

    // Hydrate imported backupChapters & backupHistory into active profile progress store
    // (preserving newer local progress) so Sync v1 push propagates full reading history.
    const progressMap = loadProfileProgress(profileId);
    let chaptersImported = 0;
    let historyImported = 0;
    for (const op of state.pendingTachibk.syncOps || []) {
      const chName = op.chapter?.name || op.chapter?.url;
      if (!chName) continue;
      const mangaTitle = op.mangaMeta?.title || "";
      const progressKey = mangaTitle && !chName.includes(mangaTitle) ? `${mangaTitle} — ${chName}` : chName;
      const prev = progressMap[progressKey];
      const prevTs = typeof prev === "number" ? 0 : Number(prev?.updatedAt) || 0;
      const opTs = Number(op.readAtMs ?? op.timestamp) || 0;

      if (op.type === "CHAPTER_PROGRESS") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : {}),
            page: Number(op.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(op.read),
            bookmark: Boolean(op.bookmark),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            chapterNumber:
              typeof op.chapter?.chapterNumber === "number" ? op.chapter.chapterNumber : prev?.chapterNumber,
            updatedAt: opTs || Date.now(),
          };
          chaptersImported += 1;
        }
      } else if (op.type === "HISTORY_UPSERT") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : { page: 0, total: 0, read: false }),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            readAtMs: Number(op.readAtMs) || opTs || Date.now(),
            readDurationMs: Number(op.readDurationMs) || prev?.readDurationMs || 0,
            updatedAt: Math.max(prevTs, opTs || Date.now()),
          };
          historyImported += 1;
        }
      }
    }
    if (chaptersImported > 0 || historyImported > 0) {
      setProgress(profileId, progressMap);
    }

    state.pendingTachibk = null;
    $("tachibk-result").hidden = true;
    closeAccountSheet();
    renderLibrary();
    renderHome();
    switchView(loadStartTab());
    const progressSuffix =
      chaptersImported > 0 || historyImported > 0
        ? `, ${chaptersImported} chapter progress, ${historyImported} history`
        : "";
    showToast(
      linked > 0
        ? `Imported ${added} new + auto-linked ${linked} work(s)${progressSuffix}`
        : `Imported ${added} canonical work(s)${progressSuffix} into ${getActiveProfile().displayName}`,
    );
  });

  $("input-norm-tag")?.addEventListener("input", updateNormalizerLab);
  $("input-norm-chapter")?.addEventListener("input", updateNormalizerLab);

  $("btn-enrich-builtin-catalog")?.addEventListener("click", async () => {
    try {
      const res = await fetch("./catalog/anchor-snapshot.json");
      if (res.ok) {
        const snapshot = await res.json();
        enrichActiveLibraryFromCatalog(snapshot);
      }
      const statusEl = $("catalog-enrich-status");
      if (!isCatalogAutoContributeEnabled()) {
        if (statusEl) {
          statusEl.textContent =
            "Normalized on this device only, nothing was sent. To use the Komikumo catalog too, turn on Smart Library Normalization in Account.";
          statusEl.hidden = false;
        }
        return;
      }
      if (!profileAllowsAutoContribution(getActiveProfile())) {
        if (statusEl) {
          statusEl.textContent = "Normalized on this device only. Hidden and PIN-locked profiles never send titles.";
          statusEl.hidden = false;
        }
        return;
      }
      const cloudRes = await social.contributeLibraryToCatalog({ force: true, silent: false });
      if (statusEl && (cloudRes.processed > 0 || cloudRes.enrichedCount > 0)) {
        statusEl.textContent = `Smart Normalization synced ${cloudRes.processed} title(s) · enriched ${cloudRes.enrichedCount || 0} locally${cloudRes.chaptersSynced ? ` · ${cloudRes.chaptersSynced} ch.` : ""}.`;
        statusEl.hidden = false;
      }
    } catch (err) {
      showToast(`Failed to normalize library: ${err.message}`);
    }
  });

  $("input-custom-catalog")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const snapshot = JSON.parse(await file.text());
      enrichActiveLibraryFromCatalog(snapshot);
    } catch (err) {
      showToast(`Invalid catalog snapshot JSON: ${err.message}`);
    }
  });

  // Provider events
  $("prov-type")?.addEventListener("change", () => {
    plugins.syncProviderFormUi($("prov-type").value);
  });
  $("btn-prov-save")?.addEventListener("click", () => {
    saveProviderConfig({
      type: $("prov-type").value,
      baseUrl: $("prov-url").value.trim(),
      sourceId: $("prov-source-id").value.trim(),
      authHeader: $("prov-auth").value.trim(),
      updatedAtMs: Date.now(),
    });
    sync.scheduleAutoPush("provider_config");
    renderBrowseSummary();
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = true;
    showToast("Provider configuration saved");
  });
  $("btn-relay-save")?.addEventListener("click", () => {
    saveRelayConfigFromForm();
  });
  $("btn-relay-test")?.addEventListener("click", async () => {
    const btn = $("btn-relay-test");
    if (btn) btn.disabled = true;
    try {
      await testCorsRelay();
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $("btn-prov-search")?.addEventListener("click", searchProvider);
  $("btn-prov-list-sources")?.addEventListener("click", listSuwayomiSources);

  // Portable Non-APK Source Plugins (BYOR) events
  $("btn-plugin-add-repo")?.addEventListener("click", addSignedPluginRepo);
  $("btn-plugin-refresh-repos")?.addEventListener("click", refreshAllPluginRepos);
  $("btn-plugin-search")?.addEventListener("click", searchPortablePlugin);
  $("plugin-search-query")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      searchPortablePlugin();
    }
  });
  $("input-local-plugin-bundle")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (file) await importLocalPluginBundleFile(file);
  });

  // Profile & Stealth PIN events
  $("btn-open-downloads")?.addEventListener("click", () => {
    openDownloadsModal();
  });
  $("btn-close-downloads")?.addEventListener("click", () => $("modal-downloads")?.classList.remove("open"));
  $("modal-downloads")?.addEventListener("click", (ev) => {
    if (ev.target === $("modal-downloads")) $("modal-downloads").classList.remove("open");
  });
  $("btn-open-pin-pad")?.addEventListener("click", openPinModal);
  $("btn-pin-topbar")?.addEventListener("click", () => {
    closeAccountSheet();
    openPinModal();
  });
  $("btn-vault-pin-pad")?.addEventListener("click", () => {
    closeAccountSheet();
    openPinModal();
  });
  $("btn-close-pin")?.addEventListener("click", () => $("modal-pin").classList.remove("open"));
  $("btn-quick-lock")?.addEventListener("click", lockToSafeProfile);

  $("pin-grid")?.addEventListener("click", (ev) => {
    const digit = ev.target.closest("[data-digit]")?.dataset.digit;
    if (digit !== undefined && state.pinBuffer.length < 12) {
      state.pinBuffer += digit;
      $("pin-error").textContent = "";
      renderPinDots();
    }
  });
  $("pin-clear")?.addEventListener("click", () => {
    state.pinBuffer = "";
    $("pin-error").textContent = "";
    renderPinDots();
  });
  $("pin-submit")?.addEventListener("click", submitPinUnlock);

  $("btn-open-create-profile")?.addEventListener("click", () => {
    $("create-profile-error").hidden = true;
    $("new-prof-name").value = "";
    $("new-prof-id").value = "";
    $("new-prof-pin").value = "";
    $("modal-create-profile").classList.add("open");
  });
  $("btn-close-create-profile")?.addEventListener("click", () =>
    $("modal-create-profile").classList.remove("open"),
  );
  $("btn-submit-create-profile")?.addEventListener("click", () => {
    if (!state.session) return;
    const displayName = $("new-prof-name").value.trim();
    const customProfileId = $("new-prof-id").value.trim();
    const pin = $("new-prof-pin").value.trim();
    const nsfwPolicy = $("new-prof-nsfw").value;
    const isHidden = $("new-prof-hidden").checked;
    const e2eEncryptedSync = $("new-prof-e2e").checked;

    if (!displayName) {
      $("create-profile-error").textContent = "Display name is required.";
      $("create-profile-error").hidden = false;
      return;
    }
    if (isHidden && pin.length < 4) {
      $("create-profile-error").textContent = "Stealth hidden profiles require a PIN (min 4 digits).";
      $("create-profile-error").hidden = false;
      return;
    }

    try {
      const createdId = state.session.addProfile({
        displayName,
        ...(customProfileId ? { profileId: customProfileId } : {}),
        pin: pin || null,
        allowNsfw: nsfwPolicy !== "BLOCK",
        isHidden,
        flagSecure: Boolean(pin || isHidden),
        autoLockSeconds: pin || isHidden ? 60 : 0,
        e2eEncryptedSync,
      });
      saveRegistry(state.session.registry);
      $("modal-create-profile").classList.remove("open");
      renderVault();
      renderStatusFooter();
      showToast(
        isHidden
          ? `Stealth profile created (ID: ${createdId})`
          : `Created profile "${displayName}" (${createdId})`,
      );
    } catch (err) {
      $("create-profile-error").textContent = err.message;
      $("create-profile-error").hidden = false;
    }
  });

  // Editorial Manga Detail sheet
  const detailModal = $("modal-work-detail");
  $("btn-close-detail")?.addEventListener("click", () => detailModal?.classList.remove("open"));
  detailModal?.addEventListener("click", (ev) => {
    if (ev.target === detailModal) detailModal.classList.remove("open");
  });
  createDropdownMenu($("btn-detail-more"), $("detail-dropdown"));
  $("btn-detail-toggle-tech")?.addEventListener("click", () => {
    const wrap = $("detail-tech-wrap");
    if (wrap) wrap.hidden = !wrap.hidden;
  });
  $("btn-detail-mark-next")?.addEventListener("click", () => {
    if (state.detailWorkId) markNextChapterReadForWork(state.detailWorkId);
  });
  $("btn-detail-open-reader")?.addEventListener("click", () => {
    detailModal?.classList.remove("open");
    switchView("reader");
  });
  $("btn-detail-load-chapters")?.addEventListener("click", () => {
    const work = getLibrary().find((w) => w.workId === state.detailWorkId) || state.detailWork;
    if (!work) return;
    const binding = getOnlineProviderBinding(work);
    if (binding) loadWorkOnlineChapters(work, binding);
  });
  $("btn-detail-restore-source")?.addEventListener("click", () => {
    triggerHaptic("light");
    detailModal?.classList.remove("open");
    sourceAssistant.openModal({ preferredTab: "apk", autoScanApk: true });
  });
  $("btn-detail-migrate-nonapk")?.addEventListener("click", () => {
    triggerHaptic("light");
    if (state.detailWork) {
      detailModal?.classList.remove("open");
      migration.openMigrateSourceModal(state.detailWork);
    } else {
      detailModal?.classList.remove("open");
      sourceAssistant.openModal({ preferredTab: "migrate" });
    }
  });
  $("btn-detail-enable-apk")?.addEventListener("click", () => {
    setApkExtensionsOptedIn(true);
    apkExt.renderPanelVisibility();
    void apkExt.refreshInstalled(false);
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    showToast("APK Mode enabled — install or open your Android extensions below");
    requestAnimationFrame(() => {
      $("apk-ext-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
  $("btn-detail-open-browse")?.addEventListener("click", () => {
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
  });
  $("btn-detail-find-web")?.addEventListener("click", () => {
    const title = state.detailWork?.canonicalTitle || "";
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    if (title && $("plugin-search-query")) {
      $("plugin-search-query").value = title;
      searchPortablePlugin({ mode: "search" });
    }
  });
  const openDevicesFromDetail = () => {
    detailModal?.classList.remove("open");
    openDownloadsModal();
  };
  $("btn-detail-all-devices")?.addEventListener("click", openDevicesFromDetail);
  $("btn-detail-cors-devices")?.addEventListener("click", openDevicesFromDetail);
  $("btn-detail-migrate-source")?.addEventListener("click", () => {
    if (!state.detailWork) return;
    migration.openMigrateSourceModal(state.detailWork);
  });
  $("btn-detail-split")?.addEventListener("click", () => {
    if (!state.detailWorkId) return;
    splitMergedWork(state.detailWorkId);
  });
  $("btn-detail-delete")?.addEventListener("click", () => {
    if (!state.detailWorkId) return;
    setLibrary(getLibrary().filter((w) => w.workId !== state.detailWorkId));
    detailModal?.classList.remove("open");
    renderLibrary();
    renderHome();
    showToast("Removed title from active profile");
  });

  // Privacy curtain & auto-lock on tab switch
  const setNativePrivacyMode = (enabled) => {
    try {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(Boolean(enabled));
    } catch {
      // ignore outside native Android
    }
  };
  $("btn-toggle-privacy-shield")?.addEventListener("click", () => {
    closeAccountSheet();
    document.body.classList.add("privacy-shield");
    setNativePrivacyMode(true);
  });
  $("btn-dismiss-curtain")?.addEventListener("click", async () => {
    if (loadBiometricLockEnabled() && isAndroidBiometricAvailable()) {
      const res = await requestAndroidBiometricAuth("Unlock Komikumo Exp", "Verify your identity to resume");
      if (!res.ok) {
        showToast(res.message || "Authentication required");
        return;
      }
    }
    document.body.classList.remove("privacy-shield");
    setNativePrivacyMode(Boolean(state.session?.activeProfile?.flagSecure || state.incognitoMode));
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state.session) {
      const locked = state.session.onAppBackground();
      if (locked) {
        saveRegistry(state.session.registry);
        onActiveProfileChanged();
      }
    }
  });

  // Reader ergonomics & chapter queue events
  $("reader-dim")?.addEventListener("input", (ev) => {
    saveAndApplyReaderPrefs({ dimPercent: Number(ev.target.value) });
  });
  $("reader-tint")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tint: ev.target.value });
  });
  $("reader-tap-zone")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tapZone: ev.target.value });
  });
  $("reader-spread-offset")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ skipFirstPageInSpread: Boolean(ev.target.checked) });
  });
  $("reader-crop")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ autoCropMargins: Boolean(ev.target.checked) });
  });
  $("reader-preload")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ preloadNextChapter: Boolean(ev.target.checked) });
  });
  $("reader-volume-keys")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ volumeKeysTurnPages: Boolean(ev.target.checked) });
  });
  $("reader-auto-webtoon")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ autoDetectWebtoon: Boolean(ev.target.checked) });
  });
  $("reader-autoscroll-speed")?.addEventListener("input", (ev) => {
    saveAndApplyReaderPrefs({ autoScrollSpeed: Number(ev.target.value) });
  });
  $("btn-toggle-sync-wifi-only")?.addEventListener("click", () => {
    const next = !isSyncWifiOnlyEnabled();
    setSyncWifiOnlyEnabled(next);
    showToast(next ? "Auto-sync paused on cellular (Wi-Fi only)" : "Auto-sync allowed on all networks");
  });
  $("btn-reader-prev-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex - 1);
  });
  $("btn-reader-next-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex + 1);
  });

  // Library multi-select bulk actions
  const exitSelectionMode = () => {
    state.selectionMode = false;
    state.selectedWorkIds.clear();
    renderLibrary();
  };
  $("btn-toggle-select")?.addEventListener("click", () => {
    state.selectionMode = !state.selectionMode;
    if (!state.selectionMode) state.selectedWorkIds.clear();
    renderLibrary();
  });
  $("btn-bulk-cancel")?.addEventListener("click", exitSelectionMode);
  $("btn-bulk-select-all")?.addEventListener("click", () => {
    const works = getLibrary();
    if (state.selectedWorkIds.size >= works.length) {
      state.selectedWorkIds.clear();
    } else {
      for (const w of works) state.selectedWorkIds.add(w.workId);
    }
    renderLibrary();
  });
  $("btn-bulk-download")?.addEventListener("click", async () => {
    const ids = new Set(state.selectedWorkIds);
    const selected = getLibrary().filter((w) => ids.has(w.workId));
    if (!selected.length) return;
    showToast(`Checking unread chapters for ${selected.length} title(s)…`);
    await plugins.bulkDownloadWorksUnread(selected);
    exitSelectionMode();
  });
  $("btn-bulk-category")?.addEventListener("click", () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    const catName = window.prompt(`Assign category to ${ids.length} selected title(s):`, "");
    const clean = String(catName || "").trim();
    if (!clean) return;
    const idSet = new Set(ids);
    const now = Date.now();
    const updated = getLibrary().map((w) => {
      if (!idSet.has(w.workId)) return w;
      const cats = Array.from(new Set([...(w.categories || []), clean]));
      return { ...w, categories: cats, categoriesUpdatedTs: now };
    });
    setLibrary(updated);
    exitSelectionMode();
    showToast(`Assigned "${clean}" to ${ids.length} title(s)`);
  });
  $("btn-bulk-mark-read")?.addEventListener("click", () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    for (const id of ids) {
      markNextChapterReadForWork(id);
    }
    exitSelectionMode();
    showToast(`Marked next chapter read on ${ids.length} title(s)`);
  });
  $("btn-bulk-delete")?.addEventListener("click", async () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    const confirmed = await showConfirmSheet({
      title: `Remove ${ids.length} ${ids.length === 1 ? "Title" : "Titles"}?`,
      message: `Remove ${ids.length} selected title(s) from this profile? Synced reading history can still be restored from backup.`,
      confirmLabel: "Remove",
    });
    if (!confirmed) return;
    const idSet = new Set(ids);
    setLibrary(getLibrary().filter((w) => !idSet.has(w.workId)));
    exitSelectionMode();
    renderHome();
    triggerHaptic("confirm");
    showToast(`Removed ${ids.length} title(s)`);
  });

  // Haptic feedback preference toggle
  const renderHapticsSwitch = () => {
    $("btn-toggle-haptics")?.setAttribute("aria-checked", String(isHapticsEnabled()));
  };
  renderHapticsSwitch();
  $("btn-toggle-haptics")?.addEventListener("click", () => {
    const next = !isHapticsEnabled();
    setHapticsEnabled(next);
    renderHapticsSwitch();
    if (next) triggerHaptic("confirm");
    showToast(next ? "Haptic feedback enabled" : "Haptic feedback muted");
  });

  // Tactile tick on primary navigation switches
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => triggerHaptic("tick"), { passive: true });
  });

  // Native-feeling swipe-to-dismiss gesture for all bottom sheets with threshold haptic
  document.querySelectorAll(".backdrop.backdrop-sheet").forEach((backdrop) => {
    const sheet = backdrop.querySelector(".modal");
    if (!sheet) return;
    let startY = 0;
    let startTs = 0;
    let dragging = false;
    let currentDy = 0;
    let crossedThreshold = false;

    sheet.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length !== 1 || !backdrop.classList.contains("open")) return;
        const onHandle = Boolean(ev.target.closest(".sheet-handle, .detail-hero, .account-header"));
        if (!onHandle && sheet.scrollTop > 2) return;
        startY = ev.touches[0].clientY;
        startTs = Date.now();
        dragging = true;
        currentDy = 0;
        crossedThreshold = false;
      },
      { passive: true },
    );

    sheet.addEventListener(
      "touchmove",
      (ev) => {
        if (!dragging || ev.touches.length !== 1) return;
        const dy = ev.touches[0].clientY - startY;
        if (dy <= 0 || sheet.scrollTop > 2) {
          if (currentDy > 0) {
            currentDy = 0;
            crossedThreshold = false;
            sheet.style.transform = "";
            backdrop.style.opacity = "";
          }
          return;
        }
        if (dy > 8) {
          ev.preventDefault();
          currentDy = dy;
          if (!crossedThreshold && dy >= 96) {
            crossedThreshold = true;
            triggerHaptic("threshold");
          } else if (crossedThreshold && dy < 82) {
            crossedThreshold = false;
          }
          sheet.style.transition = "none";
          sheet.style.transform = `translateY(${dy.toFixed(1)}px)`;
          backdrop.style.opacity = String(Math.max(0.25, 1 - dy / 420));
        }
      },
      { passive: false },
    );

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const elapsed = Math.max(1, Date.now() - startTs);
      const velocity = currentDy / elapsed;
      sheet.style.transition = "";
      backdrop.style.opacity = "";
      if (currentDy >= 96 || (currentDy >= 36 && velocity > 0.55)) {
        triggerHaptic("tick");
        backdrop.classList.remove("open");
        setTimeout(() => {
          sheet.style.transform = "";
        }, 280);
      } else {
        sheet.style.transform = "";
      }
      currentDy = 0;
      crossedThreshold = false;
    };
    sheet.addEventListener("touchend", endDrag, { passive: true });
    sheet.addEventListener("touchcancel", endDrag, { passive: true });
  });

  // Spring Pull-to-Refresh on Home & Library views
  (() => {
    const ptrEl = $("ptr-indicator");
    const ptrLabel = $("ptr-label");
    if (!ptrEl) return;
    let ptrStartY = 0;
    let ptrPull = 0;
    let ptrActive = false;
    let ptrReady = false;
    let ptrBusy = false;
    const PTR_THRESHOLD = 72;

    const resetPtr = () => {
      ptrEl.classList.remove("visible", "ready", "refreshing");
      ptrEl.style.transform = "";
      ptrActive = false;
      ptrReady = false;
      ptrPull = 0;
    };

    document.addEventListener(
      "touchstart",
      (ev) => {
        if (ptrBusy || ev.touches.length !== 1) return;
        if (state.activeView !== "home" && state.activeView !== "library") return;
        if (document.querySelector(".backdrop.open")) return;
        const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
        if (scrollTop > 2) return;
        ptrStartY = ev.touches[0].clientY;
        ptrActive = true;
        ptrReady = false;
        ptrPull = 0;
      },
      { passive: true },
    );

    document.addEventListener(
      "touchmove",
      (ev) => {
        if (!ptrActive || ptrBusy || ev.touches.length !== 1) return;
        const rawDy = ev.touches[0].clientY - ptrStartY;
        if (rawDy <= 8) {
          if (ptrPull > 0) resetPtr();
          return;
        }
        const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
        if (scrollTop > 2) {
          resetPtr();
          return;
        }
        // Damped spring pull curve
        ptrPull = Math.min(110, rawDy * 0.48);
        ptrEl.classList.add("visible");
        const isReadyNow = ptrPull >= PTR_THRESHOLD;
        if (isReadyNow !== ptrReady) {
          ptrReady = isReadyNow;
          ptrEl.classList.toggle("ready", ptrReady);
          if (ptrReady) triggerHaptic("threshold");
        }
        if (ptrLabel) ptrLabel.textContent = ptrReady ? "Release to sync" : "Pull to sync";
        ptrEl.style.transition = "none";
        ptrEl.style.transform = `translate3d(-50%, ${(-26 + ptrPull * 0.55).toFixed(1)}px, 0) scale(${(0.92 + Math.min(0.08, ptrPull / 900)).toFixed(3)})`;
      },
      { passive: true },
    );

    const endPtr = async () => {
      if (!ptrActive) return;
      const shouldRefresh = ptrReady && !ptrBusy;
      ptrActive = false;
      ptrEl.style.transition = "";
      if (!shouldRefresh) {
        resetPtr();
        return;
      }
      ptrBusy = true;
      ptrEl.classList.add("visible", "refreshing");
      ptrEl.classList.remove("ready");
      if (ptrLabel) ptrLabel.textContent = "Syncing…";
      ptrEl.style.transform = "translate3d(-50%, 10px, 0) scale(1)";
      try {
        const profileId = getActiveProfile().profileId;
        if (isSyncConfiguredForProfile(profileId)) {
          await pullSyncPeers({ silent: true, incremental: true });
        } else {
          if (state.activeView === "home") renderHome();
          else if (state.activeView === "library") renderLibrary();
          triggerHaptic("confirm");
        }
      } catch {
        triggerHaptic("reject");
      } finally {
        setTimeout(() => {
          ptrBusy = false;
          resetPtr();
        }, 320);
      }
    };

    document.addEventListener("touchend", () => void endPtr(), { passive: true });
    document.addEventListener("touchcancel", resetPtr, { passive: true });
  })();

  trackers.bindEvents();

  // Reading Stats & Wrapped modal
  const statsModal = $("modal-reading-stats");
  let lastComputedStats = null;
  const openReadingStatsModal = () => {
    const profile = getActiveProfile();
    const works = getLibrary();
    const progress = loadProfileProgress(profile.profileId);
    const stats = computeReadingStats(works, progress);
    lastComputedStats = stats;

    if ($("reading-stats-subtitle")) {
      $("reading-stats-subtitle").textContent = profile.displayName
        ? `Profile: ${profile.displayName}`
        : "Cross-device summary";
    }
    const kpisEl = $("reading-stats-kpis");
    if (kpisEl) {
      kpisEl.innerHTML = `
        <div class="stats-kpi-card"><div class="stats-kpi-val">${stats.totalChaptersRead}</div><div class="stats-kpi-lbl">Chapters Read (${stats.totalPagesRead} pages)</div></div>
        <div class="stats-kpi-card"><div class="stats-kpi-val">${stats.currentStreakDays}d</div><div class="stats-kpi-lbl">Streak · Best ${stats.longestStreakDays}d</div></div>
        <div class="stats-kpi-card"><div class="stats-kpi-val">${stats.totalWorks}</div><div class="stats-kpi-lbl">${stats.startedPct}% started · ${stats.completedCount} done</div></div>
        <div class="stats-kpi-card"><div class="stats-kpi-val">${stats.chaptersLast30Days}</div><div class="stats-kpi-lbl">30d ch · ${stats.avgChaptersPerActiveDay.toFixed(1)}/active day</div></div>
      `;
    }

    const formatPalette = {
      manga: "#6366f1",
      manhwa: "#ec4899",
      manhua: "#f59e0b",
      webtoon: "#10b981",
      comics: "#3b82f6",
      oneshot: "#8b5cf6",
      novel: "#14b8a6",
      other: "#64748b",
    };
    const formatsWrap = $("reading-stats-formats-wrap");
    const formatsBar = $("reading-stats-formats-bar");
    const formatsEl = $("reading-stats-formats");
    if (formatsWrap && formatsBar && formatsEl) {
      formatsWrap.hidden = stats.formatBreakdown.length === 0;
      formatsBar.innerHTML = stats.formatBreakdown
        .map((f) => {
          const color = formatPalette[f.key] || "#64748b";
          return `<span class="stats-stacked-seg" style="width:${Math.max(4, f.sharePct)}%; background:${color};" title="${escapeHtml(f.label)}: ${f.titleCount} (${f.sharePct}%)"></span>`;
        })
        .join("");
      formatsEl.innerHTML = stats.formatBreakdown
        .map((f) => {
          const color = formatPalette[f.key] || "#64748b";
          return `<div class="stats-row"><span class="stats-row-name"><span class="stats-dot" style="background:${color};"></span>${escapeHtml(f.label)}</span><span class="stats-row-meta">${f.sharePct}% · ${f.titleCount} titles · ${f.readChapters} ch</span></div>`;
        })
        .join("");
    }

    const tagsWrap = $("reading-stats-tags-wrap");
    const tagsEl = $("reading-stats-tags");
    const genreCountEl = $("reading-stats-genre-count");
    if (tagsWrap && tagsEl) {
      tagsWrap.hidden = stats.totalWorks === 0 && stats.topGenres.length === 0;
      if (genreCountEl) {
        genreCountEl.textContent = stats.totalUniqueGenres > 0 ? `${stats.totalUniqueGenres} genres` : "";
      }
      if (stats.topGenres.length === 0) {
        tagsEl.innerHTML = `<div class="muted" style="font-size:12px;">Sync or refresh title metadata to see genre insights (Action, Fantasy, Romance, etc.).</div>`;
      } else {
        tagsEl.innerHTML = stats.topGenres
          .slice(0, 8)
          .map(
            (g, idx) => `
              <div class="stats-progress-item">
                <div class="stats-row">
                  <span class="stats-row-name"><strong>#${idx + 1}</strong> ${escapeHtml(g.label)}</span>
                  <span class="stats-row-meta">${g.sharePct}% · ${g.titleCount} titles · ${g.readChapters} ch</span>
                </div>
                <div class="stats-track"><div class="stats-track-fill" style="width:${g.barPct}%;"></div></div>
              </div>
            `,
          )
          .join("");
      }
    }

    const statusWrap = $("reading-stats-status-wrap");
    const statusBar = $("reading-stats-status-bar");
    const statusLegend = $("reading-stats-status-legend");
    if (statusWrap && statusBar && statusLegend) {
      statusWrap.hidden = stats.totalWorks === 0;
      const slices = [
        { label: "Reading", count: stats.readingCount, color: "#6366f1" },
        { label: "Completed", count: stats.completedCount, color: "#10b981" },
        { label: "Unread", count: stats.unreadCount, color: "#64748b" },
      ].filter((s) => s.count > 0);
      statusBar.innerHTML = slices
        .map((s) => {
          const pct = Math.round((s.count / Math.max(1, stats.totalWorks)) * 100);
          return `<span class="stats-stacked-seg" style="width:${Math.max(4, pct)}%; background:${s.color};" title="${s.label}: ${s.count}"></span>`;
        })
        .join("");
      statusLegend.innerHTML = slices
        .map((s) => {
          const pct = Math.round((s.count / Math.max(1, stats.totalWorks)) * 100);
          return `<span class="stats-row-name"><span class="stats-dot" style="background:${s.color};"></span>${s.label} (${s.count} · ${pct}%)</span>`;
        })
        .join("");
    }

    const chartEl = $("reading-stats-chart");
    if (chartEl) {
      const maxCount = Math.max(1, ...stats.daily7.map((d) => d.count));
      chartEl.innerHTML = stats.daily7
        .map((d) => {
          const pct = Math.max(8, Math.round((d.count / maxCount) * 100));
          return `<div class="stats-bar-col" title="${escapeHtml(d.dateIso)}: ${d.count} ch"><div class="stats-bar-fill" style="height:${d.count > 0 ? pct : 6}%; opacity:${d.count > 0 ? 1 : 0.25};"></div><div class="stats-bar-lbl">${escapeHtml(d.label)}</div></div>`;
        })
        .join("");
    }

    const weekdayWrap = $("reading-stats-weekday-wrap");
    const weekdayEl = $("reading-stats-weekday");
    const peakDayEl = $("reading-stats-peak-day");
    if (weekdayWrap && weekdayEl) {
      weekdayWrap.hidden = stats.weekdayRhythm.length === 0;
      if (peakDayEl) peakDayEl.textContent = stats.peakDayLabel ? `Peak: ${stats.peakDayLabel}` : "";
      weekdayEl.innerHTML = stats.weekdayRhythm
        .map((d) => {
          const isPeak = d.label === stats.peakDayLabel && d.count > 0;
          return `<div class="stats-bar-col" title="${escapeHtml(d.label)}: ${d.count} ch"><div class="stats-bar-fill" style="height:${d.count > 0 ? Math.max(10, d.barPct) : 6}%; opacity:${d.count > 0 ? (isPeak ? 1 : 0.65) : 0.22};"></div><div class="stats-bar-lbl">${escapeHtml(d.label)}</div></div>`;
        })
        .join("");
    }

    const mostReadWrap = $("reading-stats-mostread-wrap");
    const mostReadEl = $("reading-stats-mostread");
    if (mostReadWrap && mostReadEl) {
      mostReadWrap.hidden = stats.mostReadTitles.length === 0;
      const maxCh = Math.max(1, stats.mostReadTitles[0]?.readChapters || 1);
      mostReadEl.innerHTML = stats.mostReadTitles
        .map(
          (item, idx) => `
            <div class="stats-progress-item">
              <div class="stats-row">
                <span class="stats-row-name"><strong>#${idx + 1}</strong> ${escapeHtml(item.title)}</span>
                <span class="stats-row-meta">${item.readChapters} ch</span>
              </div>
              <div class="stats-track"><div class="stats-track-fill accent-alt" style="width:${Math.max(8, Math.round((item.readChapters / maxCh) * 100))}%;"></div></div>
            </div>
          `,
        )
        .join("");
    }

    const authorsWrap = $("reading-stats-authors-wrap");
    const authorsEl = $("reading-stats-authors");
    if (authorsWrap && authorsEl) {
      authorsWrap.hidden = stats.topAuthors.length === 0;
      const maxAuth = Math.max(1, stats.topAuthors[0]?.titleCount || 1);
      authorsEl.innerHTML = stats.topAuthors
        .map(
          (x) => `
            <div class="stats-progress-item">
              <div class="stats-row">
                <span class="stats-row-name">${escapeHtml(x.author)}</span>
                <span class="stats-row-meta">${x.titleCount} titles · ${x.readChapters} ch</span>
              </div>
              <div class="stats-track"><div class="stats-track-fill" style="width:${Math.max(8, Math.round((x.titleCount / maxAuth) * 100))}%;"></div></div>
            </div>
          `,
        )
        .join("");
    }

    const sourcesWrap = $("reading-stats-sources-wrap");
    const sourcesEl = $("reading-stats-sources");
    if (sourcesWrap && sourcesEl) {
      sourcesWrap.hidden = stats.topSources.length === 0;
      const maxSrc = Math.max(1, stats.topSources[0]?.titleCount || 1);
      sourcesEl.innerHTML = stats.topSources
        .map(
          (s) => `
            <div class="stats-progress-item">
              <div class="stats-row">
                <span class="stats-row-name">${escapeHtml(s.name)}</span>
                <span class="stats-row-meta">${s.titleCount} titles · ${s.readChapters} ch</span>
              </div>
              <div class="stats-track"><div class="stats-track-fill accent-alt" style="width:${Math.max(8, Math.round((s.titleCount / maxSrc) * 100))}%;"></div></div>
            </div>
          `,
        )
        .join("");
    }

    const copyBtn = $("btn-copy-reading-wrapped");
    if (copyBtn) {
      copyBtn.hidden = Boolean(profile.isStealth || profile.isVault || profile.nsfw);
    }
    statsModal?.classList.add("open");
  };
  $("btn-open-reading-stats")?.addEventListener("click", openReadingStatsModal);
  $("btn-close-reading-stats")?.addEventListener("click", () => statsModal?.classList.remove("open"));
  statsModal?.addEventListener("click", (ev) => {
    if (ev.target === statsModal) statsModal.classList.remove("open");
  });
  $("btn-copy-reading-wrapped")?.addEventListener("click", async () => {
    const profile = getActiveProfile();
    if (profile.isStealth || profile.isVault || profile.nsfw) {
      showToast("Wrapped sharing is disabled in Private Vault profiles.");
      return;
    }
    const text = formatReadingWrappedText(
      lastComputedStats || computeReadingStats(getLibrary(), loadProfileProgress(profile.profileId)),
      profile.displayName || "",
    );
    try {
      await navigator.clipboard?.writeText(text);
      showToast("Copied Reading Wrapped card to clipboard!");
    } catch {
      window.prompt("Copy your Reading Wrapped card:", text);
    }
  });

  // Saved Searches & Custom Source Groups
  $("btn-save-current-search")?.addEventListener("click", () => {
    const q = state.searchQuery.trim();
    if (!q) return;
    const profileId = getActiveProfile().profileId;
    saveSavedSearch(profileId, { query: q, scope: state.searchScope });
    renderSearchView();
    showToast(`Saved search "${q}"`);
  });

  $("btn-add-source-group")?.addEventListener("click", () => {
    const profileId = getActiveProfile().profileId;
    const installed = plugins.getInstalledPluginsList(profileId);
    if (!installed.length) {
      showToast("Install at least one plugin in Browse before creating a Source Group.");
      return;
    }
    const groupName = window.prompt("New Source Group name (e.g. Manhwa, Indonesian):");
    if (!groupName || !groupName.trim()) return;
    const available = installed.map((r) => r.pluginId).join(", ");
    const picked = window.prompt(
      `Enter comma-separated plugin IDs for "${groupName.trim()}"\nInstalled: ${available}`,
      available,
    );
    if (!picked || !picked.trim()) return;
    const ids = picked.split(",").map((s) => s.trim()).filter(Boolean);
    saveSourceGroup(profileId, { name: groupName.trim(), sourceIds: ids });
    renderSearchView();
    showToast(`Saved source group "${groupName.trim()}" (${ids.length} source(s))`);
  });

  // Download Queue & floating status bar events
  const dlQueueModal = $("modal-download-queue");
  const openDownloadQueueModal = () => {
    downloads.updateDownloadUi();
    dlQueueModal?.classList.add("open");
  };
  $("btn-open-download-queue")?.addEventListener("click", openDownloadQueueModal);
  $("btn-dl-bar-open")?.addEventListener("click", openDownloadQueueModal);
  $("btn-close-download-queue")?.addEventListener("click", () => dlQueueModal?.classList.remove("open"));
  dlQueueModal?.addEventListener("click", (ev) => {
    if (ev.target === dlQueueModal) dlQueueModal.classList.remove("open");
  });
  const toggleDownloadPause = () => {
    if (downloads.getSummary().paused) downloads.resumeQueue();
    else downloads.pauseQueue();
  };
  $("btn-dl-bar-pause")?.addEventListener("click", toggleDownloadPause);
  $("btn-dl-queue-pause")?.addEventListener("click", toggleDownloadPause);
  $("btn-dl-queue-clear")?.addEventListener("click", () => downloads.clearCompleted());
  $("btn-dl-queue-cancel-all")?.addEventListener("click", () => downloads.cancelAll());

  // Native Android in-app update checker row & What's New sheet
  const appUpdateModal = $("modal-app-update");
  $("btn-close-app-update")?.addEventListener("click", () => appUpdateModal?.classList.remove("open"));
  $("btn-app-update-later")?.addEventListener("click", () => appUpdateModal?.classList.remove("open"));
  appUpdateModal?.addEventListener("click", (ev) => {
    if (ev.target === appUpdateModal) appUpdateModal.classList.remove("open");
  });
  $("btn-app-update-skip")?.addEventListener("click", () => {
    if (pendingUpdateInfo?.latestTag) {
      setSkippedUpdateTag(pendingUpdateInfo.latestTag);
      renderHomeAppUpdateBanner(pendingUpdateInfo);
    }
    triggerHaptic("tick");
    appUpdateModal?.classList.remove("open");
  });
  $("btn-app-update-install")?.addEventListener("click", () => {
    triggerHaptic("light");
    startAppUpdateInstall(pendingUpdateInfo);
  });

  const appUpdateBtn = $("btn-check-app-update");
  if (appUpdateBtn && isNativeAndroidRuntime()) {
    appUpdateBtn.hidden = false;
    appUpdateBtn.addEventListener("click", () => {
      if (pendingUpdateInfo?.hasUpdate && pendingUpdateInfo.downloadUrl) {
        openAppUpdateSheet(pendingUpdateInfo);
        return;
      }
      checkNativeAppUpdate({ silent: false });
    });
  }

  // Sync & GLC Drive OAuth2 / PKCE events
  $("sync-backend")?.addEventListener("change", updateSyncBackendFields);
  $("btn-glc-oauth-signin")?.addEventListener("click", () => startGlcOAuthSignIn({ prompt: "login" }));
  $("btn-glc-oauth-switch")?.addEventListener("click", () => startGlcOAuthSignIn({ useActiveSession: true }));
  $("btn-sync-quick-switch")?.addEventListener("click", () => startGlcOAuthSignIn({ prompt: "login" }));
  $("btn-sync-quick-signout")?.addEventListener("click", signOutAndRevokeGlcOAuth);
  $("btn-sync-quick-pull")?.addEventListener("click", triggerQuickSync);
  $("btn-sync-quick-push")?.addEventListener("click", pushSyncSnapshot);
  $("btn-account-glc-signin")?.addEventListener("click", () => {
    saveOnboardingSeen(true);
    closeAccountSheet();
    startGlcOAuthSignIn();
  });
  $("btn-glc-oauth-signout")?.addEventListener("click", signOutAndRevokeGlcOAuth);
  $("btn-sync-save")?.addEventListener("click", () => {
    saveProfileSyncConfig(getActiveProfile().profileId, readSyncForm());
    renderStatusFooter();
    showToast("Sync settings saved for active profile");
  });
  $("btn-sync-dryrun")?.addEventListener("click", runSyncDryRun);
  $("btn-sync-pull")?.addEventListener("click", () => pullSyncPeers());
  $("btn-sync-push")?.addEventListener("click", () => pushSyncSnapshot());

  // Opt-in chapter update alerts toggle (Android native POST_NOTIFICATIONS or browser Notification API)
  const alertsToggle = $("sync-update-alerts-toggle");
  if (alertsToggle) {
    alertsToggle.checked = loadUpdateAlertsConfig().enabled;
    alertsToggle.addEventListener("change", async () => {
      const enabled = Boolean(alertsToggle.checked);
      const prev = loadUpdateAlertsConfig();
      if (enabled) {
        if (isNativeAndroidRuntime()) {
          requestNativeNotificationPermission();
        } else if (typeof Notification !== "undefined" && Notification.permission === "default") {
          try {
            const perm = await Notification.requestPermission();
            if (perm !== "granted") {
              alertsToggle.checked = false;
              saveUpdateAlertsConfig({ ...prev, enabled: false });
              showToast("Browser notification permission was not granted");
              return;
            }
          } catch {
            // keep enabled for in-app toast fallback
          }
        }
      }
      saveUpdateAlertsConfig({ ...prev, enabled });
      showToast(enabled ? "Chapter update alerts enabled" : "Chapter update alerts disabled");
    });
  }

  // Flush pending local changes when backgrounding/closing and pull updates when returning or reconnecting
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      sync.flushPendingAutoPush();
    } else if (document.visibilityState === "visible") {
      sync.maybeAutoPullOnResume();
    }
  });
  window.addEventListener("online", () => {
    const active = getActiveProfile();
    if (active) sync.updateGlcOAuthStatusUi(loadProfileSyncConfig(active.profileId));
    sync.maybeAutoPullOnResume({ force: true });
    sync.flushPendingAutoPush();
  });
  window.addEventListener("offline", () => {
    const active = getActiveProfile();
    if (active) sync.updateGlcOAuthStatusUi(loadProfileSyncConfig(active.profileId));
  });
  window.addEventListener("pagehide", () => {
    sync.flushPendingAutoPush();
  });

  // First-Run Welcome Onboarding sheet
  const onboardModal = $("modal-onboarding");
  let afterOnboarding = null;
  const closeOnboarding = () => {
    saveOnboardingSeen(true);
    onboardModal?.classList.remove("open");
    const next = afterOnboarding;
    afterOnboarding = null;
    next?.();
  };
  // Every way out of the welcome step goes through the normalization question first,
  // including sign-in, which leaves the page.
  const leaveWelcome = (next = null) => {
    afterOnboarding = next;
    if (getCatalogContribChoice() === "ask") {
      saveOnboardingSeen(true);
      openOnboardingStep("normalize");
      return;
    }
    closeOnboarding();
  };
  const answerNormalizeQuestion = (accepted) => {
    setCatalogAutoContributeEnabled(accepted);
    social.renderCatalogContribSwitch();
    if (accepted) social.scheduleLibraryCatalogContribution(3000);
    closeOnboarding();
  };
  // Closing the question without choosing counts as a no.
  const dismissOnboarding = () => {
    if (isNormalizeQuestionOpen()) answerNormalizeQuestion(false);
    else leaveWelcome();
  };
  $("btn-normalize-yes")?.addEventListener("click", () => answerNormalizeQuestion(true));
  $("btn-normalize-no")?.addEventListener("click", () => answerNormalizeQuestion(false));
  $("btn-onboard-glc-signin")?.addEventListener("click", () => {
    leaveWelcome(() => startGlcOAuthSignIn());
  });
  $("btn-onboard-add-source")?.addEventListener("click", () => {
    leaveWelcome(() => navigateToAddFirstSource());
  });
  $("btn-onboard-try-creators")?.addEventListener("click", () => {
    leaveWelcome(() => navigateToCreatorsShelf());
  });
  $("btn-onboard-glc-signup")?.addEventListener("click", () => {
    saveOnboardingSeen(true);
  });
  $("btn-onboard-byos")?.addEventListener("click", () => {
    leaveWelcome(() => {
      openAccountSheet("sync");
      if ($("sync-advanced-details")) $("sync-advanced-details").open = true;
    });
  });
  $("btn-onboard-tachibk")?.addEventListener("click", () => {
    leaveWelcome(() => openAccountSheet("backup"));
  });
  $("btn-onboard-skip")?.addEventListener("click", () => {
    leaveWelcome(() => {
      if (shouldGuideToAddSource(getZeroSourceState())) navigateToAddFirstSource();
    });
  });
  onboardModal?.addEventListener("click", (ev) => {
    // A stray tap outside must not answer the question for them.
    if (ev.target === onboardModal && !isNormalizeQuestionOpen()) dismissOnboarding();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && onboardModal?.classList.contains("open")) {
      dismissOnboarding();
    }
  });

  social.bindSocialEvents();
  plugins.bindPluginAuthEvents();
  apkExt.bindEvents();
  creators.bindEvents();
  sourceAssistant.bindEvents();

  // Native Android volume-key reader handler
  window.__MSYNC_ANDROID_VOLUME__ = (direction) => reader.handleVolumeKey(direction);

  const BACK_MODAL_PRIORITY = [
    "modal-confirm-sheet",
    "modal-app-update",
    "modal-source-assistant",
    "modal-onboarding",
    "modal-chapter-comments",
    "modal-download-queue",
    "modal-downloads",
    "modal-migrate-source",
    "modal-apk-source-prefs",
    "modal-reading-stats",
    "modal-work-detail",
    "modal-profile",
    "modal-pin",
    "modal-create-profile",
    "modal-account",
    "modal-reader-display",
  ];

  const getTopOpenModal = () => {
    for (const id of BACK_MODAL_PRIORITY) {
      const el = $(id);
      if (el?.classList.contains("open")) return el;
    }
    return null;
  };

  const resetPredictiveBackStyles = () => {
    for (const id of BACK_MODAL_PRIORITY) {
      const el = $(id);
      if (!el) continue;
      el.style.opacity = "";
      const sheet = el.querySelector(".modal");
      if (sheet) {
        sheet.style.transition = "";
        sheet.style.transform = "";
      }
    }
  };

  // Android 14+ predictive back live gesture feedback on open bottom sheets
  window.__MSYNC_ANDROID_BACK_PROGRESS__ = (progress, edge) => {
    const top = getTopOpenModal();
    if (!top) return;
    const sheet = top.querySelector(".modal");
    if (!sheet) return;
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    const dir = edge === 1 ? -1 : 1;
    sheet.style.transition = "none";
    sheet.style.transform = `translate3d(${(dir * p * 36).toFixed(1)}px, ${(p * 42).toFixed(1)}px, 0) scale(${(1 - p * 0.06).toFixed(3)})`;
    top.style.opacity = String(Math.max(0.35, 1 - p * 0.55));
  };

  window.__MSYNC_ANDROID_BACK_CANCEL__ = () => {
    resetPredictiveBackStyles();
  };

  // Native Android back gesture / hardware back handler (returns true if consumed in-app)
  window.__MSYNC_ANDROID_BACK__ = () => {
    resetPredictiveBackStyles();
    if (document.body.classList.contains("privacy-shield")) {
      document.body.classList.remove("privacy-shield");
      setNativePrivacyMode(Boolean(state.session?.activeProfile?.flagSecure));
      return true;
    }
    for (const id of BACK_MODAL_PRIORITY) {
      const el = $(id);
      if (el?.classList.contains("open")) {
        triggerHaptic("tick");
        if (id === "modal-onboarding") dismissOnboarding();
        else if (id === "modal-account") goBackInAccount();
        else el.classList.remove("open");
        return true;
      }
    }
    const pluginDrawer = $("drawer-plugin-setup");
    if (pluginDrawer && !pluginDrawer.hidden) {
      pluginDrawer.hidden = true;
      return true;
    }
    if (state.activeView === "reader") {
      triggerHaptic("tick");
      document.body.classList.remove("reader-chrome-hidden");
      setNativeImmersiveMode(false);
      switchView(state.previousView && state.previousView !== "reader" ? state.previousView : "library");
      return true;
    }
    const startTab = loadStartTab();
    if (state.activeView !== startTab) {
      triggerHaptic("tick");
      switchView(startTab);
      return true;
    }
    return false;
  };
}

function isNormalizeQuestionOpen() {
  return Boolean($("modal-onboarding")?.classList.contains("open")) && !$("onboard-step-normalize")?.hidden;
}

function openOnboardingStep(step) {
  const modal = $("modal-onboarding");
  if (!modal) return;
  const asking = step === "normalize";
  if ($("onboard-step-welcome")) $("onboard-step-welcome").hidden = asking;
  if ($("onboard-step-normalize")) $("onboard-step-normalize").hidden = !asking;
  modal.setAttribute("aria-labelledby", asking ? "onboarding-normalize-title" : "onboarding-title");
  modal.classList.add("open");
  if (asking) $("onboarding-normalize-title")?.focus({ preventScroll: true });
}

function maybeShowFirstRunOnboarding() {
  if (new URLSearchParams(window.location.search).has("code")) return;
  const isFreshStart =
    !loadOnboardingSeen() &&
    getLibrary().length === 0 &&
    !isSyncConfiguredForProfile(getActiveProfile().profileId);
  if (isFreshStart) openOnboardingStep("welcome");
  // Already using the app, or left before answering: ask only the question.
  else if (getCatalogContribChoice() === "ask") openOnboardingStep("normalize");
}

/* ---------- BOOTSTRAP ---------- */
async function boot() {
  applyTheme(loadTheme());
  applyLanguage(loadLanguage());
  applyGridColumns(state.gridColumns);
  const bootProfileId = getActiveProfile().profileId;
  await hydrateProfileDataFromIdb(bootProfileId);
  const bootParams = new URLSearchParams(window.location.search);
  const hasOAuthCode = bootParams.has("code");
  if (hasOAuthCode) {
    state.syncLoadingMessage = "Completing GL Account sign-in…";
  } else if (getLibrary().length === 0 && isSyncConfiguredForProfile(bootProfileId)) {
    state.syncLoadingMessage = "Syncing your library from GLC Drive…";
  }
  syncStartTabControls();
  hydrateProviderForm();
  bindEvents();
  switchView(loadStartTab());
  // Paint the initial start tab synchronously on boot so SplashScreen hides onto populated UI (not blank).
  if (state.activeView === "home") renderHome();
  else if (state.activeView === "library") renderLibrary();
  else if (state.activeView === "search") renderSearchView();
  // Signal native Android SplashScreen that the themed shell is painted and ready.
  requestAnimationFrame(() => {
    try {
      window.__MSYNC_ANDROID_BRIDGE__?.notifyAppReady?.();
    } catch {
      // ignore outside native Android
    }
  });
  loadAnchorCatalogOnce();

  if (isAndroidBiometricAvailable()) {
    if ($("btn-pin-biometric")) $("btn-pin-biometric").hidden = false;
    if (loadBiometricLockEnabled()) {
      document.body.classList.add("privacy-shield");
      requestAndroidBiometricAuth("Unlock Komikumo Exp", "Use fingerprint, face, or device PIN").then((res) => {
        if (res.ok) document.body.classList.remove("privacy-shield");
      });
    }
  }

  if ("serviceWorker" in navigator && !isNativeAppRuntime()) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  try {
    state.bridge = await loadMsyncWasm();
    state.coreVersion = (() => {
      try {
        return unwrapEnvelope(state.bridge.version()) || "0.5.1";
      } catch {
        return "0.5.1";
      }
    })();
    state.session = new ProfileSessionController(
      state.bridge,
      loadRegistry(),
      (privacyEnabled) => {
        if (!privacyEnabled) document.body.classList.remove("privacy-shield");
        try {
          window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(Boolean(privacyEnabled));
        } catch {
          // ignore outside native Android
        }
      },
    );
    $("wasm-dot")?.classList.add("ready");
    if ($("wasm-label")) $("wasm-label").textContent = "Engine ready";
    const sameBootProfile = getActiveProfile().profileId === bootProfileId;
    onActiveProfileChanged({ skipInitialActiveRender: sameBootProfile });
    renderStatusFooter();
    updateNormalizerLab();
    const handledOAuth = await handleGlcOAuthCallbackOnBoot();
    await creators.handleCreatorDeepLinkOnBoot();
    const handleAppDeepLinkUrl = async (rawUrl) => {
      try {
        const parsed = new URL(String(rawUrl || window.location.href), window.location.origin);
        const params = parsed.searchParams;
        const searchQ = params.get("q")?.trim();
        const openTitle = params.get("openTitle")?.trim();
        const openPane = params.get("open")?.trim();
        const addRepoUrl = params.get("addRepo")?.trim();
        const addRepoKey = params.get("key")?.trim() || null;
        const importListParam = params.get("importList")?.trim();
        const pathListMatch = parsed.pathname.replace(/\/+$/, "").match(/^\/(?:l|lists)\/([^/]+)$/);
        const importListSlug = importListParam || (pathListMatch ? decodeURIComponent(pathListMatch[1]) : "");

        if (importListSlug) {
          await social.importSharedList(importListSlug);
        } else if (addRepoUrl) {
          await plugins.handleAddRepoDeepLink(addRepoUrl, addRepoKey);
        } else if (openPane === "sync") {
          openAccountSheet("sync");
        } else if (openTitle) {
          const normSlug = openTitle.toLowerCase().replace(/[^a-z0-9]+/g, "");
          const normQ = String(searchQ || openTitle).toLowerCase().replace(/[^a-z0-9]+/g, "");
          const works = getLibrary();
          const match = works.find((w) => {
            const ct = String(w?.canonicalTitle || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
            if (ct && (ct === normSlug || ct === normQ)) return true;
            if (w?.workId === openTitle) return true;
            const extVals = Object.values(w?.externalIds || {}).map((v) => String(v || "").toLowerCase());
            return extVals.includes(openTitle.toLowerCase());
          });
          if (match) {
            openWorkDetail(match);
          } else {
            const fallbackQ = searchQ || openTitle.replace(/[-_]+/g, " ").trim();
            state.searchQuery = fallbackQ;
            state.searchScope = "online";
            if ($("global-search-input")) $("global-search-input").value = fallbackQ;
            switchView("search");
          }
        } else if (searchQ) {
          state.searchQuery = searchQ;
          state.searchScope = "online";
          if ($("global-search-input")) $("global-search-input").value = searchQ;
          switchView("search");
        } else {
          return false;
        }

        if (rawUrl === window.location.href) {
          const cleanUrl = new URL(window.location.href);
          for (const key of ["importList", "addRepo", "key", "q", "openTitle", "open"]) {
            cleanUrl.searchParams.delete(key);
          }
          window.history.replaceState({}, "", cleanUrl.toString());
        }
        return true;
      } catch {
        return false;
      }
    };
    window.__MSYNC_HANDLE_DEEP_LINK__ = (url) => {
      void handleAppDeepLinkUrl(url);
    };
    await handleAppDeepLinkUrl(window.location.href);
    renderDomainMigrationBanner();

    maybeShowFirstRunOnboarding();
    startLiveSyncPolling();
    if (!handledOAuth && isSyncConfiguredForProfile(getActiveProfile().profileId)) {
      pullSyncPeers({ silent: true }).catch(() => {});
    }
    const alertCfg = loadUpdateAlertsConfig();
    if (alertCfg.enabled && Date.now() - alertCfg.lastCheckedAtMs > 30 * 60_000) {
      checkOnlineChapterUpdates({ silent: true }).catch(() => {});
    } else {
      const conn = typeof navigator !== "undefined" ? navigator.connection : null;
      const wifiBlocked = Boolean(
        conn?.saveData || (sync.isSyncWifiOnlyEnabled() && String(conn?.type || "").toLowerCase() === "cellular"),
      );
      plugins.maybeRunScheduledChapterCheck?.({ wifiBlocked }).catch(() => {});
    }
    backups.maybeRunScheduledBackup().catch(() => {});
    social.scheduleLibraryCatalogContribution(3000);
    if (isNativeAndroidRuntime()) {
      checkNativeAppUpdate({ silent: true });
    }
  } catch (err) {
    $("wasm-dot")?.classList.add("error");
    if ($("wasm-label")) $("wasm-label").textContent = "Engine error";
    showToast(`Failed to initialize reader engine: ${err.message}`);
  }
}

boot();



