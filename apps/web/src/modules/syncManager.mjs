import {
  MsyncSyncClient,
  GlcOAuthPkceClient,
  DEFAULT_GLC_OAUTH_CONFIG,
  formatSyncDiagnostics,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileProgress,
  saveProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  loadProfilePeerHeads,
  saveProfilePeerHeads,
  loadProfileSyncOpSignatures,
  saveProfileSyncOpSignatures,
  loadProfilePluginRepos,
  saveProfilePluginRepos,
  loadProfilePluginRepoTombstones,
  saveProfilePluginRepoTombstones,
  loadProfileInstalledPlugins,
  loadProfileInstalledPluginTombstones,
  saveProfileSyncedExtensionStores,
  loadProfileCategories,
  saveProfileCategories,
  loadProfileTracks,
  saveProfileTracks,
  loadProviderConfig,
  saveProviderConfig,
  loadCorsRelayConfig,
  saveCorsRelayConfig,
  saveOnboardingSeen,
} from "../store.mjs";
import { GLC_PKCE_SESSION_KEY, escapeHtml, getRuntimeHttpFetch } from "./runtime.mjs";
import { triggerHaptic } from "./haptics.mjs";

export function isAutoSyncBlockedByNetwork(connection, wifiOnly = false) {
  if (connection?.saveData) return true;
  if (!wifiOnly) return false;
  const connType = String(connection?.type || "").toLowerCase();
  if (connType === "cellular") return true;
  return false;
}

