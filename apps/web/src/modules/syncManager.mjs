import {
  MsyncSyncClient,
  GlcOAuthPkceClient,
  DEFAULT_GLC_OAUTH_CONFIG,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileProgress,
  saveProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
} from "../store.mjs";
import { GLC_PKCE_SESSION_KEY, getRuntimeHttpFetch } from "./runtime.mjs";

export function createSyncManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    switchView,
    mergeWorksIntoPrimary,
    upsertWorkWithCanonicalMatch,
  } = ctx;

  function getGlcOAuthRedirectUri() {
    const u = new URL(window.location.href);
    u.search = "";
    u.hash = "";
    return u.toString();
  }

  function updateGlcOAuthStatusUi(cfg) {
    const hasOAuth = Boolean(cfg?.glcRefreshToken || cfg?.glcExpiresAtMs);
    if ($("btn-glc-oauth-signout")) $("btn-glc-oauth-signout").hidden = !hasOAuth;
    if ($("glc-oauth-status")) {
      if (hasOAuth) {
        const exp = cfg.glcExpiresAtMs ? new Date(cfg.glcExpiresAtMs).toLocaleTimeString() : "active";
        $("glc-oauth-status").textContent = `OAuth2 PKCE connected (token refresh ready · exp ${exp})`;
      } else {
        $("glc-oauth-status").textContent = "Or paste a manual Bearer Token below.";
      }
    }
  }

  async function startGlcOAuthSignIn() {
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const req = await oauth.createAuthorizationRequest({
        redirectUri: getGlcOAuthRedirectUri(),
      });
      sessionStorage.setItem(
        GLC_PKCE_SESSION_KEY,
        JSON.stringify({
          profileId: getActiveProfile().profileId,
          state: req.state,
          codeVerifier: req.codeVerifier,
          redirectUri: req.redirectUri,
          createdAtMs: req.createdAtMs,
        }),
      );
      window.location.assign(req.authorizeUrl);
    } catch (err) {
      showToast(`GLC OAuth sign-in error: ${err.message}`);
    }
  }

  async function handleGlcOAuthCallbackOnBoot() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const returnedState = params.get("state");
    const errParam = params.get("error");
    if (!code && !errParam) return;

    const cleanUrl = getGlcOAuthRedirectUri();
    window.history.replaceState({}, document.title, cleanUrl);

    if (errParam) {
      showToast(`GLC Drive sign-in declined: ${errParam}`);
      sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
      return;
    }

    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem(GLC_PKCE_SESSION_KEY) || "null");
    } catch {
      pending = null;
    }
    sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
    if (!pending) {
      showToast("GLC OAuth session expired — please sign in again.");
      return;
    }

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
      const targetProfileId = pending.profileId || getActiveProfile().profileId;
      const cfg = loadProfileSyncConfig(targetProfileId);
      cfg.backend = "glc";
      cfg.baseUrl = cfg.baseUrl || DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
      cfg.password = tokens.accessToken;
      cfg.glcRefreshToken = tokens.refreshToken;
      cfg.glcExpiresAtMs = tokens.expiresAtMs;
      saveProfileSyncConfig(targetProfileId, cfg);
      hydrateSyncForm();
      switchView("vault");
      showToast("Signed in to GLC Drive via OAuth2 / PKCE");
    } catch (err) {
      showToast(`GLC OAuth callback failed: ${err.message}`);
    }
  }

  async function ensureFreshGlcAccessToken(profileId, cfg) {
    if (cfg.backend !== "glc" || !cfg.glcRefreshToken) return cfg;
    const expiresAt = Number(cfg.glcExpiresAtMs) || 0;
    if (expiresAt > Date.now() + 60_000 && cfg.password) {
      return cfg;
    }
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    const rotated = await oauth.refreshTokens({ refreshToken: cfg.glcRefreshToken });
    const updated = {
      ...cfg,
      password: rotated.accessToken,
      glcRefreshToken: rotated.refreshToken,
      glcExpiresAtMs: rotated.expiresAtMs,
    };
    saveProfileSyncConfig(profileId, updated);
    $("sync-pass").value = updated.password;
    updateGlcOAuthStatusUi(updated);
    return updated;
  }

  async function signOutAndRevokeGlcOAuth() {
    const profileId = getActiveProfile().profileId;
    const cfg = loadProfileSyncConfig(profileId);
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      if (cfg.glcRefreshToken) {
        await oauth.revokeToken({ token: cfg.glcRefreshToken, tokenTypeHint: "refresh_token" }).catch(() => {});
      }
      if (cfg.password) {
        await oauth.revokeToken({ token: cfg.password, tokenTypeHint: "access_token" }).catch(() => {});
      }
    } finally {
      cfg.password = "";
      delete cfg.glcRefreshToken;
      delete cfg.glcExpiresAtMs;
      saveProfileSyncConfig(profileId, cfg);
      hydrateSyncForm();
      showToast("Signed out and revoked GLC Drive OAuth tokens");
    }
  }

  function updateSyncBackendFields() {
    const backend = $("sync-backend").value;
    $("sync-s3-region-wrap").hidden = backend !== "s3";
    if ($("sync-glc-oauth-wrap")) $("sync-glc-oauth-wrap").hidden = backend !== "glc";
    if (backend === "s3") {
      $("sync-user-label").textContent = "Access Key ID";
      $("sync-pass-label").textContent = "Secret Access Key";
      $("sync-url").placeholder = "https://<account>.r2.cloudflarestorage.com/<bucket>/msync";
    } else if (backend === "glc") {
      $("sync-user-label").textContent = "Mailbox / Label (optional)";
      $("sync-pass-label").textContent = "GLC Drive Bearer Token (auto-filled by OAuth2 or manual gld_…)";
      $("sync-url").placeholder = DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
      updateGlcOAuthStatusUi(loadProfileSyncConfig(getActiveProfile().profileId));
    } else {
      $("sync-user-label").textContent = "Username";
      $("sync-pass-label").textContent = "Password";
      $("sync-url").placeholder = "https://dav.example.com/remote.php/dav/files/user/msync";
    }
  }

  function hydrateSyncForm() {
    const cfg = loadProfileSyncConfig(getActiveProfile().profileId);
    $("sync-backend").value = cfg.backend || "webdav";
    $("sync-url").value = cfg.baseUrl || "";
    $("sync-s3-region").value = cfg.s3Region || "auto";
    $("sync-user").value = cfg.username || "";
    $("sync-pass").value = cfg.password || "";
    $("sync-output").hidden = true;
    updateSyncBackendFields();
  }

  function readSyncForm() {
    const prev = loadProfileSyncConfig(getActiveProfile().profileId);
    return {
      ...prev,
      backend: $("sync-backend").value,
      baseUrl: $("sync-url").value.trim(),
      s3Region: $("sync-s3-region").value.trim() || "auto",
      username: $("sync-user").value.trim(),
      password: $("sync-pass").value,
    };
  }

  function buildWebdavAuthHeader(cfg) {
    if (cfg.backend === "glc") {
      const token = (cfg.password || "").trim();
      return token ? `Bearer ${token}` : "";
    }
    return cfg.username ? `Basic ${btoa(`${cfg.username}:${cfg.password}`)}` : "";
  }

  function buildSnapshotOpsFromLibrary() {
    const profileId = getActiveProfile().profileId;
    const works = getLibrary();
    const progressMap = loadProfileProgress(profileId);
    const now = Date.now();
    const ops = [];
    let seq = 0;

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
    }

    for (const [chapterKey, entry] of Object.entries(progressMap)) {
      if (!entry || typeof entry.page !== "number") continue;
      const totalPages = Number(entry.total) || 0;
      const isFinished = Boolean(entry.read) || (totalPages > 0 && entry.page + 1 >= totalPages);
      const ts = Number(entry.updatedAt) || now;
      const mangaRef =
        entry.manga && typeof entry.manga.url === "string"
          ? { source: Number(entry.manga.source) || 0, url: entry.manga.url }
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
        lastPageRead: entry.page,
      });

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

    if (active.e2eEncryptedSync || $("sync-e2e-secret").value) {
      const secret = $("sync-e2e-secret").value || "demo-passphrase";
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

  async function pushSyncSnapshot() {
    if (!state.bridge || !state.session) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    if (!cfg.baseUrl) {
      showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return;
    }
    const e2eSecret = $("sync-e2e-secret").value;
    if (active.e2eEncryptedSync && !e2eSecret) {
      showToast("This private profile requires an E2E passphrase before syncing.");
      return;
    }
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions =
      active.e2eEncryptedSync || e2eSecret
        ? { secret: e2eSecret, format: "mse2", saltHex: cfg.e2eSaltHex }
        : null;
    try {
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      const nextSeq = (activeCfg.headSeq || 0) + 1;
      const ops = buildSnapshotOpsFromLibrary();
      const head =
        activeCfg.backend === "s3"
          ? await client.pushSingleSnapshotS3({
              baseUrl: activeCfg.baseUrl,
              region: activeCfg.s3Region || "auto",
              accessKey: activeCfg.username,
              secretKey: activeCfg.password,
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              deviceId: state.deviceId,
              deviceName: "MSync Web PWA",
              ops,
              headSeq: nextSeq,
              e2eOptions,
            })
          : await client.pushSingleSnapshot({
              baseUrl: activeCfg.baseUrl,
              authHeader: buildWebdavAuthHeader(activeCfg),
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              deviceId: state.deviceId,
              deviceName: "MSync Web PWA",
              ops,
              headSeq: nextSeq,
              e2eOptions,
            });
      activeCfg.headSeq = nextSeq;
      saveProfileSyncConfig(active.profileId, activeCfg);
      $("sync-output").textContent = JSON.stringify(head, null, 2);
      $("sync-output").hidden = false;
      showToast(`Pushed snapshot #${nextSeq} (${head.snapshotFile})`);
    } catch (err) {
      $("sync-output").textContent = `Push failed: ${err.message}`;
      $("sync-output").hidden = false;
      showToast(`Sync failed: ${err.message}`);
    }
  }

  async function pullSyncPeers() {
    if (!state.bridge || !state.session) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    if (!cfg.baseUrl) {
      showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return;
    }
    const e2eSecret = $("sync-e2e-secret").value;
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions = e2eSecret ? { secret: e2eSecret, saltHex: cfg.e2eSaltHex } : null;
    try {
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      const merged =
        activeCfg.backend === "s3"
          ? await client.pullAndMergeS3Peers({
              baseUrl: activeCfg.baseUrl,
              region: activeCfg.s3Region || "auto",
              accessKey: activeCfg.username,
              secretKey: activeCfg.password,
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
            })
          : await client.pullAndMergeWebdavPeers({
              baseUrl: activeCfg.baseUrl,
              authHeader: buildWebdavAuthHeader(activeCfg),
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
            });

      // Merge newly discovered favorites AND apply remote unfavorites into active profile library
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

      const existingIds = new Set(kept.map((w) => w.workId));
      const nextLibrary = [...kept];
      let added = 0;
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (!mangaState.favorite || !mangaState.meta?.title) continue;
        const workId = mangaState.meta.workId || `msw_sync_${mangaState.manga.source}_${mangaState.manga.url}`;
        if (existingIds.has(workId)) continue;
        existingIds.add(workId);
        nextLibrary.unshift({
          workId,
          canonicalTitle: mangaState.meta.title,
          coverUrl: mangaState.meta.thumbnailUrl || null,
          author: mangaState.meta.author || null,
          canonicalTags: mangaState.meta.canonicalTags || [],
          externalIds: mangaState.meta.externalIds || {},
          sourceBindings: [{ sourceId: mangaState.manga.source, url: mangaState.manga.url }],
        });
        added += 1;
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
          externalIds: {},
          sourceBindings: [{ sourceId: movedSource, url: movedUrl }],
        });
        workEventsApplied += 1;
      }

      if (added > 0 || removedCount > 0 || workEventsApplied > 0) {
        setLibrary(nextLibrary);
        renderLibrary();
      }

      // Merge pulled chapter reading progress into local profile progress store
      const localProgress = loadProfileProgress(active.profileId);
      let progressMerged = 0;
      for (const chState of Object.values(merged.state?.chapters || {})) {
        const chapterName = chState.chapter?.name || chState.chapter?.url;
        if (!chapterName) continue;
        const prev = localProgress[chapterName];
        const remoteTs = Number(chState.updatedTs ?? chState.updatedAt) || 0;
        if (!prev || remoteTs >= (Number(prev.updatedAt) || 0)) {
          localProgress[chapterName] = {
            page: Number(chState.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(chState.read),
            bookmark: Boolean(chState.bookmark),
            manga: chState.manga || prev?.manga || null,
            chapterUrl: chState.chapter?.url || prev?.chapterUrl || null,
            chapterName,
            chapterNumber:
              typeof chState.chapter?.chapterNumber === "number"
                ? chState.chapter.chapterNumber
                : prev?.chapterNumber,
            updatedAt: remoteTs || Date.now(),
          };
          progressMerged += 1;
        }
      }
      if (progressMerged > 0) {
        saveProfileProgress(active.profileId, localProgress);
      }

      $("sync-output").textContent = JSON.stringify(
        {
          backend: cfg.backend,
          peersSynced: merged.peersSynced,
          appliedOps: merged.totalApplied,
          skippedStale: merged.skippedStale,
          skippedTombstoned: merged.skippedTombstoned,
          addedToLibrary: added,
          removedFromLibrary: removedCount,
          progressMerged,
        },
        null,
        2,
      );
      $("sync-output").hidden = false;
      showToast(`Merged ${merged.peersSynced.length} peer(s) (+${added} titles, ${progressMerged} progress)`);
    } catch (err) {
      $("sync-output").textContent = `Pull failed: ${err.message}`;
      $("sync-output").hidden = false;
      showToast(`Pull failed: ${err.message}`);
    }
  }


  return {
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
  };
}