export function formatRelativeSyncTime(tsMs, nowMs = Date.now()) {
  const ts = Number(tsMs) || 0;
  if (ts <= 0) return "Never";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

/**
 * Pure selector for the Home sync status banner.
 * Returns null when everything is healthy/idle so the Home screen stays uncluttered.
 */
export function computeSyncStatusBannerState({
  connected = false,
  online = true,
  phase = "idle",
  error = "",
  hasPendingPush = false,
  wifiBlocked = false,
} = {}) {
  if (!connected) return null;
  const errStr = String(error || "").trim();
  const isAuthErr = /\b401\b|expired|revoked|unauthorized|sign in again/i.test(errStr);
  if (phase === "error" && isAuthErr) {
    return {
      kind: "reauth",
      title: "Cloud sync session expired",
      subtitle: "Sign in again to resume automatic sync across devices.",
      actionLabel: "Sign In",
    };
  }
  if (!online && hasPendingPush) {
    return {
      kind: "offline_pending",
      title: "Offline · changes saved locally",
      subtitle: "Your reading progress will upload automatically when back online.",
      actionLabel: "Sync Info",
    };
  }
  if (wifiBlocked && hasPendingPush) {
    return {
      kind: "wifi_paused",
      title: "Sync waiting for Wi-Fi",
      subtitle: "Wi-Fi Only mode is on — tap Sync Now to upload on mobile data.",
      actionLabel: "Sync Now",
    };
  }
  if (phase === "error" && errStr) {
    return {
      kind: "error",
      title: "Cloud sync paused",
      subtitle: errStr.slice(0, 120),
      actionLabel: "Retry Sync",
    };
  }
  return null;
}

/**
 * Summarizes this device + known remote sync peers (e.g. Mihon Sync, Desktop, other phones)
 * sorted by most recent sync timestamp.
 */
export function summarizePeerDevices({
  peerHeads = {},
  localDeviceId = "",
  localDeviceLabel = "This device",
  localSyncedAtMs = 0,
  localHeadSeq = 0,
  nowMs = Date.now(),
} = {}) {
  const entries = [];
  if (localDeviceId) {
    entries.push({
      deviceId: localDeviceId,
      name: localDeviceLabel,
      isLocal: true,
      headSeq: Number(localHeadSeq) || 0,
      updatedAtMs: Number(localSyncedAtMs) || 0,
      relativeTime: formatRelativeSyncTime(localSyncedAtMs, nowMs),
    });
  }
  for (const [peerId, head] of Object.entries(peerHeads || {})) {
    if (!peerId || peerId === localDeviceId) continue;
    const updatedAtMs = Number(head?.updatedAtMs || head?.updatedAt || head?.pushedAtMs || 0);
    const headSeq = Number(head?.headSeq || head?.seq || 0);
    const rawName = String(head?.deviceName || head?.label || "").trim();
    const label = rawName || (/^msync-/i.test(peerId) ? `Komikumo (${peerId.slice(-6)})` : `Komikumo (${peerId.slice(0, 8)})`);
    entries.push({
      deviceId: peerId,
      name: label,
      isLocal: false,
      headSeq,
      updatedAtMs,
      relativeTime: formatRelativeSyncTime(updatedAtMs, nowMs),
    });
  }
  return entries.sort((a, b) => {
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  });
}

/** Error text for a pull that couldn't read every peer file, or "" when nothing is missing. */
export function describeIncompletePull(incompletePeers) {
  const peers = incompletePeers || [];
  if (peers.length === 0) return "";
  const count = peers.reduce((sum, p) => sum + p.failedFileCount, 0);
  const files = count === 1 ? "1 sync file" : `${count} sync files`;
  return `Couldn't read ${files} from ${peers.map((p) => p.deviceName).join(", ")}. Some changes are missing. Will retry on the next sync.`;
}

/**
 * Diffs canonical snapshot ops against previously pushed op signatures and synthesizes
 * incremental tombstone ops (`MANGA_FAVORITE(false)`, `CATEGORY_DELETE`, `PORTABLE_REPO_DELETE`,
 * `TRACK_DELETE`) so ordinary removals stay on the tiny delta path instead of forcing full
 * snapshot re-uploads. Sets `requiresCompaction = true` only for unrecognized removed keys.
 */
export function computeDeltaOpsWithTombstones({
  ops = [],
  prevSigs = {},
  buildOpKeyAndSig,
  deviceId = "",
  nowMs = Date.now(),
}) {
  const nextSigs = {};
  const changedOps = [];
  for (const op of ops) {
    const { key, sig } = buildOpKeyAndSig(op);
    nextSigs[key] = sig;
    if (prevSigs[key] !== sig) {
      changedOps.push(op);
    }
  }

  const removedKeys = Object.keys(prevSigs || {}).filter((k) => !(k in nextSigs));
  const unfavoritedMangaKeys = new Set();
  const tombstoneOps = [];
  let requiresCompaction = false;
  let synthIdx = 0;
  const nextOpId = (prefix) => `${prefix}-${nowMs}-${++synthIdx}`;

  for (const key of removedKeys) {
    if (key.startsWith("MANGA_FAVORITE|")) {
      const rest = key.slice("MANGA_FAVORITE|".length);
      const sep = rest.indexOf("|");
      if (sep > 0) {
        const source = Number(rest.slice(0, sep)) || 0;
        const url = rest.slice(sep + 1);
        if (url) {
          unfavoritedMangaKeys.add(rest);
          tombstoneOps.push({
            opId: nextOpId("unfav"),
            deviceId,
            seq: 0,
            timestamp: nowMs,
            type: "MANGA_FAVORITE",
            manga: { source, url },
            favorite: false,
            favoriteAtMs: nowMs,
          });
          continue;
        }
      }
      requiresCompaction = true;
    } else if (key.startsWith("CATEGORY_UPSERT|")) {
      const categoryName = key.slice("CATEGORY_UPSERT|".length);
      if (categoryName) {
        tombstoneOps.push({
          opId: nextOpId("catdel"),
          deviceId,
          seq: 0,
          timestamp: nowMs,
          type: "CATEGORY_DELETE",
          categoryName,
        });
        continue;
      }
      requiresCompaction = true;
    } else if (key.startsWith("PORTABLE_REPO_UPSERT|")) {
      const portableRepoUrl = key.slice("PORTABLE_REPO_UPSERT|".length);
      if (portableRepoUrl) {
        tombstoneOps.push({
          opId: nextOpId("repodel"),
          deviceId,
          seq: 0,
          timestamp: nowMs,
          type: "PORTABLE_REPO_DELETE",
          portableRepoUrl,
        });
        continue;
      }
      requiresCompaction = true;
    } else if (key.startsWith("TRACK_UPSERT|")) {
      const rest = key.slice("TRACK_UPSERT|".length);
      const firstSep = rest.indexOf("|");
      const lastSep = rest.lastIndexOf("|");
      if (firstSep > 0 && lastSep > firstSep) {
        const source = Number(rest.slice(0, firstSep)) || 0;
        const url = rest.slice(firstSep + 1, lastSep);
        const trackerId = Number(rest.slice(lastSep + 1)) || 0;
        if (url && trackerId > 0) {
          tombstoneOps.push({
            opId: nextOpId("trdel"),
            deviceId,
            seq: 0,
            timestamp: nowMs,
            type: "TRACK_DELETE",
            manga: { source, url },
            trackerId,
          });
          continue;
        }
      }
      requiresCompaction = true;
    } else if (key.startsWith("MANGA_CATEGORIES|")) {
      // Handled in second pass below once unfavoritedMangaKeys is complete.
      continue;
    } else {
      requiresCompaction = true;
    }
  }

  // Handle removed MANGA_CATEGORIES keys: if manga is still favorited, emit empty category list;
  // if manga was unfavorited in the same cycle, the MANGA_FAVORITE(false) tombstone covers it.
  for (const key of removedKeys) {
    if (!key.startsWith("MANGA_CATEGORIES|")) continue;
    const rest = key.slice("MANGA_CATEGORIES|".length);
    if (unfavoritedMangaKeys.has(rest)) continue;
    const sep = rest.indexOf("|");
    if (sep > 0) {
      const source = Number(rest.slice(0, sep)) || 0;
      const url = rest.slice(sep + 1);
      if (url) {
        tombstoneOps.push({
          opId: nextOpId("mcats"),
          deviceId,
          seq: 0,
          timestamp: nowMs,
          type: "MANGA_CATEGORIES",
          manga: { source, url },
          categoryNames: [],
        });
        continue;
      }
    }
    requiresCompaction = true;
  }

  const deltaOps = [...changedOps, ...tombstoneOps];
  return {
    nextSigs,
    changedOps: deltaOps,
    removedCount: removedKeys.length,
    requiresCompaction,
  };
}

export function createSyncManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    renderHome,
    renderStatusFooter,
    mergeWorksIntoPrimary,
    upsertWorkWithCanonicalMatch,
  } = ctx;

  function getCurrentCleanUrl() {
    const u = new URL(window.location.href);
    u.search = "";
    u.hash = "";
    return u.toString();
  }

  function getGlcOAuthRedirectUri() {
    const u = new URL(window.location.href);
    u.search = "";
    u.hash = "";
    if (u.pathname.endsWith("/index.html")) {
      u.pathname = u.pathname.slice(0, -"index.html".length);
    }
    // Canonical GitHub Pages URL is /msync/ (root index.html forwards ?code=&state= to ./apps/web/).
    if (u.pathname.endsWith("/apps/web/")) {
      u.pathname = u.pathname.slice(0, -"apps/web/".length);
    }
    return u.toString();
  }

  function savePendingPkceSession(payload) {
    const encoded = JSON.stringify(payload);
    try {
      sessionStorage.setItem(GLC_PKCE_SESSION_KEY, encoded);
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(GLC_PKCE_SESSION_KEY, encoded);
    } catch {
      // ignore
    }
  }

  function consumePendingPkceSession() {
    let raw = null;
    try {
      raw = sessionStorage.getItem(GLC_PKCE_SESSION_KEY);
      sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
    } catch {
      // ignore
    }
    try {
      if (!raw) raw = localStorage.getItem(GLC_PKCE_SESSION_KEY);
      localStorage.removeItem(GLC_PKCE_SESSION_KEY);
    } catch {
      // ignore
    }
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function detectDriveDevicePlatform() {
    const ua = String(navigator.userAgent || "").toLowerCase();
    if (/iphone|ipad|ipod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
      return "ios";
    }
    if (/android/.test(ua)) return "android";
    if (/mac os x|macintosh/.test(ua)) return "macos";
    if (/windows/.test(ua)) return "windows";
    if (/linux/.test(ua)) return "linux";
    return "other";
  }

  const AUTO_PUSH_DEBOUNCE_MS = 15_000;
  const AUTO_PULL_RESUME_INTERVAL_MS = 120_000;
  const LIVE_SYNC_POLL_INTERVAL_MS = 300_000;
  const DELTA_COMPACTION_FILE_THRESHOLD = 25;
  const DELTA_COMPACTION_OPS_THRESHOLD = 200;
  let autoPushTimer = null;
  let livePollTimer = null;
  let pushInFlight = false;
  const pendingPushProfiles = new Set();
  // Kept in memory only, so it has to be typed again after the app restarts.
  const e2eSecretByProfile = new Map();
  const publishedInfoByProfile = new Map();
  let isApplyingRemoteSync = false;
  let lastPullAtMs = 0;
  const peerHeadsByProfile = new Map();
  const incompletePullByProfile = new Map();
  let autoSyncPhase = "idle"; // "idle" | "pending" | "syncing" | "synced" | "error"
  let lastAutoSyncError = "";

  function hasPendingPush() {
    return Boolean(autoPushTimer || pendingPushProfiles.has(getActiveProfile().profileId));
  }

  function getE2eSecret(profileId) {
    return e2eSecretByProfile.get(profileId) || "";
  }

  function rememberE2eSecret(secret) {
    e2eSecretByProfile.set(getActiveProfile().profileId, String(secret || ""));
  }

  function isActiveProfileId(profileId) {
    return getActiveProfile().profileId === profileId;
  }

  function getPersistedPeerHeads(profileId) {
    if (!peerHeadsByProfile.has(profileId)) {
      peerHeadsByProfile.set(profileId, loadProfilePeerHeads(profileId));
    }
    return peerHeadsByProfile.get(profileId) || {};
  }

  function updatePersistedPeerHeads(profileId, incoming) {
    const merged = {
      ...getPersistedPeerHeads(profileId),
      ...(incoming && typeof incoming === "object" ? incoming : {}),
    };
    peerHeadsByProfile.set(profileId, merged);
    saveProfilePeerHeads(profileId, merged);
    return merged;
  }

  const SYNC_WIFI_ONLY_KEY = "msync.v1.syncWifiOnly";

  function isSyncWifiOnlyEnabled() {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem(SYNC_WIFI_ONLY_KEY) === "true";
    } catch {
      return false;
    }
  }

  function setSyncWifiOnlyEnabled(enabled) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(SYNC_WIFI_ONLY_KEY, enabled ? "true" : "false");
      }
    } catch {
      // ignore storage restrictions
    }
    renderSyncWifiOnlyBadge();
    const active = getActiveProfile?.();
    if (active) {
      updateGlcOAuthStatusUi(loadProfileSyncConfig(active.profileId));
    }
  }

  function renderSyncWifiOnlyBadge() {
    const badge = $("account-sync-wifi-badge");
    if (badge) {
      badge.textContent = isSyncWifiOnlyEnabled() ? "On" : "Off";
    }
  }

  function isSaveDataEnabled() {
    try {
      return Boolean(navigator?.connection?.saveData);
    } catch {
      return false;
    }
  }

  function isAutoSyncBlockedOnCurrentNetwork() {
    return isAutoSyncBlockedByNetwork(
      typeof navigator !== "undefined" ? navigator.connection : null,
      isSyncWifiOnlyEnabled(),
    );
  }

  function renderHomeSyncStatusBanner(cfg) {
    const bannerEl = $("home-sync-status-banner");
    if (!bannerEl) return;
    const connected = Boolean(cfg?.baseUrl && (cfg?.password || cfg?.username));
    const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
    const banner = computeSyncStatusBannerState({
      connected,
      online,
      phase: autoSyncPhase,
      error: lastAutoSyncError,
      hasPendingPush: hasPendingPush(),
      wifiBlocked: isAutoSyncBlockedOnCurrentNetwork(),
    });
    if (!banner) {
      bannerEl.hidden = true;
      bannerEl.innerHTML = "";
      return;
    }
    bannerEl.hidden = false;
    bannerEl.innerHTML = `
      <div style="min-width:0; flex:1 1 180px;">
        <div style="font-weight:700; font-size:13px;">${escapeHtml(banner.title)}</div>
        <div class="muted" style="font-size:12px;">${escapeHtml(banner.subtitle)}</div>
      </div>
      <button class="btn btn-primary btn-sm" type="button" data-sync-banner-action="${escapeHtml(banner.kind)}">${escapeHtml(banner.actionLabel)}</button>
    `;
    bannerEl.querySelector("[data-sync-banner-action]")?.addEventListener("click", () => {
      triggerHaptic("light");
      if (banner.kind === "reauth") {
        void startGlcOAuthSignIn({ prompt: "login" });
      } else if (banner.kind === "wifi_paused" || banner.kind === "error") {
        void pullSyncPeers({ silent: false, incremental: true }).then(() => {
          if (hasPendingPush()) {
            return pushSyncSnapshot({ silent: false });
          }
        });
      } else {
        $("btn-topbar-account")?.click();
      }
    });
  }

  function renderConnectedPeersList(cfg) {
    const panel = $("sync-peers-panel");
    const listEl = $("sync-peers-list");
    const countEl = $("sync-peers-count");
    if (!panel || !listEl) return;
    const connected = Boolean(cfg?.baseUrl && (cfg?.password || cfg?.username));
    if (!connected) {
      panel.hidden = true;
      listEl.innerHTML = "";
      return;
    }
    const active = getActiveProfile?.();
    const peerHeads = active ? getPersistedPeerHeads(active.profileId) : {};
    const peers = summarizePeerDevices({
      peerHeads,
      localDeviceId: state.deviceId || "",
      localDeviceLabel: `This device (${detectDriveDevicePlatform()})`,
      localSyncedAtMs: Number(cfg?.lastSyncedAtMs || lastPullAtMs || 0),
      localHeadSeq: Number(cfg?.headSeq || 0),
    });
    panel.hidden = false;
    if (countEl) {
      countEl.textContent = `${peers.length} ${peers.length === 1 ? "device" : "devices"}`;
    }
    listEl.innerHTML = peers
      .map(
        (p) => `
          <div class="row-between" style="gap:8px; font-size:12.5px; padding:4px 0; border-bottom:1px solid var(--hairline);">
            <div style="min-width:0; flex:1;">
              <div style="font-weight:${p.isLocal ? "700" : "600"}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                ${escapeHtml(p.name)}${p.isLocal ? ' <span class="tag-badge accent" style="margin-left:4px;">Current</span>' : ""}
              </div>
              <div class="muted mono" style="font-size:11px;">seq #${p.headSeq} · ${escapeHtml(p.deviceId.slice(0, 12))}</div>
            </div>
            <span class="muted" style="font-size:11.5px; white-space:nowrap;">${escapeHtml(p.relativeTime)}</span>
          </div>
        `,
      )
      .join("");
  }

  function updateGlcOAuthStatusUi(cfg) {
    const isGlcConnected = Boolean(
      cfg?.backend === "glc" && cfg?.password && (cfg?.glcAccountEmail || cfg?.username),
    );
    const who = cfg?.glcAccountEmail || cfg?.username || "GLC Drive";
    if ($("sync-glc-connected-card")) $("sync-glc-connected-card").hidden = !isGlcConnected;
    if ($("sync-glc-signin-card")) $("sync-glc-signin-card").hidden = isGlcConnected;
    if ($("sync-glc-connected-email")) $("sync-glc-connected-email").textContent = who;
    if ($("btn-glc-oauth-signout")) $("btn-glc-oauth-signout").hidden = !isGlcConnected;
    if ($("glc-oauth-status")) {
      let suffix = "Auto-sync on";
      if (autoSyncPhase === "syncing") suffix = "Syncing…";
      else if (autoSyncPhase === "pending") suffix = "Saving changes…";
      else if (autoSyncPhase === "error") suffix = lastAutoSyncError ? `Sync error: ${lastAutoSyncError}` : "Sync paused";
      else if (cfg?.lastSyncedAtMs) suffix = "Auto-synced";
      $("glc-oauth-status").textContent = isGlcConnected
        ? `Connected to GLC Drive (${who}) · ${suffix}`
        : "";
    }
    // Keep technical URL/token fields collapsed whenever connected via GLC OIDC.
    const advDetails = $("sync-advanced-details");
    if (advDetails && isGlcConnected) {
      advDetails.open = false;
    }
    renderHomeSyncStatusBanner(cfg);
    renderConnectedPeersList(cfg);
    try {
      const bridge = window.__MSYNC_ANDROID_BRIDGE__;
      if (typeof bridge?.configureBackgroundSync === "function") {
        const enabled = Boolean(cfg?.baseUrl && (cfg?.password || cfg?.username) && (cfg?.backend === "glc" || cfg?.backend === "webdav"));
        const isDeviceToken = String(cfg?.password || "").startsWith("gld_");
        const canRefreshOAuth = Boolean(enabled && cfg?.backend === "glc" && !isDeviceToken && cfg?.glcRefreshToken);
        const fallbackBaseUrls = [];
        if (enabled && cfg?.backend === "glc" && /\/MihonSync\/?$/i.test(String(cfg.baseUrl || ""))) {
          fallbackBaseUrls.push(
            String(cfg.baseUrl).replace(/\/MihonSync\/?$/i, `/${DEFAULT_GLC_OAUTH_CONFIG.remotePrefix}`),
          );
        }
        bridge.configureBackgroundSync(
          JSON.stringify({
            enabled,
            baseUrl: enabled ? String(cfg.baseUrl || "") : "",
            authHeader: enabled ? buildWebdavAuthHeader(cfg) : "",
            devicesPrefix: state.session?.activeSyncDevicesPrefix || "devices",
            localDeviceId: state.deviceId || "",
            lastKnownSyncMs: Number(cfg?.lastSyncedAtMs || lastPullAtMs || 0),
            wifiOnly: isSyncWifiOnlyEnabled(),
            refreshToken: canRefreshOAuth ? String(cfg.glcRefreshToken || "") : "",
            tokenEndpoint: canRefreshOAuth ? DEFAULT_GLC_OAUTH_CONFIG.tokenEndpoint : "",
            clientId: canRefreshOAuth ? DEFAULT_GLC_OAUTH_CONFIG.clientId : "",
            fallbackBaseUrls,
          }),
        );
      }
    } catch {
      // ignore outside Android
    }
  }

  async function startGlcOAuthSignIn(opts = {}) {
    try {
      const profileId = getActiveProfile().profileId;
      const cfg = loadProfileSyncConfig(profileId);
      const explicitPrompt = opts && typeof opts === "object" && "prompt" in opts ? opts.prompt : null;
      const useActiveSession = Boolean(opts && typeof opts === "object" && opts.useActiveSession);
      // Always default to prompt=login across Android Custom Tabs, Desktop browser, and Web so
      // multi-session browsers never silently bind the wrong GLC ID account.
      const prompt =
        explicitPrompt || (useActiveSession && !cfg?.glcForceAccountChooser ? null : "login");
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const req = await oauth.createAuthorizationRequest({
        redirectUri: getGlcOAuthRedirectUri(),
        prompt,
      });
      savePendingPkceSession({
        profileId,
        state: req.state,
        codeVerifier: req.codeVerifier,
        redirectUri: req.redirectUri,
        createdAtMs: req.createdAtMs,
      });
      window.location.assign(req.authorizeUrl);
    } catch (err) {
      showToast(`GL ID sign-in error: ${err.message}`);
    }
  }

  async function handleGlcOAuthCallbackOnBoot() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const returnedState = params.get("state");
    const errParam = params.get("error");
    if (!code && !errParam) return;

    window.history.replaceState({}, document.title, getCurrentCleanUrl());

    const setSyncLoadingStage = (msg) => {
      state.syncLoadingMessage = msg || "";
      if (state.activeView === "home" && typeof renderHome === "function") {
        renderHome();
      }
    };

    if (errParam) {
      setSyncLoadingStage("");
      showToast(`GLC Drive sign-in declined: ${errParam}`);
      consumePendingPkceSession();
      return;
    }

    const pending = consumePendingPkceSession();
    if (!pending) {
      setSyncLoadingStage("");
      showToast("GL ID session expired — please sign in again.");
      return;
    }

    setSyncLoadingStage("Completing GL Account sign-in…");
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const tokens = await oauth.exchangeAuthorizationCode({
        code,
        returnedState,
        expectedState: pending.state,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        createdAtMs: pending.createdAtMs ?? 0,
      });

      setSyncLoadingStage("Connecting to GLC Drive…");
      const platform = detectDriveDevicePlatform();
      const deviceName = `Komikumo (${platform === "ios" ? "iPhone/iPad" : platform})`;
      let paired = await oauth.pairDriveDevice({
        accessToken: tokens.accessToken,
        name: deviceName,
        platform,
        clientVersion: "0.5.1",
      });
      if (paired.status === "select_mailbox" && paired.mailboxes.length > 0) {
        const list = paired.mailboxes.map((m, idx) => `${idx + 1}. ${m.address}`).join("\n");
        const choice = window.prompt(`Choose a GLC Drive mailbox:\n${list}`, "1");
        const idx = Math.max(0, Math.min(paired.mailboxes.length - 1, (Number(choice) || 1) - 1));
        paired = await oauth.pairDriveDevice({
          accessToken: tokens.accessToken,
          name: deviceName,
          platform,
          clientVersion: "0.5.1",
          mailbox: paired.mailboxes[idx].address,
        });
      }
      if (paired.status !== "connected") {
        throw new Error("Could not complete GLC Drive device pairing");
      }

      const targetProfileId = pending.profileId || getActiveProfile().profileId;
      const cfg = loadProfileSyncConfig(targetProfileId);
      delete cfg.linkedToMain;
      cfg.backend = "glc";
      cfg.baseUrl = paired.syncBaseUrl || DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
      cfg.glcAppApiUrl = paired.appApiUrl || DEFAULT_GLC_OAUTH_CONFIG.driveAppApiEndpoint;
      cfg.scopedPath = paired.scopedPath || null;
      cfg.username = paired.username;
      cfg.password = paired.token;
      cfg.glcAccountEmail = paired.email;
      cfg.glcOidcAccessToken = tokens.accessToken;
      cfg.glcRefreshToken = tokens.refreshToken;
      cfg.glcExpiresAtMs = tokens.expiresAtMs;
      delete cfg.glcForceAccountChooser;
      saveProfileSyncConfig(targetProfileId, cfg);
      saveOnboardingSeen(true);
      hydrateSyncForm();
      if (typeof renderStatusFooter === "function") renderStatusFooter();
      if (!isActiveProfileId(targetProfileId)) {
        // Leaving for the sign-in page auto-locks a PIN profile, so its library can't be downloaded yet.
        showToast(`Signed in as ${paired.email} · Open the profile you signed in from to sync it`);
        return true;
      }
      setSyncLoadingStage(`Signed in as ${paired.email} · Downloading your library…`);
      showToast(`Signed in as ${paired.email} · Syncing…`);
      // Pull remote library without popping open raw sync settings.
      const pulled = await pullSyncPeers({ silent: true });
      if (!pulled?.ok) {
        showToast(`Signed in as ${paired.email} · Could not reach GLC Drive yet (tap ↻ to retry)`);
      } else if (
        pulled.added === 0 &&
        pulled.progressMerged === 0 &&
        pulled.historyMerged === 0 &&
        pulled.reposAdded === 0
      ) {
        showToast(`Signed in as ${paired.email} · Up to date`);
      }
      return true;
    } catch (err) {
      showToast(`GL ID sign-in failed: ${err.message}`);
      return true;
    } finally {
      setSyncLoadingStage("");
    }
  }

  function adoptRotatedAndroidBackgroundTokens(profileId, cfg) {
    try {
      const bridge = window.__MSYNC_ANDROID_BRIDGE__;
      if (typeof bridge?.consumeRotatedBackgroundTokens !== "function") return cfg;
      const raw = bridge.consumeRotatedBackgroundTokens();
      if (!raw) return cfg;
      const rotated = JSON.parse(raw);
      if (!rotated?.accessToken) return cfg;
      const updated = {
        ...cfg,
        password: String(cfg.password || "").startsWith("gld_") ? cfg.password : rotated.accessToken,
        glcOidcAccessToken: rotated.accessToken,
        glcRefreshToken: rotated.refreshToken || cfg.glcRefreshToken,
        glcExpiresAtMs: Number(rotated.expiresAtMs) || cfg.glcExpiresAtMs,
      };
      saveProfileSyncConfig(profileId, updated);
      return updated;
    } catch {
      return cfg;
    }
  }

  async function ensureFreshGlcAccessToken(profileId, cfg) {
    const hydrated = adoptRotatedAndroidBackgroundTokens(profileId, cfg);
    // Paired GLC Drive device tokens (gld_...) are long-lived WebDAV credentials and don't expire hourly.
    if (hydrated.backend !== "glc" || !hydrated.glcRefreshToken || String(hydrated.password || "").startsWith("gld_")) {
      return hydrated;
    }
    const expiresAt = Number(hydrated.glcExpiresAtMs) || 0;
    if (expiresAt > Date.now() + 60_000 && hydrated.password) {
      return hydrated;
    }
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    const rotated = await oauth.refreshTokens({ refreshToken: hydrated.glcRefreshToken });
    const updated = {
      ...hydrated,
      password: rotated.accessToken,
      glcOidcAccessToken: rotated.accessToken,
      glcRefreshToken: rotated.refreshToken,
      glcExpiresAtMs: rotated.expiresAtMs,
    };
    saveProfileSyncConfig(profileId, updated);
    updateGlcOAuthStatusUi(updated);
    return updated;
  }

  async function signOutAndRevokeGlcOAuth() {
    if (autoPushTimer) {
      clearTimeout(autoPushTimer);
      autoPushTimer = null;
    }
    autoSyncPhase = "idle";
    lastAutoSyncError = "";
    const profileId = getActiveProfile().profileId;
    pendingPushProfiles.delete(profileId);
    const cfg = loadProfileSyncConfig(profileId);
    if (cfg.linkedToMain) {
      unlinkFromMain(profileId, cfg);
      return;
    }
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      if (cfg.password && String(cfg.password).startsWith("gld_")) {
        await oauth.revokeDriveDevice({ deviceToken: cfg.password }).catch(() => {});
      }
      if (cfg.glcRefreshToken) {
        await oauth.revokeToken({ token: cfg.glcRefreshToken, tokenTypeHint: "refresh_token" }).catch(() => {});
      }
      if (cfg.glcOidcAccessToken) {
        await oauth.revokeToken({ token: cfg.glcOidcAccessToken, tokenTypeHint: "access_token" }).catch(() => {});
      }
    } finally {
      cfg.username = "";
      cfg.password = "";
      delete cfg.glcAccountEmail;
      delete cfg.glcOidcAccessToken;
      delete cfg.glcRefreshToken;
      delete cfg.glcExpiresAtMs;
      delete cfg.snapshotFile;
      delete cfg.snapshotSeq;
      delete cfg.opFiles;
      // Ensure the next Sign In prompts account.glcode.id so the user can choose a different account.
      cfg.glcForceAccountChooser = true;
      saveProfileSyncConfig(profileId, cfg);
      clearSyncedFileState(profileId);
      hydrateSyncForm();
      if (typeof renderStatusFooter === "function") renderStatusFooter();
      showToast("Signed out of GLC Drive");
    }
  }

  function clearSyncedFileState(profileId) {
    peerHeadsByProfile.delete(profileId);
    incompletePullByProfile.delete(profileId);
    saveProfilePeerHeads(profileId, {});
    saveProfileSyncOpSignatures(profileId, {});
  }

  function canLinkToMain(profileId) {
    return profileId !== "default" && !loadProfileSyncConfig(profileId).baseUrl && canShareMainAccount();
  }

  function canShareMainAccount() {
    const main = loadProfileSyncConfig("default");
    if (!main.baseUrl || !(main.password || main.username)) return false;
    // Short-lived GL ID tokens are rotated by the profile that owns them, so only a device token can be shared.
    return main.backend !== "glc" || String(main.password || "").startsWith("gld_");
  }

  async function linkActiveProfileToMain() {
    const active = getActiveProfile();
    if (!canLinkToMain(active.profileId)) return { ok: false, skipped: true };
    saveProfileSyncConfig(active.profileId, { ...loadProfileSyncConfig(active.profileId), linkedToMain: true });
    saveProfileSyncConfig(active.profileId, loadProfileSyncConfig(active.profileId));
    clearSyncedFileState(active.profileId);
    hydrateSyncForm();
    if (typeof renderStatusFooter === "function") renderStatusFooter();
    if (active.e2eEncryptedSync && !getE2eSecret(active.profileId)) {
      showToast("Connected. Enter this profile's E2E passphrase, then tap Sync Now.");
      $("sync-e2e-secret")?.focus?.();
      return { ok: true, needsPassphrase: true };
    }
    const pulled = await pullSyncPeers();
    if (pulled?.ok) await pushSyncSnapshot({ silent: true });
    return pulled;
  }

  function buildConnection(cfg) {
    return cfg.backend === "s3"
      ? { baseUrl: cfg.baseUrl, region: cfg.s3Region || "auto", accessKey: cfg.username, secretKey: cfg.password }
      : { baseUrl: cfg.baseUrl, authHeader: buildWebdavAuthHeader(cfg), ...buildGlDriveApiOptions(cfg) };
  }

  /** Lets the user's other devices find this profile. Sent once per session, so a lost file comes back. */
  async function publishProfileInfo(client, profile, cfg, secret) {
    if (profile.profileId === "default" || !secret) return;
    const info = {
      profileId: profile.profileId,
      displayName: profile.displayName,
      isNsfwVault: profile.nsfwPolicy === "ALLOW",
      isHidden: Boolean(profile.isHidden),
    };
    const key = JSON.stringify([cfg.baseUrl, cfg.username, secret, info]);
    if (publishedInfoByProfile.get(profile.profileId) === key) return;
    try {
      await client.publishProfileInfo(buildConnection(cfg), secret, info);
      publishedInfoByProfile.set(profile.profileId, key);
    } catch (err) {
      // The library itself did sync. The next upload tries this again.
      console.warn("Profile info upload failed", err);
    }
  }

  /** Private profiles in Main's account that `passphrase` opens and this device doesn't have yet. */
  async function findPrivateProfiles(passphrase) {
    if (!canShareMainAccount()) throw new Error("Connect Main to cloud sync first.");
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const found = await client.findProfiles(buildConnection(loadProfileSyncConfig("default")), passphrase);
    return found.filter((info) => !state.session.registry.profiles.some((p) => p.profileId === info.profileId));
  }

  /** Adds a profile returned by `findPrivateProfiles`. It downloads once it is opened. */
  function addFoundProfile({ profileId, displayName, isNsfwVault, isHidden }, { pin, passphrase }) {
    // Two profiles with one PIN would leave the second impossible to open.
    if (unwrapEnvelope(state.bridge.unlockProfileByPin(JSON.stringify({ registry: state.session.registry, pin }))).unlocked) {
      throw new Error("Choose a different PIN.");
    }
    state.session.addProfile({
      displayName,
      profileId,
      pin,
      allowNsfw: isNsfwVault,
      isHidden,
      flagSecure: true,
      autoLockSeconds: 60,
      e2eEncryptedSync: true,
    });
    clearSyncedFileState(profileId);
    e2eSecretByProfile.set(profileId, passphrase);
    saveProfileSyncConfig(profileId, { ...loadProfileSyncConfig(profileId), linkedToMain: true });
    saveProfileSyncConfig(profileId, loadProfileSyncConfig(profileId));
  }

  /** Main still uses the shared device token, so this only disconnects the profile and revokes nothing. */
  function unlinkFromMain(profileId, cfg) {
    const next = { e2eSaltHex: cfg.e2eSaltHex, headSeq: cfg.headSeq, backend: cfg.backend, baseUrl: "" };
    saveProfileSyncConfig(profileId, { ...next, username: "", password: "", s3Region: "auto", s3Bucket: "" });
    clearSyncedFileState(profileId);
    hydrateSyncForm();
    if (typeof renderStatusFooter === "function") renderStatusFooter();
    showToast("This profile no longer syncs. Main stays connected.");
  }

  function updateSyncBackendFields() {
    const backend = $("sync-backend").value;
    $("sync-s3-region-wrap").hidden = backend !== "s3";
    if ($("sync-glc-oauth-wrap")) $("sync-glc-oauth-wrap").hidden = true;
    if (backend === "s3") {
      $("sync-user-label").textContent = "Access Key ID";
      $("sync-pass-label").textContent = "Secret Access Key";
      $("sync-url").placeholder = "https://<account>.r2.cloudflarestorage.com/<bucket>/msync";
    } else if (backend === "glc") {
      $("sync-user-label").textContent = "GLC Drive Username (auto-filled by OIDC)";
      $("sync-pass-label").textContent = "GLC Drive Device Token (gld_… auto-filled by OIDC)";
      $("sync-url").placeholder = DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
    } else {
      $("sync-user-label").textContent = "Username";
      $("sync-pass-label").textContent = "Password";
      $("sync-url").placeholder = "https://dav.example.com/remote.php/dav/files/user/msync";
    }
    updateGlcOAuthStatusUi(loadProfileSyncConfig(getActiveProfile().profileId));
  }

  function hydrateSyncForm() {
    const cfg = loadProfileSyncConfig(getActiveProfile().profileId);
    $("sync-backend").value = cfg.backend || "glc";
    $("sync-url").value = cfg.baseUrl || "";
    $("sync-s3-region").value = cfg.s3Region || "auto";
    $("sync-user").value = cfg.username || "";
    $("sync-pass").value = cfg.password || "";
    $("sync-e2e-secret").value = getE2eSecret(getActiveProfile().profileId);
    $("sync-link-main-wrap").hidden = !canLinkToMain(getActiveProfile().profileId);
    $("sync-output").hidden = true;
    updateSyncBackendFields();
  }

  function readSyncForm() {
    const prev = loadProfileSyncConfig(getActiveProfile().profileId);
    const form = {
      backend: $("sync-backend").value,
      baseUrl: $("sync-url").value.trim(),
      s3Region: $("sync-s3-region").value.trim() || "auto",
      username: $("sync-user").value.trim(),
      password: $("sync-pass").value,
    };
    const next = { ...prev, ...form };
    if (Object.keys(form).some((k) => form[k] !== (prev[k] ?? ""))) delete next.linkedToMain;
    return next;
  }

  function buildWebdavAuthHeader(cfg) {
    if (cfg.username) {
      return `Basic ${btoa(`${cfg.username}:${cfg.password}`)}`;
    }
    if (cfg.backend === "glc") {
      const token = (cfg.password || "").trim();
      return token ? `Bearer ${token}` : "";
    }
    return "";
  }

  function buildGlDriveApiOptions(cfg) {
    if (!cfg || (cfg.backend !== "glc" && cfg.backend !== "glc_drive")) {
      return {};
    }
    const token = String(cfg.password || "").trim();
    if (!token) return {};
    const apiUrl = String(cfg.glcAppApiUrl || DEFAULT_GLC_OAUTH_CONFIG.driveAppApiEndpoint || "").trim();
    if (!apiUrl) return {};
    return {
      glDriveApiUrl: apiUrl,
      glDriveBearerToken: token,
    };
  }

  function buildSnapshotOpsFromLibrary() {
    const profileId = getActiveProfile().profileId;
    const works = getLibrary();
    const progressMap = loadProfileProgress(profileId);
    const categories = loadProfileCategories(profileId);
    const pluginRepos = loadProfilePluginRepos(profileId);
    const repoTombstones = loadProfilePluginRepoTombstones(profileId);
    const now = Date.now();
    const ops = [];
    let seq = 0;

    for (const cat of categories) {
      const catName = String(cat?.name || "").trim();
      if (!catName) continue;
      const ts = Number(cat.updatedTs) || now;
      seq += 1;
      ops.push({
        opId: `op_cat_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: "CATEGORY_UPSERT",
        categoryName: catName,
        categoryOrder: Number(cat.order) || 0,
        categoryFlags: Number(cat.flags) || 0,
      });
    }

    for (const w of works) {
      const primary = (w.sourceBindings || [])[0] || {};
      const mangaRef = {
        source: Number(primary.sourceId) || 0,
        url: String(primary.url || `/work/${w.workId}`),
      };
      const mangaMeta = {
        title: w.canonicalTitle,
        thumbnailUrl: w.coverUrl || undefined,
        author: w.author || undefined,
        status: 0,
        workId: w.workId,
        externalIds: w.externalIds || undefined,
        canonicalTags: w.canonicalTags || [],
      };
      seq += 1;
      ops.push({
        opId: `op_${now}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: now,
        type: "MANGA_FAVORITE",
        manga: mangaRef,
        mangaMeta,
        favorite: true,
        favoriteAtMs: now,
      });

      if (Array.isArray(w.categories) && w.categories.length > 0) {
        seq += 1;
        ops.push({
          opId: `op_mcat_${now}_${seq}`,
          deviceId: state.deviceId,
          seq,
          timestamp: Number(w.categoriesUpdatedTs) || now,
          type: "MANGA_CATEGORIES",
          manga: mangaRef,
          mangaMeta,
          categoryNames: w.categories.map((c) => String(c)).filter(Boolean),
        });
      }
    }

    for (const [chapterKey, entry] of Object.entries(progressMap)) {
      if (!entry || typeof entry !== "object") continue;
      const hasPage = typeof entry.page === "number";
      const hasHistory = Number(entry.readAtMs) > 0;
      if (!hasPage && !hasHistory) continue;
      const totalPages = Number(entry.total) || 0;
      const pageNum = hasPage ? entry.page : 0;
      const isFinished = Boolean(entry.read) || (totalPages > 0 && pageNum + 1 >= totalPages);
      const ts = Number(entry.updatedAt) || Number(entry.readAtMs) || now;
      const mangaRef =
        entry.manga && typeof entry.manga.url === "string"
          ? { source: Number(entry.manga.source) || 0, url: entry.manga.url }
          : entry.mangaUrl
            ? { source: Number(entry.mangaSource) || 0, url: String(entry.mangaUrl) }
            : { source: 0, url: `/local/${chapterKey}` };
      const mangaMeta = {
        title: entry.mangaTitle || chapterKey.replace(/\.(cbz|zip)$/i, ""),
        status: 0,
      };
      const chapterMeta = {
        url: entry.chapterUrl || `/local/${chapterKey}`,
        name: entry.chapterName || chapterKey,
        chapterNumber: typeof entry.chapterNumber === "number" ? entry.chapterNumber : 1,
      };

      if (hasPage) {
        seq += 1;
        ops.push({
          opId: `op_ch_${ts}_${seq}`,
          deviceId: state.deviceId,
          seq,
          timestamp: ts,
          type: "CHAPTER_PROGRESS",
          manga: mangaRef,
          mangaMeta,
          chapter: chapterMeta,
          read: isFinished,
          bookmark: Boolean(entry.bookmark),
          lastPageRead: pageNum,
        });
      }

      const readAtMs = Number(entry.readAtMs) || ts;
      seq += 1;
      ops.push({
        opId: `op_hist_${readAtMs}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: readAtMs,
        type: "HISTORY_UPSERT",
        manga: mangaRef,
        mangaMeta,
        chapter: chapterMeta,
        readAtMs,
        readDurationMs: Number(entry.readDurationMs) || 0,
      });
    }

    for (const ev of loadProfileWorkEvents(profileId)) {
      const ts = Number(ev.timestamp) || now;
      seq += 1;
      ops.push({
        opId: `op_work_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: ev.type,
        ...(ev.primaryWorkId ? { primaryWorkId: ev.primaryWorkId } : {}),
        ...(ev.absorbedWorkId ? { absorbedWorkId: ev.absorbedWorkId } : {}),
        ...(ev.splitWorkId ? { splitWorkId: ev.splitWorkId } : {}),
        ...(ev.splitTitle ? { splitTitle: ev.splitTitle } : {}),
        ...(ev.manga ? { manga: ev.manga } : {}),
      });
    }

    const installedPlugins = loadProfileInstalledPlugins(profileId);
    const pluginTombstones = loadProfileInstalledPluginTombstones(profileId);
    const emittedTombstones = new Set();

    for (let rIdx = 0; rIdx < pluginRepos.length; rIdx += 1) {
      const repo = pluginRepos[rIdx];
      const url = String(repo?.indexUrl || "").trim();
      if (!url) continue;
      const ts = Number(repo.updatedAtMs) || now;
      const repoPluginIds = new Set(
        (repo.plugins || []).map((e) => e?.manifest?.pluginId).filter(Boolean),
      );
      const repoEntryById = new Map(
        (repo.plugins || [])
          .filter((e) => e?.manifest?.pluginId)
          .map((e) => [e.manifest.pluginId, e]),
      );

      const portableInstalledPlugins = [];
      for (const rec of installedPlugins) {
        const pid = rec?.manifest?.pluginId;
        if (!pid) continue;
        const belongsHere = rec.repoIndexUrl === url || (!rec.repoIndexUrl && repoPluginIds.has(pid));
        if (!belongsHere) continue;
        const matchedEntry = repoEntryById.get(pid);
        portableInstalledPlugins.push({
          pluginId: pid,
          name: String(rec.manifest.name || pid),
          repoIndexUrl: url,
          pluginUrl: rec.pluginUrl || matchedEntry?.pluginUrl || null,
          sha256Hex: String(rec.sha256Hex || matchedEntry?.sha256Hex || "").toLowerCase() || null,
          isNsfw: Boolean(rec.manifest.isNsfw),
          installedAtMs: Number(rec.installedAtMs) || now,
          updatedAtMs: Number(rec.installedAtMs) || now,
          deleted: false,
        });
      }

      for (const [pid, deletedAt] of Object.entries(pluginTombstones)) {
        if (emittedTombstones.has(pid)) continue;
        if (repoPluginIds.has(pid) || rIdx === pluginRepos.length - 1) {
          emittedTombstones.add(pid);
          portableInstalledPlugins.push({
            pluginId: pid,
            deleted: true,
            updatedAtMs: Number(deletedAt) || now,
          });
        }
      }

      seq += 1;
      ops.push({
        opId: `op_prepo_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: "PORTABLE_REPO_UPSERT",
        portableRepoUrl: url,
        portableRepoName: String(repo.name || repo.repoId || "").trim(),
        ...(repo.signingKeyHex ? { portableRepoSigningKey: String(repo.signingKeyHex).trim() } : {}),
        ...(portableInstalledPlugins.length > 0 ? { portableInstalledPlugins } : {}),
      });
    }

    for (const [url, deletedAt] of Object.entries(repoTombstones)) {
      const cleanUrl = String(url || "").trim();
      if (!cleanUrl) continue;
      const ts = Number(deletedAt) || now;
      seq += 1;
      ops.push({
        opId: `op_prepo_del_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: "PORTABLE_REPO_DELETE",
        portableRepoUrl: cleanUrl,
      });
    }

    const localTracks = loadProfileTracks(profileId);
    for (const tr of Object.values(localTracks || {})) {
      if (!tr || !tr.trackerId || !tr.manga?.url) continue;
      const ts = Number(tr.updatedAtMs) || now;
      seq += 1;
      if (tr.deleted) {
        ops.push({
          opId: `op_track_del_${ts}_${seq}`,
          deviceId: state.deviceId,
          seq,
          timestamp: ts,
          type: "TRACK_DELETE",
          manga: { source: Number(tr.manga.source) || 0, url: String(tr.manga.url) },
          trackerId: Number(tr.trackerId),
          remoteId: Number(tr.remoteId) || 0,
        });
      } else {
        ops.push({
          opId: `op_track_${ts}_${seq}`,
          deviceId: state.deviceId,
          seq,
          timestamp: ts,
          type: "TRACK_UPSERT",
          manga: { source: Number(tr.manga.source) || 0, url: String(tr.manga.url) },
          trackerId: Number(tr.trackerId),
          remoteId: Number(tr.remoteId) || 0,
          trackTitle: String(tr.title || ""),
          lastChapterRead: Number(tr.lastChapterRead) || 0,
          totalChapters: Number(tr.totalChapters) || 0,
          trackStatus: Number(tr.status) || 1,
          score: Number(tr.score) || 0,
          remoteUrl: String(tr.remoteUrl || ""),
        });
      }
    }

    return ops;
  }

  function runSyncDryRun() {
    if (!state.bridge) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    const ops = buildSnapshotOpsFromLibrary();
    const encoded = unwrapEnvelope(state.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
    const out = {
      profile: active.profileId,
      backend: cfg.backend,
      devicesPrefix: state.session.activeSyncDevicesPrefix,
      opsCount: ops.length,
      gzipBase64Bytes: encoded.length,
    };

    if (active.e2eEncryptedSync || getE2eSecret(active.profileId)) {
      const secret = getE2eSecret(active.profileId) || "demo-passphrase";
      const encrypted = unwrapEnvelope(state.bridge.encryptE2eMse2Base64(secret, encoded));
      const decrypted = unwrapEnvelope(state.bridge.decryptE2ePayloadBase64(secret, "", encrypted));
      out.e2eEnvelope = "MSE2 (PBKDF2-SHA256 120k + AES-256-GCM, Android mihon-sync compatible)";
      out.e2eCiphertextBase64Bytes = encrypted.length;
      out.roundTripVerified = decrypted === encoded;
    }

    if (cfg.backend === "s3" && cfg.baseUrl) {
      try {
        const parsed = new URL(cfg.baseUrl);
        const signed = unwrapEnvelope(
          state.bridge.signS3Request(
            JSON.stringify({
              method: "PUT",
              host: parsed.host,
              canonicalUri: `${parsed.pathname.replace(/\/+$/, "")}/${state.session.activeSyncDevicesPrefix}/${state.deviceId}/head.json`,
              canonicalQuery: "",
              region: cfg.s3Region || "auto",
              accessKey: cfg.username || "ACCESS",
              secretKey: cfg.password || "SECRET",
              amzDate: new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z",
              payloadBase64: "",
            }),
          ),
        );
        out.s3SigV4Preview = {
          authorizationPrefix: String(signed.Authorization || "").slice(0, 64) + "…",
          amzDate: signed["x-amz-date"],
        };
      } catch (err) {
        out.s3SignError = err.message;
      }
    }

    $("sync-output").textContent = JSON.stringify(out, null, 2);
    $("sync-output").hidden = false;
    showToast("Dry-run verified in Rust WASM");
  }

  function getEffectiveSyncConfig(profileId, { silent = false } = {}) {
    if (silent) {
      const stored = loadProfileSyncConfig(profileId);
      if (stored?.baseUrl) return stored;
    }
    return readSyncForm();
  }

  function canAutoSync(active, cfg) {
    if (!state.bridge || !state.session || !cfg?.baseUrl) return false;
    if (cfg.backend === "glc" && !cfg.password) return false;
    const e2eSecret = getE2eSecret(active?.profileId);
    if (active?.e2eEncryptedSync && !e2eSecret) return false;
    return true;
  }

  function setAutoSyncPhase(phase, cfg = null, errMsg = "") {
    autoSyncPhase = phase;
    lastAutoSyncError = errMsg;
    const activeCfg = cfg || loadProfileSyncConfig(getActiveProfile().profileId);
    updateGlcOAuthStatusUi(activeCfg);
    if (typeof renderStatusFooter === "function") renderStatusFooter();
  }

  function setSyncFinishedPhase(profileId, cfg) {
    if (!isActiveProfileId(profileId)) {
      setAutoSyncPhase("idle");
      return;
    }
    const incomplete = incompletePullByProfile.get(profileId) || "";
    setAutoSyncPhase(incomplete ? "error" : "synced", cfg, incomplete);
  }

  function compactOpSignatureHash(serialized) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < serialized.length; i += 1) {
      const ch = serialized.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= ch + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `v2:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${serialized.length}`;
  }

  function buildCanonicalOpKeyAndSig(op) {
    const type = String(op?.type || "");
    const mKey = op?.manga ? `${Number(op.manga.source) || 0}|${String(op.manga.url || "")}` : "";
    const cUrl = op?.chapter?.url ? String(op.chapter.url) : "";
    let key = type;
    if (type === "CATEGORY_UPSERT" || type === "CATEGORY_DELETE") {
      key = `${type}|${String(op.categoryName || "")}`;
    } else if (type === "MANGA_FAVORITE" || type === "MANGA_CATEGORIES") {
      key = `${type}|${mKey}`;
    } else if (type === "CHAPTER_PROGRESS" || type === "HISTORY_UPSERT" || type === "HISTORY_DELETE") {
      key = `${type}|${mKey}|${cUrl}`;
    } else if (type === "PORTABLE_REPO_UPSERT" || type === "PORTABLE_REPO_DELETE") {
      key = `${type}|${String(op.portableRepoUrl || "")}`;
    } else if (type === "TRACK_UPSERT" || type === "TRACK_DELETE") {
      key = `${type}|${mKey}|${Number(op.trackerId ?? op.track?.trackerId) || 0}`;
    } else if (type === "WORK_MERGE" || type === "WORK_SPLIT") {
      key = `${type}|${op.primaryWorkId || op.splitWorkId || mKey}|${op.absorbedWorkId || op.timestamp || 0}`;
    } else {
      key = `${type}|${mKey}|${cUrl}|${op?.seq || 0}`;
    }

    // Strip ephemeral envelope fields so identical state hashes identically across sync cycles.
    const normalized = { ...op };
    delete normalized.opId;
    delete normalized.seq;
    if (type === "MANGA_FAVORITE" || type === "CATEGORY_UPSERT" || type === "MANGA_CATEGORIES") {
      delete normalized.timestamp;
      delete normalized.favoriteAtMs;
    }
    return { key, sig: compactOpSignatureHash(JSON.stringify(normalized)) };
  }

  async function pushSyncSnapshot({ silent = false, forceSnapshot = false } = {}) {
    if (!state.bridge || !state.session) return { ok: false, skipped: true };
    const active = getActiveProfile();
    const cfg = getEffectiveSyncConfig(active.profileId, { silent });
    if (!cfg.baseUrl) {
      if (!silent) showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return { ok: false, skipped: true };
    }
    const e2eSecret = getE2eSecret(active.profileId);
    if (active.e2eEncryptedSync && !e2eSecret) {
      if (!silent) showToast("This private profile requires an E2E passphrase before syncing.");
      return { ok: false, skipped: true };
    }
    if (pushInFlight) {
      pendingPushProfiles.add(active.profileId);
      return { ok: true, queued: true };
    }
    if (autoPushTimer) {
      clearTimeout(autoPushTimer);
      autoPushTimer = null;
    }

    pushInFlight = true;
    setAutoSyncPhase("syncing", cfg);
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions =
      active.e2eEncryptedSync || e2eSecret
        ? { secret: e2eSecret, format: "mse2", saltHex: cfg.e2eSaltHex }
        : null;
    try {
      // Read before the first await: the vault can lock mid-push, and these follow the active profile.
      const devicesPrefix = state.session.activeSyncDevicesPrefix;
      const ops = buildSnapshotOpsFromLibrary();
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      const prevSigs = loadProfileSyncOpSignatures(active.profileId);
      const { nextSigs, changedOps, removedCount, requiresCompaction } = computeDeltaOpsWithTombstones({
        ops,
        prevSigs,
        buildOpKeyAndSig: buildCanonicalOpKeyAndSig,
        deviceId: state.deviceId,
        nowMs: Date.now(),
      });
      const hasExistingSnapshot = Boolean(activeCfg.snapshotFile && Number(activeCfg.snapshotSeq) > 0);
      const existingOpFiles = Array.isArray(activeCfg.opFiles) ? activeCfg.opFiles : [];

      if (!forceSnapshot && hasExistingSnapshot && changedOps.length === 0 && removedCount === 0) {
        await publishProfileInfo(client, active, activeCfg, e2eSecret);
        setSyncFinishedPhase(active.profileId, activeCfg);
        if (!silent) showToast("Already up to date (0 changes to upload)");
        return { ok: true, unchanged: true };
      }

      const webProviderConfig = buildSyncedWebProviderConfig();
      const canUseDelta =
        !forceSnapshot &&
        hasExistingSnapshot &&
        !requiresCompaction &&
        changedOps.length > 0 &&
        changedOps.length < DELTA_COMPACTION_OPS_THRESHOLD &&
        existingOpFiles.length < DELTA_COMPACTION_FILE_THRESHOLD;

      let head;
      if (canUseDelta) {
        const baseSeq = Number(activeCfg.headSeq) || Number(activeCfg.snapshotSeq) || 0;
        const startSeq = baseSeq + 1;
        const deltaOps = changedOps.map((op, idx) => ({ ...op, seq: startSeq + idx }));
        const endSeq = startSeq + deltaOps.length - 1;
        head =
          activeCfg.backend === "s3"
            ? await client.pushDeltaOpsS3({
                baseUrl: activeCfg.baseUrl,
                region: activeCfg.s3Region || "auto",
                accessKey: activeCfg.username,
                secretKey: activeCfg.password,
                devicesPrefix,
                deviceId: state.deviceId,
                deviceName: "Komikumo Web PWA",
                ops: deltaOps,
                startSeq,
                endSeq,
                snapshotSeq: Number(activeCfg.snapshotSeq) || baseSeq,
                snapshotFile: activeCfg.snapshotFile,
                existingOpFiles,
                e2eOptions,
                webProviderConfig,
              })
            : await client.pushDeltaOps({
                baseUrl: activeCfg.baseUrl,
                authHeader: buildWebdavAuthHeader(activeCfg),
                ...buildGlDriveApiOptions(activeCfg),
                devicesPrefix,
                deviceId: state.deviceId,
                deviceName: "Komikumo Web PWA",
                ops: deltaOps,
                startSeq,
                endSeq,
                snapshotSeq: Number(activeCfg.snapshotSeq) || baseSeq,
                snapshotFile: activeCfg.snapshotFile,
                existingOpFiles,
                e2eOptions,
                webProviderConfig,
              });
        activeCfg.headSeq = endSeq;
        activeCfg.opFiles = head.opFiles || [];
      } else {
        const nextSeq = Math.max(Number(activeCfg.headSeq) || 0, ops.length) + 1;
        head =
          activeCfg.backend === "s3"
            ? await client.pushSingleSnapshotS3({
                baseUrl: activeCfg.baseUrl,
                region: activeCfg.s3Region || "auto",
                accessKey: activeCfg.username,
                secretKey: activeCfg.password,
                devicesPrefix,
                deviceId: state.deviceId,
                deviceName: "Komikumo Web PWA",
                ops,
                headSeq: nextSeq,
                e2eOptions,
                webProviderConfig,
                previousSnapshotFile: activeCfg.snapshotFile || null,
                obsoleteOpFiles: existingOpFiles,
              })
            : await client.pushSingleSnapshot({
                baseUrl: activeCfg.baseUrl,
                authHeader: buildWebdavAuthHeader(activeCfg),
                ...buildGlDriveApiOptions(activeCfg),
                devicesPrefix,
                deviceId: state.deviceId,
                deviceName: "Komikumo Web PWA",
                ops,
                headSeq: nextSeq,
                e2eOptions,
                webProviderConfig,
                previousSnapshotFile: activeCfg.snapshotFile || null,
                obsoleteOpFiles: existingOpFiles,
              });
        activeCfg.headSeq = nextSeq;
        activeCfg.snapshotSeq = nextSeq;
        activeCfg.snapshotFile = head.snapshotFile;
        activeCfg.opFiles = [];
      }

      activeCfg.lastSyncedAtMs = Date.now();
      saveProfileSyncConfig(active.profileId, activeCfg);
      saveProfileSyncOpSignatures(active.profileId, nextSigs);
      await publishProfileInfo(client, active, activeCfg, e2eSecret);
      setSyncFinishedPhase(active.profileId, activeCfg);
      ctx.social?.scheduleLibraryCatalogContribution?.(2500);
      if (!silent) {
        if ($("sync-output")) {
          $("sync-output").textContent = JSON.stringify(head, null, 2);
          $("sync-output").hidden = false;
        }
        showToast(
          canUseDelta
            ? `Synced ${changedOps.length} delta change(s) (#${head.headSeq})`
            : `Pushed snapshot #${head.headSeq} (${head.snapshotFile})`,
        );
      }
      return { ok: true, head, delta: canUseDelta };
    } catch (err) {
      if (!isActiveProfileId(active.profileId)) {
        setAutoSyncPhase("idle");
        return { ok: false, error: err.message };
      }
      setAutoSyncPhase("error", cfg, err.message);
      if (!silent) {
        if ($("sync-output")) {
          $("sync-output").textContent = `Push failed: ${err.message}`;
          $("sync-output").hidden = false;
        }
        showToast(`Sync failed: ${err.message}`);
      }
      return { ok: false, error: err.message };
    } finally {
      pushInFlight = false;
      schedulePendingPush();
    }
  }

  function buildSyncedWebProviderConfig() {
    const prov = loadProviderConfig();
    const relay = loadCorsRelayConfig();
    const provUrl = String(prov?.baseUrl || "").trim();
    const isDefaultLocal = provUrl === "http://127.0.0.1:4567" || !provUrl;
    const hasRelay = Boolean(relay?.url);
    if (isDefaultLocal && !hasRelay) return null;
    // Never include authHeader or relay token secrets in DeviceHead
    return {
      type: prov?.type || "suwayomi",
      baseUrl: isDefaultLocal ? "" : provUrl,
      sourceId: String(prov?.sourceId || "0"),
      corsRelayUrl: relay?.url || "",
      corsRelayEnabled: Boolean(relay?.enabled && relay?.url),
      updatedAtMs: Math.max(Number(prov?.updatedAtMs) || 0, Number(relay?.updatedAtMs) || 0, Date.now()),
    };
  }

  function scheduleAutoPush(_reason = "change", { immediate = false, delayMs = AUTO_PUSH_DEBOUNCE_MS } = {}) {
    if (isApplyingRemoteSync || state.incognitoMode) return false;
    if (!immediate && isAutoSyncBlockedOnCurrentNetwork()) return false;
    const active = getActiveProfile();
    const cfg = loadProfileSyncConfig(active.profileId);
    if (!canAutoSync(active, cfg)) return false;

    if (autoPushTimer) {
      clearTimeout(autoPushTimer);
      autoPushTimer = null;
    }
    if (immediate) {
      pushSyncSnapshot({ silent: true }).catch(() => {});
      return true;
    }
    setAutoSyncPhase("pending", cfg);
    autoPushTimer = setTimeout(() => {
      autoPushTimer = null;
      pushSyncSnapshot({ silent: true }).catch(() => {});
    }, delayMs);
    return true;
  }

  /** A push queued for a profile that has since locked stays queued until that profile is open again. */
  function schedulePendingPush() {
    if (pushInFlight || !pendingPushProfiles.delete(getActiveProfile().profileId)) return;
    scheduleAutoPush("trailing", { delayMs: 2500 });
  }

  /** Call once the newly opened profile's library is loaded. */
  function syncOpenedProfile() {
    const active = getActiveProfile();
    if (active.e2eEncryptedSync && loadProfileSyncConfig(active.profileId).baseUrl && !getE2eSecret(active.profileId)) {
      showToast("Sync is paused for this profile. Enter its E2E passphrase in Sync settings.");
      return;
    }
    if (!isActiveProfileId("default")) maybeAutoPullOnResume({ force: true });
    schedulePendingPush();
  }

  function flushPendingAutoPush() {
    if (!autoPushTimer) return false;
    clearTimeout(autoPushTimer);
    autoPushTimer = null;
    pushSyncSnapshot({ silent: true }).catch(() => {});
    return true;
  }

  function maybeAutoPullOnResume({ force = false } = {}) {
    if (!force && Date.now() - lastPullAtMs < AUTO_PULL_RESUME_INTERVAL_MS) return false;
    if (!force && isAutoSyncBlockedOnCurrentNetwork()) return false;
    const active = getActiveProfile();
    const cfg = loadProfileSyncConfig(active.profileId);
    if (!canAutoSync(active, cfg)) return false;
    pullSyncPeers({ silent: true, incremental: true }).catch(() => {});
    return true;
  }

  function startLiveSyncPolling() {
    stopLiveSyncPolling();
    livePollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (isAutoSyncBlockedOnCurrentNetwork()) return;
      if (pushInFlight) return;
      const active = getActiveProfile();
      const cfg = loadProfileSyncConfig(active.profileId);
      if (!canAutoSync(active, cfg)) return;
      pullSyncPeers({ silent: true, incremental: true }).catch(() => {});
    }, LIVE_SYNC_POLL_INTERVAL_MS);
  }

  function stopLiveSyncPolling() {
    if (livePollTimer) {
      clearInterval(livePollTimer);
      livePollTimer = null;
    }
  }

  function getAutoSyncState() {
    return {
      phase: autoSyncPhase,
      error: lastAutoSyncError,
      hasPendingPush: hasPendingPush(),
      livePollingActive: Boolean(livePollTimer),
    };
  }

  async function pullSyncPeers({ silent = false, incremental = true } = {}) {
    if (!state.bridge || !state.session) return;
    const active = getActiveProfile();
    const cfg = getEffectiveSyncConfig(active.profileId, { silent });
    if (!cfg.baseUrl) {
      if (!silent) showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return;
    }
    const e2eSecret = getE2eSecret(active.profileId);
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions = e2eSecret ? { secret: e2eSecret, saltHex: cfg.e2eSaltHex } : null;
    const knownPeerHeads = incremental ? getPersistedPeerHeads(active.profileId) : null;
    const setLoadingForEmptyShelf = getLibrary().length === 0 && !state.syncLoadingMessage;
    if (setLoadingForEmptyShelf) {
      state.syncLoadingMessage = "Downloading your library from cloud…";
      if (state.activeView === "home" && typeof renderHome === "function") {
        renderHome();
      }
    }
    setAutoSyncPhase("syncing", cfg);
    try {
      const devicesPrefix = state.session.activeSyncDevicesPrefix;
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      let merged =
        activeCfg.backend === "s3"
          ? await client.pullAndMergeS3Peers({
              baseUrl: activeCfg.baseUrl,
              region: activeCfg.s3Region || "auto",
              accessKey: activeCfg.username,
              secretKey: activeCfg.password,
              devicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
              knownPeerHeads,
            })
          : await client.pullAndMergeWebdavPeers({
              baseUrl: activeCfg.baseUrl,
              authHeader: buildWebdavAuthHeader(activeCfg),
              ...buildGlDriveApiOptions(activeCfg),
              devicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
              knownPeerHeads,
            });

      // Auto-migrate existing GLC Drive sessions saved on legacy /MihonSync to the canonical
      // Mihon Sync drive.app folder (/apps/mihon-sync-efd3f074) when peers exist there.
      if (
        activeCfg.backend === "glc" &&
        merged.peersSynced.length === 0 &&
        /\/MihonSync\/?$/i.test(String(activeCfg.baseUrl || ""))
      ) {
        const canonicalBaseUrl = String(activeCfg.baseUrl).replace(
          /\/MihonSync\/?$/i,
          `/${DEFAULT_GLC_OAUTH_CONFIG.remotePrefix}`,
        );
        try {
          const migrated = await client.pullAndMergeWebdavPeers({
            baseUrl: canonicalBaseUrl,
            authHeader: buildWebdavAuthHeader(activeCfg),
            devicesPrefix,
            localDeviceId: state.deviceId,
            e2eOptions,
            knownPeerHeads: null,
          });
          if (migrated.peersSynced.length > 0) {
            merged = migrated;
            const nextCfg = { ...activeCfg, baseUrl: canonicalBaseUrl };
            saveProfileSyncConfig(active.profileId, nextCfg);
            hydrateSyncForm();
          }
        } catch {
          // Keep current endpoint if probe fails (e.g., offline or scoped to another folder)
        }
      }

      // The library below belongs to whichever profile is active now, so a vault that locked during the
      // download must not be merged into Main. Its peer heads stay unsaved so the next pull gets it all.
      if (!isActiveProfileId(active.profileId)) {
        setAutoSyncPhase("idle");
        return { ok: false, skipped: true };
      }

      if (merged.peerHeads && typeof merged.peerHeads === "object") {
        updatePersistedPeerHeads(active.profileId, merged.peerHeads);
      }
      const incomplete = describeIncompletePull(merged.incompletePeers);
      incompletePullByProfile.set(active.profileId, incomplete);

      // Apply non-secret synced provider/CORS relay URLs when peer config is newer
      let webProviderChanged = false;
      if (merged.webProviderConfig && typeof merged.webProviderConfig === "object") {
        const remoteProv = merged.webProviderConfig;
        const remoteTs = Number(remoteProv.updatedAtMs) || 0;
        const localProv = loadProviderConfig();
        const localRelay = loadCorsRelayConfig();
        if (remoteProv.baseUrl && remoteTs > (Number(localProv.updatedAtMs) || 0)) {
          saveProviderConfig({
            ...localProv,
            type: remoteProv.type || localProv.type || "suwayomi",
            baseUrl: String(remoteProv.baseUrl).trim(),
            sourceId: String(remoteProv.sourceId ?? localProv.sourceId ?? "0"),
            updatedAtMs: remoteTs,
          });
          webProviderChanged = true;
        }
        if (
          remoteProv.corsRelayUrl &&
          String(remoteProv.corsRelayUrl).toLowerCase().startsWith("https://") &&
          remoteTs > (Number(localRelay.updatedAtMs) || 0)
        ) {
          saveCorsRelayConfig({
            ...localRelay,
            url: String(remoteProv.corsRelayUrl).trim(),
            enabled: Boolean(remoteProv.corsRelayEnabled),
            updatedAtMs: remoteTs,
          });
          webProviderChanged = true;
        }
        if (webProviderChanged) {
          ctx.plugins?.hydrateProviderForm?.();
        }
      }

      if (incremental && merged.changedPeers === 0 && !webProviderChanged) {
        lastPullAtMs = Date.now();
        setSyncFinishedPhase(active.profileId, activeCfg);
        if (!silent && incomplete) showToast(incomplete);
        return {
          ok: true,
          unchanged: true,
          added: 0,
          removedCount: 0,
          categoriesSynced: 0,
          progressMerged: 0,
          historyMerged: 0,
          reposAdded: 0,
          reposRemoved: 0,
          portablePluginsCount: 0,
          tracksMerged: 0,
          extensionStoresCount: 0,
          peersSynced: merged.peersSynced.length,
        };
      }

      // Merge newly discovered favorites, update categories/metadata, AND apply remote unfavorites
      const existing = getLibrary();
      const removedKeys = new Set();
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (mangaState.favorite === false && mangaState.manga) {
          removedKeys.add(`${mangaState.manga.source}|${mangaState.manga.url}`);
        }
      }
      const kept = existing.filter((w) => {
        const primary = (w.sourceBindings || [])[0];
        if (!primary) return true;
        return !removedKeys.has(`${Number(primary.sourceId) || 0}|${String(primary.url || "")}`);
      });
      const removedCount = existing.length - kept.length;

      const existingById = new Map();
      const existingByBinding = new Map();
      const nextLibrary = kept.map((w) => ({ ...w }));
      for (const w of nextLibrary) {
        existingById.set(w.workId, w);
        for (const b of w.sourceBindings || []) {
          if (b?.url) existingByBinding.set(`${Number(b.sourceId) || 0}|${String(b.url)}`, w);
        }
      }

      let added = 0;
      let libraryUpdated = false;
      const newlyAdded = [];
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (!mangaState.favorite || !mangaState.meta?.title || !mangaState.manga) continue;
        const bindKey = `${Number(mangaState.manga.source) || 0}|${String(mangaState.manga.url || "")}`;
        const workId = mangaState.meta.workId || `msw_sync_${mangaState.manga.source}_${mangaState.manga.url}`;
        const remoteCats = Array.isArray(mangaState.categories)
          ? mangaState.categories.map((c) => String(c).trim()).filter(Boolean)
          : [];
        const remoteCatTs = Number(mangaState.categoriesTs);
        const existingWork = existingById.get(workId) || existingByBinding.get(bindKey);

        if (existingWork) {
          if (Number.isFinite(remoteCatTs) && remoteCatTs >= (Number(existingWork.categoriesUpdatedTs) || 0)) {
            const prevCats = Array.isArray(existingWork.categories) ? existingWork.categories : [];
            if (JSON.stringify(prevCats) !== JSON.stringify(remoteCats)) {
              existingWork.categories = remoteCats;
              existingWork.categoriesUpdatedTs = remoteCatTs;
              libraryUpdated = true;
            }
          }
          if (!existingWork.coverUrl && mangaState.meta.thumbnailUrl) {
            existingWork.coverUrl = mangaState.meta.thumbnailUrl;
            libraryUpdated = true;
          }
          if (!existingWork.author && mangaState.meta.author) {
            existingWork.author = mangaState.meta.author;
            libraryUpdated = true;
          }
          if (
            (!Array.isArray(existingWork.canonicalTags) || existingWork.canonicalTags.length === 0) &&
            Array.isArray(mangaState.meta.canonicalTags) &&
            mangaState.meta.canonicalTags.length > 0
          ) {
            existingWork.canonicalTags = mangaState.meta.canonicalTags;
            libraryUpdated = true;
          }
          continue;
        }

        const newWork = {
          workId,
          canonicalTitle: mangaState.meta.title,
          coverUrl: mangaState.meta.thumbnailUrl || null,
          author: mangaState.meta.author || null,
          canonicalTags: mangaState.meta.canonicalTags || [],
          categories: remoteCats,
          categoriesUpdatedTs: Number.isFinite(remoteCatTs) && remoteCatTs >= 0 ? remoteCatTs : 0,
          externalIds: mangaState.meta.externalIds || {},
          sourceBindings: [{ sourceId: mangaState.manga.source, url: mangaState.manga.url }],
        };
        existingById.set(workId, newWork);
        existingByBinding.set(bindKey, newWork);
        newlyAdded.push(newWork);
        added += 1;
      }
      if (newlyAdded.length > 0) {
        newlyAdded.reverse();
        nextLibrary.unshift(...newlyAdded);
      }

      // Hydrate profile categories from synced Android/peer category state
      const localCats = loadProfileCategories(active.profileId);
      const catMap = new Map(localCats.map((c) => [String(c.name), { ...c }]));
      let categoriesSynced = 0;
      for (const [catName, rawVal] of Object.entries(merged.state?.categories || {})) {
        const cleanName = String(catName || "").trim();
        if (!cleanName) continue;
        const order = Array.isArray(rawVal) ? Number(rawVal[0]) || 0 : Number(rawVal?.order) || 0;
        const flags = Array.isArray(rawVal) ? Number(rawVal[1]) || 0 : Number(rawVal?.flags) || 0;
        const updatedTs = Array.isArray(rawVal) ? Number(rawVal[2]) || 0 : Number(rawVal?.updatedTs) || 0;
        const prev = catMap.get(cleanName);
        if (!prev || updatedTs >= (Number(prev.updatedTs) || 0)) {
          catMap.set(cleanName, { name: cleanName, order, flags, updatedTs });
          categoriesSynced += 1;
        }
      }
      for (const w of nextLibrary) {
        for (const catName of w.categories || []) {
          if (catName && !catMap.has(catName)) {
            catMap.set(catName, { name: catName, order: catMap.size, flags: 0, updatedTs: 0 });
            categoriesSynced += 1;
          }
        }
      }
      if (categoriesSynced > 0) {
        const sortedCats = Array.from(catMap.values()).sort(
          (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || a.name.localeCompare(b.name),
        );
        saveProfileCategories(active.profileId, sortedCats);
      }

      // Apply remote WORK_MERGE events from peers onto local library
      let workEventsApplied = 0;
      for (const wm of Object.values(merged.state?.workMerges || {})) {
        const pIdx = nextLibrary.findIndex((w) => w.workId === wm.primaryWorkId);
        const dIdx = nextLibrary.findIndex((w) => w.workId === wm.absorbedWorkId);
        if (pIdx >= 0 && dIdx >= 0 && pIdx !== dIdx) {
          nextLibrary[pIdx] = mergeWorksIntoPrimary(nextLibrary[pIdx], nextLibrary[dIdx]);
          nextLibrary.splice(dIdx, 1);
          workEventsApplied += 1;
        }
      }

      // Apply remote WORK_SPLIT events from peers onto local library
      for (const ws of Object.values(merged.state?.workSplits || {})) {
        const origIdx = nextLibrary.findIndex((w) => w.workId === ws.originalWorkId);
        if (origIdx < 0 || !ws.movedBinding) continue;
        if (nextLibrary.some((w) => w.workId === ws.newWorkId)) continue;
        const orig = nextLibrary[origIdx];
        const movedSource = Number(ws.movedBinding.source) || 0;
        const movedUrl = String(ws.movedBinding.url || "");
        const remainingBindings = (orig.sourceBindings || []).filter(
          (b) => !((Number(b.sourceId) || 0) === movedSource && String(b.url || "") === movedUrl),
        );
        if (remainingBindings.length === (orig.sourceBindings || []).length) continue;
        nextLibrary[origIdx] = { ...orig, sourceBindings: remainingBindings };
        nextLibrary.splice(origIdx + 1, 0, {
          workId: ws.newWorkId,
          canonicalTitle: ws.splitTitle || orig.canonicalTitle,
          author: orig.author || null,
          coverUrl: orig.coverUrl || null,
          canonicalTags: [...(orig.canonicalTags || [])],
          categories: [...(orig.categories || [])],
          externalIds: {},
          sourceBindings: [{ sourceId: movedSource, url: movedUrl }],
        });
        workEventsApplied += 1;
      }

      // Build work lookup maps so pulled chapters & history always link cleanly to their Library work
      const workByBindingKey = new Map();
      const workByMangaUrl = new Map();
      for (const w of nextLibrary) {
        for (const b of w.sourceBindings || []) {
          if (!b?.url) continue;
          workByBindingKey.set(`${Number(b.sourceId) || 0}|${String(b.url)}`, w);
          if (!workByMangaUrl.has(String(b.url))) workByMangaUrl.set(String(b.url), w);
        }
      }
      const metaByBindingKey = new Map();
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (mangaState?.manga?.url && mangaState?.meta?.title) {
          metaByBindingKey.set(
            `${Number(mangaState.manga.source) || 0}|${String(mangaState.manga.url)}`,
            mangaState.meta.title,
          );
        }
      }

      // Index pulled history entries by composite chapter key so chapter progress inherits readAtMs
      const historyByChapterKey = new Map();
      for (const hist of Object.values(merged.state?.history || {})) {
        if (!hist?.manga?.url || !hist?.chapterUrl) continue;
        const hk = `${Number(hist.manga.source) || 0}|${String(hist.manga.url)}|${String(hist.chapterUrl)}`;
        historyByChapterKey.set(hk, hist);
      }

      // Merge pulled chapter reading progress into local profile progress store using collision-free keys
      const localProgress = loadProfileProgress(active.profileId);
      let progressMerged = 0;
      let historyMerged = 0;

      for (const chState of Object.values(merged.state?.chapters || {})) {
        const chapterUrl = chState.chapter?.url || "";
        const chapterName = chState.chapter?.name || chapterUrl;
        if (!chapterName) continue;
        const mSource = Number(chState.manga?.source) || 0;
        const mUrl = String(chState.manga?.url || "");
        const bKey = `${mSource}|${mUrl}`;
        const progressKey = mUrl ? `${bKey}|${chapterUrl || chapterName}` : chapterName;
        const matchedWork = workByBindingKey.get(bKey) || workByMangaUrl.get(mUrl) || null;
        const matchedTitle = matchedWork?.canonicalTitle || metaByBindingKey.get(bKey) || null;
        const hist = mUrl && chapterUrl ? historyByChapterKey.get(`${bKey}|${chapterUrl}`) : null;

        const prev =
          localProgress[progressKey] ||
          (localProgress[chapterName]?.manga?.url === mUrl ? localProgress[chapterName] : null);
        const remoteTs = Number(chState.updatedTs ?? chState.updatedAt) || 0;
        const histReadAt = Number(hist?.readAtMs) || 0;
        const prevReadAt = Number(prev?.readAtMs) || 0;
        const shouldUpdate =
          !prev ||
          remoteTs >= (Number(prev.updatedAt) || 0) ||
          histReadAt > prevReadAt ||
          (!prev.workId && Boolean(matchedWork?.workId));

        if (shouldUpdate) {
          localProgress[progressKey] = {
            page: Number(chState.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(chState.read),
            bookmark: Boolean(chState.bookmark),
            workId: matchedWork?.workId || prev?.workId || null,
            mangaUrl: mUrl || prev?.mangaUrl || null,
            mangaSource: mSource,
            mangaTitle: matchedTitle || prev?.mangaTitle || null,
            manga: chState.manga || prev?.manga || null,
            chapterUrl: chapterUrl || prev?.chapterUrl || null,
            chapterName,
            chapterNumber:
              typeof chState.chapter?.chapterNumber === "number"
                ? chState.chapter.chapterNumber
                : prev?.chapterNumber,
            readAtMs: Math.max(histReadAt, prevReadAt) || undefined,
            readDurationMs: Number(hist?.readDurationMs ?? prev?.readDurationMs) || 0,
            updatedAt: Math.max(remoteTs, histReadAt) || Date.now(),
          };
          if (progressKey !== chapterName && localProgress[chapterName]?.manga?.url === mUrl) {
            delete localProgress[chapterName];
          }
          progressMerged += 1;
        }
      }

      // Hydrate standalone Android HISTORY_UPSERT entries so Home -> History always reflects remote reading history
      for (const [hk, hist] of historyByChapterKey.entries()) {
        const mSource = Number(hist.manga?.source) || 0;
        const mUrl = String(hist.manga?.url || "");
        const bKey = `${mSource}|${mUrl}`;
        const matchedWork = workByBindingKey.get(bKey) || workByMangaUrl.get(mUrl) || null;
        const matchedTitle = matchedWork?.canonicalTitle || metaByBindingKey.get(bKey) || null;
        const prev = localProgress[hk];
        const histReadAt = Number(hist.readAtMs) || Number(hist.updatedTs) || 0;
        if (!prev) {
          const fallbackName =
            String(hist.chapterUrl || "")
              .split("/")
              .filter(Boolean)
              .pop() || "Chapter";
          localProgress[hk] = {
            page: 0,
            total: 0,
            read: true,
            bookmark: false,
            workId: matchedWork?.workId || null,
            mangaUrl: mUrl,
            mangaSource: mSource,
            mangaTitle: matchedTitle,
            manga: hist.manga,
            chapterUrl: hist.chapterUrl,
            chapterName: decodeURIComponent(fallbackName),
            readAtMs: histReadAt,
            readDurationMs: Number(hist.readDurationMs) || 0,
            updatedAt: histReadAt || Date.now(),
          };
          historyMerged += 1;
        } else if (histReadAt > (Number(prev.readAtMs) || 0)) {
          localProgress[hk] = {
            ...prev,
            workId: matchedWork?.workId || prev.workId || null,
            mangaUrl: mUrl || prev.mangaUrl || null,
            mangaTitle: matchedTitle || prev.mangaTitle || null,
            readAtMs: histReadAt,
            readDurationMs: Math.max(Number(hist.readDurationMs) || 0, Number(prev.readDurationMs) || 0),
          };
          historyMerged += 1;
        }
      }

      // Sync Portable Plugin Repos (LWW with local tombstones) and record Android APK Extension Stores
      const localRepos = loadProfilePluginRepos(active.profileId);
      const localTombstones = loadProfilePluginRepoTombstones(active.profileId);
      const repoByUrl = new Map(localRepos.map((r) => [String(r.indexUrl || "").trim(), { ...r }]));
      let reposAdded = 0;
      let reposRemoved = 0;
      let reposChanged = false;
      for (const remoteRepo of Object.values(merged.portableRepos || {})) {
        const url = String(remoteRepo?.indexUrl || "").trim();
        if (!url) continue;
        const remoteTs = Number(remoteRepo.updatedAtMs) || 0;
        const existingRepo = repoByUrl.get(url);
        const localDeletedAt = Number(localTombstones[url]) || 0;

        if (remoteRepo.deleted) {
          if (remoteTs > localDeletedAt) {
            localTombstones[url] = remoteTs;
            reposChanged = true;
          }
          if (existingRepo && remoteTs >= (Number(existingRepo.updatedAtMs) || 0)) {
            repoByUrl.delete(url);
            reposRemoved += 1;
            reposChanged = true;
          }
        } else {
          if (localDeletedAt > remoteTs) continue;
          if (localDeletedAt > 0) {
            delete localTombstones[url];
            reposChanged = true;
          }
          if (!existingRepo) {
            repoByUrl.set(url, {
              indexUrl: url,
              repoId: url,
              name: remoteRepo.name || url,
              website: null,
              signingKeyHex: remoteRepo.signingKeyHex || null,
              updatedAtMs: remoteTs || Date.now(),
              plugins: [],
              syncedFromPeer: true,
            });
            reposAdded += 1;
            reposChanged = true;
          } else if (
            remoteTs > (Number(existingRepo.updatedAtMs) || 0) ||
            (!existingRepo.signingKeyHex && remoteRepo.signingKeyHex)
          ) {
            repoByUrl.set(url, {
              ...existingRepo,
              name: remoteRepo.name || existingRepo.name,
              signingKeyHex: remoteRepo.signingKeyHex || existingRepo.signingKeyHex || null,
              updatedAtMs: Math.max(remoteTs, Number(existingRepo.updatedAtMs) || 0),
            });
            reposChanged = true;
          }
        }
      }
      if (reposChanged) {
        saveProfilePluginRepos(active.profileId, Array.from(repoByUrl.values()));
        saveProfilePluginRepoTombstones(active.profileId, localTombstones);
      }

      const activeExtensionStores = Object.values(merged.extensionStores || {})
        .filter((s) => s && !s.deleted && s.url)
        .sort((a, b) => String(a.name || a.url).localeCompare(String(b.name || b.url)));
      if (Object.keys(merged.extensionStores || {}).length > 0) {
        saveProfileSyncedExtensionStores(active.profileId, activeExtensionStores);
      }

      // Hydrate synced external trackers (MAL, AniList, Kitsu, MangaUpdates, etc.)
      const localTracks = loadProfileTracks(active.profileId);
      let tracksMerged = 0;
      for (const [tKey, remoteTrack] of Object.entries(merged.tracks || {})) {
        if (!remoteTrack || !tKey) continue;
        const prev = localTracks[tKey];
        const remoteTs = Number(remoteTrack.updatedAtMs) || 0;
        if (!prev || remoteTs >= (Number(prev.updatedAtMs) || 0)) {
          if (remoteTrack.deleted) {
            if (prev) {
              delete localTracks[tKey];
              tracksMerged += 1;
            }
          } else {
            const bKey = `${Number(remoteTrack.manga?.source) || 0}|${String(remoteTrack.manga?.url || "")}`;
            const matchedWork =
              workByBindingKey.get(bKey) || workByMangaUrl.get(String(remoteTrack.manga?.url || "")) || null;
            localTracks[tKey] = {
              ...remoteTrack,
              workId: matchedWork?.workId || prev?.workId || null,
            };
            tracksMerged += 1;
          }
        }
      }
      if (tracksMerged > 0) {
        saveProfileTracks(active.profileId, localTracks);
      }

      isApplyingRemoteSync = true;
      try {
        if (added > 0 || removedCount > 0 || workEventsApplied > 0 || libraryUpdated || categoriesSynced > 0) {
          setLibrary(nextLibrary);
        }
        if (progressMerged > 0 || historyMerged > 0) {
          saveProfileProgress(active.profileId, localProgress);
        }
      } finally {
        isApplyingRemoteSync = false;
      }
      lastPullAtMs = Date.now();
      setSyncFinishedPhase(active.profileId, activeCfg);
      // Let the freshly synced UI settle and scroll smoothly before starting background catalog normalization.
      ctx.social?.scheduleLibraryCatalogContribution?.(added > 20 ? 8000 : 3000);
      if (
        added > 0 ||
        removedCount > 0 ||
        workEventsApplied > 0 ||
        libraryUpdated ||
        categoriesSynced > 0 ||
        progressMerged > 0 ||
        historyMerged > 0 ||
        tracksMerged > 0
      ) {
        // Yield a frame before painting so the sync toast and status bar update smoothly.
        await new Promise((r) => setTimeout(r, 0));
        if (state.activeView === "library") {
          state.libraryDirty = false;
          renderLibrary();
        } else {
          state.libraryDirty = true;
        }
        if (state.activeView === "home" && typeof renderHome === "function") {
          state.homeDirty = false;
          renderHome();
        } else {
          state.homeDirty = true;
        }
        state.searchDirty = true;
        ctx.sourceAssistant?.renderMissingBanners?.();
        if (typeof renderStatusFooter === "function") renderStatusFooter();
        if (added > 0 || progressMerged > 0 || historyMerged > 0) {
          triggerHaptic("confirm");
        }
      }
      if (reposChanged || activeExtensionStores.length > 0) {
        ctx.plugins?.renderPortablePluginsPanel?.();
      }
      const needsRepoHydration = Array.from(repoByUrl.values()).some(
        (r) => r.syncedFromPeer && (!Array.isArray(r.plugins) || r.plugins.length === 0),
      );
      const portablePluginsCount = Object.keys(merged.portablePlugins || {}).length;
      if (portablePluginsCount > 0 && typeof ctx.plugins?.reconcileSyncedPortablePlugins === "function") {
        ctx.plugins.reconcileSyncedPortablePlugins(merged.portablePlugins, { silent: true }).catch?.(() => {});
      } else if (reposAdded > 0 || needsRepoHydration) {
        ctx.plugins?.refreshAllPluginRepos?.({ silent: true }).catch?.(() => {});
      }

      if (!silent) {
        if ($("sync-output")) {
          $("sync-output").textContent = JSON.stringify(
            {
              backend: cfg.backend,
              peersSynced: merged.peersSynced,
              incompletePeers: merged.incompletePeers,
              appliedOps: merged.totalApplied,
              skippedStale: merged.skippedStale,
              skippedTombstoned: merged.skippedTombstoned,
              addedToLibrary: added,
              removedFromLibrary: removedCount,
              categoriesSynced,
              progressMerged,
              historyMerged,
              tracksMerged,
              portableReposAdded: reposAdded,
              portableReposRemoved: reposRemoved,
              portablePluginsSynced: portablePluginsCount,
              androidExtensionStores: activeExtensionStores.length,
            },
            null,
            2,
          );
          $("sync-output").hidden = false;
        }
        const repoSuffix = reposAdded > 0 ? `, +${reposAdded} plugin repo(s)` : "";
        showToast(
          incomplete ||
            `Merged ${merged.peersSynced.length} peer(s) (+${added} titles, ${progressMerged + historyMerged} progress${repoSuffix})`,
        );
      } else if (added > 0 || progressMerged > 0 || historyMerged > 0 || reposAdded > 0) {
        const parts = [];
        if (added > 0) parts.push(`${added} titles`);
        if (progressMerged + historyMerged > 0) parts.push(`${progressMerged + historyMerged} chapters`);
        if (reposAdded > 0) parts.push(`${reposAdded} plugin repo(s)`);
        showToast(`Synced ${parts.join(", ")} from GLC Drive`);
      }
      return {
        ok: true,
        added,
        removedCount,
        categoriesSynced,
        progressMerged,
        historyMerged,
        tracksMerged,
        reposAdded,
        reposRemoved,
        portablePluginsCount,
        extensionStoresCount: activeExtensionStores.length,
        peersSynced: merged.peersSynced.length,
      };
    } catch (err) {
      if (!isActiveProfileId(active.profileId)) {
        setAutoSyncPhase("idle");
        return { ok: false, error: err.message };
      }
      setAutoSyncPhase("error", cfg, err.message);
      if (!silent) {
        if ($("sync-output")) {
          $("sync-output").textContent = `Pull failed: ${err.message}`;
          $("sync-output").hidden = false;
        }
        showToast(`Pull failed: ${err.message}`);
      }
      return { ok: false, error: err.message };
    } finally {
      if (setLoadingForEmptyShelf && state.syncLoadingMessage) {
        state.syncLoadingMessage = "";
        if (state.activeView === "home" && typeof renderHome === "function") {
          renderHome();
        }
      }
    }
  }


  async function buildDiagnosticsText() {
    const active = getActiveProfile();
    const cfg = loadProfileSyncConfig(active.profileId);
    const works = getLibrary();
    const progressMap = loadProfileProgress(active.profileId);
    const categories = loadProfileCategories(active.profileId);
    const tracks = loadProfileTracks(active.profileId);
    const repos = loadProfilePluginRepos(active.profileId);
    const plugins = loadProfileInstalledPlugins(active.profileId);
    const autoState = getAutoSyncState();
    const dlSummary = ctx.downloads?.getSummary?.() || { offlineCount: 0 };
    const autoBackupsCount = (await ctx.backups?.getAutoBackupCount?.(active.profileId)) || 0;
    const apkSources = ctx.apkExt?.getInstalledApkSources?.() || [];
    const platform = detectDriveDevicePlatform();
    const flavor = ctx.getAndroidDistributionFlavor?.() || "";
    const endpoint =
      cfg.backend === "glc_drive"
        ? cfg.glcDrivePrefix || "/apps/mihon-sync-efd3f074"
        : cfg.backend === "s3"
          ? `${cfg.baseUrl || ""} (${cfg.s3Bucket || ""})`
          : cfg.baseUrl || "not configured";

    return formatSyncDiagnostics({
      appVersion: "0.9.17",
      platform,
      flavor,
      coreVersion: state.coreVersion || "unknown",
      profileName: active.displayName,
      profileId: active.profileId,
      isStealth: Boolean(active.isStealth),
      backend: cfg.backend || "none",
      accountEmail: cfg.glcEmail || cfg.username || "not signed in",
      deviceId: state.deviceId,
      endpoint,
      autoSyncEnabled: canAutoSync(active, cfg),
      syncPhase: autoState.phase,
      headSeq: Number(cfg.headSeq) || 0,
      libraryCount: works.length,
      progressCount: Object.keys(progressMap || {}).length,
      categoriesCount: categories.length,
      tracksCount: Object.values(tracks || {}).reduce((acc, arr) => acc + (Array.isArray(arr) ? arr.length : 0), 0),
      installedPluginsCount: plugins.length,
      pluginReposCount: repos.length,
      apkModeEnabled: apkSources.length > 0,
      apkSourcesCount: apkSources.length,
      offlineChaptersCount: dlSummary.offlineCount || 0,
      autoBackupsCount,
      incognitoMode: Boolean(state.incognitoMode),
      lastSyncMs: Number(cfg.lastSyncMs || autoState.lastSyncMs) || 0,
      peers: Array.isArray(cfg.lastPeers) ? cfg.lastPeers : [],
      lastError: autoState.lastError || "",
    });
  }

  async function renderDiagnosticsPanel() {
    const out = $("sync-diagnostics-text");
    if (!out) return;
    out.textContent = await buildDiagnosticsText();
  }

  return {
    rememberE2eSecret,
    linkActiveProfileToMain,
    findPrivateProfiles,
    addFoundProfile,
    syncOpenedProfile,
    getGlcOAuthRedirectUri,
    updateGlcOAuthStatusUi,
    startGlcOAuthSignIn,
    handleGlcOAuthCallbackOnBoot,
    ensureFreshGlcAccessToken,
    signOutAndRevokeGlcOAuth,
    updateSyncBackendFields,
    hydrateSyncForm,
    readSyncForm,
    buildWebdavAuthHeader,
    buildSnapshotOpsFromLibrary,
    runSyncDryRun,
    pushSyncSnapshot,
    pullSyncPeers,
    scheduleAutoPush,
    flushPendingAutoPush,
    maybeAutoPullOnResume,
    startLiveSyncPolling,
    stopLiveSyncPolling,
    getAutoSyncState,
    isSyncWifiOnlyEnabled,
    setSyncWifiOnlyEnabled,
    renderSyncWifiOnlyBadge,
    buildDiagnosticsText,
    renderDiagnosticsPanel,
  };
}

