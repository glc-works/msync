import test from "node:test";
import assert from "node:assert/strict";
import {
  ProfileSessionController,
  MsyncSyncClient,
  mergePortableReposAndStores,
  findStalePeerDevices,
  parseS3ContinuationToken,
  SuwayomiProvider,
  KomgaProvider,
} from "../src/index.mjs";

function createFakeBridge() {
  return {
    addProfile(reqJson) {
      const req = JSON.parse(reqJson);
      const id = `prof_${req.registry.profiles.length + 1}`;
      const next = {
        profileId: id,
        displayName: req.displayName,
        authPolicy: req.pin ? "BIOMETRIC_OR_PIN" : "NONE",
        isHidden: Boolean(req.isHidden),
        nsfwPolicy: req.allowNsfw ? "ALLOW" : "BLOCK",
        flagSecure: Boolean(req.flagSecure),
        autoLockSeconds: req.autoLockSeconds || 0,
        e2eEncryptedSync: Boolean(req.e2eEncryptedSync),
        pinHash: req.pin ? `fake:${req.pin}` : null,
      };
      return JSON.stringify({
        ok: true,
        data: {
          profileId: id,
          registry: {
            ...req.registry,
            profiles: [...req.registry.profiles, next],
          },
        },
      });
    },
    unlockProfileByPin(reqJson) {
      const req = JSON.parse(reqJson);
      const match = req.registry.profiles.find((p) => p.pinHash === `fake:${req.pin}`);
      if (!match) {
        return JSON.stringify({
          ok: true,
          data: { unlocked: false, registry: req.registry },
        });
      }
      return JSON.stringify({
        ok: true,
        data: {
          unlocked: true,
          registry: { ...req.registry, activeProfileId: match.profileId },
        },
      });
    },
    encodeSyncOpsGzipBase64(opsJson) {
      return JSON.stringify({ ok: true, data: Buffer.from(opsJson).toString("base64") });
    },
    encryptE2ePayloadBase64(_secret, _salt, b64) {
      return JSON.stringify({ ok: true, data: Buffer.from(`MSE1:${b64}`).toString("base64") });
    },
    encryptE2eMse2Base64(_secret, b64) {
      return JSON.stringify({ ok: true, data: Buffer.from(`MSE2:${b64}`).toString("base64") });
    },
  };
}

test("unlockByPin opens the picked profile when two profiles share a PIN", () => {
  const session = new ProfileSessionController(createFakeBridge());
  const first = session.addProfile({ displayName: "First", pin: "1122" });
  const second = session.addProfile({ displayName: "Second", pin: "1122" });
  const order = session.registry.profiles.map((p) => p.profileId);

  assert.equal(session.unlockByPin("1122", { preferredProfileId: second }).profileId, second);
  assert.equal(session.unlockByPin("1122").profileId, first);
  assert.equal(session.unlockByPin("9999", { preferredProfileId: second }), null);
  assert.deepEqual(session.registry.profiles.map((p) => p.profileId), order);
});

test("ProfileSessionController manages unlimited profiles, stealth PIN routing, privacy mode, and auto-lock", () => {
  let privacyEnabled = false;
  const session = new ProfileSessionController(createFakeBridge(), undefined, (enabled) => {
    privacyEnabled = enabled;
  });

  assert.equal(session.activeSyncDevicesPrefix, "devices");

  const studyId = session.addProfile({ displayName: "Raw JP", pin: "1122" });
  const vaultId = session.addProfile({
    displayName: "Private Vault",
    isHidden: true,
    allowNsfw: true,
    flagSecure: true,
    e2eEncryptedSync: true,
    pin: "998877",
  });

  // Hidden profile does not appear in normal visible switcher
  assert.equal(session.visibleProfiles.length, 2);
  assert.equal(session.registry.profiles.length, 3);

  // Unlocking hidden profile turns on privacy mode and uses isolated profile sync namespace
  const unlocked = session.unlockByPin("998877");
  assert.equal(unlocked.profileId, vaultId);
  assert.equal(privacyEnabled, true);
  assert.equal(session.activeSyncDevicesPrefix, `profiles/${vaultId}/devices`);

  // Backgrounding auto-locks back to default profile and clears privacy mode
  assert.equal(session.onAppBackground(), true);
  assert.equal(session.activeProfile.profileId, "default");
  assert.equal(privacyEnabled, false);

  // Second custom profile unlocks cleanly via its own PIN
  assert.equal(session.unlockByPin("1122").profileId, studyId);
});

test("MsyncSyncClient uploads single snapshot to root devices/ for default and encrypted .mse2 for private profile", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return { ok: true, status: 200 };
  };

  const client = new MsyncSyncClient({ bridge: createFakeBridge(), httpFetch: fakeFetch });

  const head = await client.pushSingleSnapshot({
    baseUrl: "https://dav.example.com/msync/",
    authHeader: "Basic abc",
    devicesPrefix: "profiles/prof_3/devices",
    deviceId: "dev-harmony-1",
    deviceName: "MatePad Pro",
    ops: [{ opId: "1", type: "CHAPTER_PROGRESS" }],
    headSeq: 5,
    e2eOptions: { secret: "998877", saltHex: "0102030405060708090a0b0c0d0e0f10" },
    nowMs: 1733300000000,
  });

  assert.equal(calls.length, 2);
  assert.equal(
    calls[0].url,
    "https://dav.example.com/msync/profiles/prof_3/devices/dev-harmony-1/snapshot-00000005.jsonl.gz.mse2",
  );
  assert.equal(
    calls[1].url,
    "https://dav.example.com/msync/profiles/prof_3/devices/dev-harmony-1/head.json",
  );
  assert.equal(head.snapshotFile, "snapshot-00000005.jsonl.gz.mse2");
});

test("SuwayomiProvider and KomgaProvider normalize search responses", async () => {
  const suwayomi = new SuwayomiProvider({
    baseUrl: "http://192.168.1.10:4567",
    httpFetch: async () => ({
      ok: true,
      json: async () => ({
        hasNextPage: true,
        mangaList: [{ id: 7, sourceId: 99, url: "/m/solo", title: "Solo Leveling", thumbnailUrl: "/t/7", genre: ["Action"] }],
      }),
    }),
  });
  const sRes = await suwayomi.searchManga(99, "solo");
  assert.equal(sRes.hasNextPage, true);
  assert.equal(sRes.items[0].thumbnailUrl, "http://192.168.1.10:4567/t/7");

  const komga = new KomgaProvider({
    baseUrl: "http://192.168.1.10:25600",
    httpFetch: async () => ({
      ok: true,
      json: async () => ({
        last: true,
        content: [
          {
            id: "ser-1",
            name: "Berserk",
            metadata: { title: "Berserk", genres: ["Seinen"], tags: ["Dark"] },
            booksMetadata: { authors: [{ name: "Kentaro Miura" }] },
          },
        ],
      }),
    }),
  });
  const kRes = await komga.searchSeries("berserk");
  assert.equal(kRes.hasNextPage, false);
  assert.equal(kRes.items[0].title, "Berserk");
  assert.equal(kRes.items[0].author, "Kentaro Miura");
});

test("SuwayomiProvider lists sources, chapters, and chapter page URLs with auth header", async () => {
  const seenUrls = [];
  const suwayomi = new SuwayomiProvider({
    baseUrl: "http://192.168.1.10:4567/",
    authHeader: "Basic dXNlcjpwYXNz",
    httpFetch: async (url, init) => {
      seenUrls.push({ url, auth: init.headers.Authorization });
      if (url.endsWith("/api/v1/source/list")) {
        return {
          ok: true,
          json: async () => [{ id: "101", displayName: "MangaDex (EN)", lang: "en", isNsfw: false }],
        };
      }
      if (url.includes("/api/v1/manga/7/chapters")) {
        return {
          ok: true,
          json: async () => [
            { index: 1, name: "Chapter 1", chapterNumber: 1, pageCount: 3, read: false, scanlator: "Flame" },
          ],
        };
      }
      if (url.endsWith("/api/v1/manga/7/chapter/1")) {
        return {
          ok: true,
          json: async () => ({ name: "Chapter 1", pageCount: 3 }),
        };
      }
      return { ok: false, status: 404 };
    },
  });

  const sources = await suwayomi.listSources();
  assert.equal(sources.length, 1);
  assert.equal(sources[0].id, "101");
  assert.equal(sources[0].name, "MangaDex (EN)");

  const chapters = await suwayomi.listChapters("7");
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].chapterIndex, 1);
  assert.equal(chapters[0].scanlator, "Flame");

  const pages = await suwayomi.listChapterPages("7", 1);
  assert.equal(pages.pageCount, 3);
  assert.deepEqual(pages.pageUrls, [
    "http://192.168.1.10:4567/api/v1/manga/7/chapter/1/page/0",
    "http://192.168.1.10:4567/api/v1/manga/7/chapter/1/page/1",
    "http://192.168.1.10:4567/api/v1/manga/7/chapter/1/page/2",
  ]);
  assert.ok(seenUrls.every((u) => u.auth === "Basic dXNlcjpwYXNz"));
});

test("KomgaProvider lists books and book page URLs", async () => {
  const komga = new KomgaProvider({
    baseUrl: "http://192.168.1.10:25600/",
    authHeader: "Basic a29tZ2E=",
    httpFetch: async (url) => {
      if (url.includes("/api/v1/series/ser-1/books")) {
        return {
          ok: true,
          json: async () => ({
            content: [
              {
                id: "book-1",
                name: "Vol 01",
                metadata: { title: "Volume 1", numberSort: 1 },
                media: { pagesCount: 2 },
                readProgress: { completed: true },
              },
            ],
          }),
        };
      }
      if (url.endsWith("/api/v1/books/book-1/pages")) {
        return {
          ok: true,
          json: async () => [{ number: 1 }, { number: 2 }],
        };
      }
      return { ok: false, status: 404 };
    },
  });

  const books = await komga.listBooks("ser-1");
  assert.equal(books.length, 1);
  assert.equal(books[0].bookId, "book-1");
  assert.equal(books[0].chapterNumber, 1);
  assert.equal(books[0].read, true);

  const pages = await komga.listBookPages("book-1");
  assert.equal(pages.pageCount, 2);
  assert.deepEqual(pages.pageUrls, [
    "http://192.168.1.10:25600/api/v1/books/book-1/pages/1",
    "http://192.168.1.10:25600/api/v1/books/book-1/pages/2",
  ]);
});

test("GlcOAuthPkceClient performs RFC 7636 PKCE S256, rejects CSRF state mismatch, rotates refresh tokens, and revokes", async () => {
  const { GlcOAuthPkceClient, computePkceS256Challenge } = await import("../src/index.mjs");
  const tokenCalls = [];
  const client = new GlcOAuthPkceClient({
    httpFetch: async (url, init) => {
      tokenCalls.push({ url, body: init.body });
      if (url.endsWith("/oauth/token") && init.body.includes("grant_type=authorization_code")) {
        return {
          ok: true,
          json: async () => ({
            access_token: "gld_access_1",
            refresh_token: "gld_refresh_1",
            expires_in: 1800,
          }),
        };
      }
      if (url.endsWith("/oauth/token") && init.body.includes("grant_type=refresh_token")) {
        return {
          ok: true,
          json: async () => ({
            access_token: "gld_access_2",
            refresh_token: "gld_refresh_2",
            expires_in: 1800,
          }),
        };
      }
      if (url.endsWith("/oauth/revoke")) {
        return { ok: true, status: 200 };
      }
      return { ok: false, status: 400 };
    },
  });

  const authReq = await client.createAuthorizationRequest({
    redirectUri: "https://glc-works.github.io/msync/apps/web/",
  });
  const parsedUrl = new URL(authReq.authorizeUrl);
  assert.equal(parsedUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(
    parsedUrl.searchParams.get("code_challenge"),
    await computePkceS256Challenge(authReq.codeVerifier),
  );

  // CSRF state mismatch MUST fail closed
  await assert.rejects(
    () =>
      client.exchangeAuthorizationCode({
        code: "auth-code-1",
        returnedState: "tampered-state",
        expectedState: authReq.state,
        codeVerifier: authReq.codeVerifier,
        redirectUri: authReq.redirectUri,
      }),
    /state mismatch/i,
  );

  const tokens = await client.exchangeAuthorizationCode({
    code: "auth-code-1",
    returnedState: authReq.state,
    expectedState: authReq.state,
    codeVerifier: authReq.codeVerifier,
    redirectUri: authReq.redirectUri,
  });
  assert.equal(tokens.accessToken, "gld_access_1");
  assert.equal(tokens.refreshToken, "gld_refresh_1");

  const rotated = await client.refreshTokens({ refreshToken: tokens.refreshToken });
  assert.equal(rotated.accessToken, "gld_access_2");
  assert.equal(rotated.refreshToken, "gld_refresh_2");

  const revoked = await client.revokeToken({ token: rotated.refreshToken });
  assert.equal(revoked, true);
  assert.equal(tokenCalls.length, 3);
});

test("readerPrefs resolves custom tap zones and computes night dim + tint overlay safely", async () => {
  const { resolveTapAction, computeReaderOverlayStyle, normalizeReaderPrefs } = await import(
    "../../../apps/web/src/readerPrefs.mjs"
  );

  assert.equal(resolveTapAction({ tapZone: "disabled", mode: "rtl", relX: 0.1, relY: 0.5 }), "none");
  assert.equal(resolveTapAction({ tapZone: "default", mode: "rtl", relX: 0.2, relY: 0.5 }), "next");
  assert.equal(resolveTapAction({ tapZone: "default", mode: "ltr", relX: 0.2, relY: 0.5 }), "prev");
  assert.equal(resolveTapAction({ tapZone: "edge", mode: "rtl", relX: 0.5, relY: 0.5 }), "none");
  assert.equal(resolveTapAction({ tapZone: "l_shaped", mode: "rtl", relX: 0.5, relY: 0.1 }), "prev");
  assert.equal(resolveTapAction({ tapZone: "l_shaped", mode: "rtl", relX: 0.5, relY: 0.9 }), "next");
  assert.equal(resolveTapAction({ tapZone: "kindle", mode: "rtl", relX: 0.1, relY: 0.5 }), "prev");
  assert.equal(resolveTapAction({ tapZone: "kindle", mode: "rtl", relX: 0.8, relY: 0.5 }), "next");

  const clamped = normalizeReaderPrefs({ dimPercent: 999, tint: "sepia", autoCropMargins: true });
  assert.equal(clamped.dimPercent, 75);
  const overlay = computeReaderOverlayStyle(clamped);
  assert.equal(overlay.visible, true);
  assert.equal(overlay.mixBlendMode, "multiply");
});

test("GlcOAuthPkceClient rejects insecure HTTP endpoints and expired PKCE state (>10m)", async () => {
  const { GlcOAuthPkceClient } = await import("../src/glcOAuth.mjs");

  assert.throws(
    () => new GlcOAuthPkceClient({ config: { tokenEndpoint: "http://account.glcode.id/oauth/token" } }),
    /must use https/i,
  );

  const client = new GlcOAuthPkceClient({
    httpFetch: async () => {
      throw new Error("Should not call network on expired state");
    },
  });
  await assert.rejects(
    () =>
      client.exchangeAuthorizationCode({
        code: "c1",
        returnedState: "s1",
        expectedState: "s1",
        codeVerifier: "v1",
        redirectUri: "https://glc-works.github.io/msync/",
        createdAtMs: Date.now() - 15 * 60 * 1000,
      }),
    /expired/i,
  );
});

test("GlcOAuthPkceClient pairs GLC Drive device via panel bridge and revokes device token", async () => {
  const { GlcOAuthPkceClient, DEFAULT_GLC_OAUTH_CONFIG } = await import("../src/glcOAuth.mjs");
  assert.equal(DEFAULT_GLC_OAUTH_CONFIG.clientId, "efd3f074-59f4-438c-baa0-c29c6ef71fcf");
  assert.equal(DEFAULT_GLC_OAUTH_CONFIG.scope, "openid email profile offline_access drive.app drive");

  const calls = [];
  const client = new GlcOAuthPkceClient({
    httpFetch: async (url, init) => {
      calls.push({ url, method: init?.method, body: init?.body, auth: init?.headers?.Authorization });
      if (url.endsWith("/api/drive/devices/oidc")) {
        const body = JSON.parse(init.body);
        if (!body.mailbox) {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              error: "mailbox_required",
              mailboxes: [{ address: "reader@glmail.id", is_primary: false }],
            }),
          };
        }
        return {
          ok: true,
          status: 201,
          json: async () => ({
            token: "gld_device_secret_1",
            username: "dev_reader@glmail.id",
            email: "reader@glmail.id",
            webdav_url: "https://drive.glcode.id/",
            scoped_path: body.name === "Scoped App" ? "/apps/mihon-sync-efd3f074" : null,
            sub: "sub_123",
          }),
        };
      }
      if (url.endsWith("/api/drive/devices/current") && init.method === "DELETE") {
        return { ok: true, status: 204 };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });

  const step1 = await client.pairDriveDevice({ accessToken: "oidc_tok", platform: "ios" });
  assert.equal(step1.status, "select_mailbox");
  assert.equal(step1.mailboxes[0].address, "reader@glmail.id");

  const step2 = await client.pairDriveDevice({
    accessToken: "oidc_tok",
    platform: "ios",
    mailbox: "reader@glmail.id",
  });
  assert.equal(step2.status, "connected");
  assert.equal(step2.token, "gld_device_secret_1");
  assert.equal(step2.username, "dev_reader@glmail.id");
  assert.equal(step2.syncBaseUrl, "https://drive.glcode.id/apps/mihon-sync-efd3f074");

  const stepScoped = await client.pairDriveDevice({
    accessToken: "oidc_tok",
    name: "Scoped App",
    platform: "ios",
    mailbox: "reader@glmail.id",
  });
  assert.equal(stepScoped.scopedPath, "/apps/mihon-sync-efd3f074");
  assert.equal(stepScoped.syncBaseUrl, "https://drive.glcode.id/apps/mihon-sync-efd3f074");

  const revoked = await client.revokeDriveDevice({ deviceToken: step2.token });
  assert.equal(revoked, true);
  assert.equal(calls.length, 4);

  const switchReq = await client.createAuthorizationRequest({
    redirectUri: "https://glc-works.github.io/msync/",
    prompt: "login",
  });
  assert.equal(new URL(switchReq.authorizeUrl).searchParams.get("prompt"), "login");
});

test("mergePortableReposAndStores resolves LWW upserts and deletes for portable repos, installed plugins, and Android extension stores", () => {
  const { portableRepos, portablePlugins, extensionStores } = mergePortableReposAndStores([
    {
      type: "PORTABLE_REPO_UPSERT",
      timestamp: 1000,
      portableRepoUrl: "https://plugins.example.org/index.json",
      portableRepoName: "Community Plugins",
      portableRepoSigningKey: "aa".repeat(32),
      portableInstalledPlugins: [
        {
          pluginId: "org.example.alpha",
          name: "Alpha Source",
          pluginUrl: "https://plugins.example.org/alpha.msync-src.json",
          sha256Hex: "11".repeat(32),
          isNsfw: false,
          updatedAtMs: 1100,
          deleted: false,
        },
        {
          pluginId: "org.example.removed",
          name: "Old Source",
          updatedAtMs: 1500,
          deleted: true,
        },
      ],
    },
    {
      type: "PORTABLE_REPO_DELETE",
      timestamp: 2000,
      portableRepoUrl: "https://old.example.org/index.json",
    },
    {
      type: "PORTABLE_REPO_UPSERT",
      timestamp: 1500,
      portableRepoUrl: "https://old.example.org/index.json",
      portableRepoName: "Stale Re-add",
      portableInstalledPlugins: [
        {
          pluginId: "org.example.removed",
          name: "Stale Re-install",
          pluginUrl: "https://old.example.org/old.msync-src.json",
          sha256Hex: "22".repeat(32),
          updatedAtMs: 1200,
          deleted: false,
        },
      ],
    },
    {
      type: "EXTENSION_STORE_UPSERT",
      timestamp: 1200,
      extensionStoreUrl: "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json",
      extensionStoreName: "Keiyoushi",
    },
  ]);

  assert.equal(portableRepos["https://plugins.example.org/index.json"].deleted, false);
  assert.equal(portableRepos["https://plugins.example.org/index.json"].name, "Community Plugins");
  assert.equal(portableRepos["https://plugins.example.org/index.json"].signingKeyHex, "aa".repeat(32));
  assert.equal(portableRepos["https://old.example.org/index.json"].deleted, true);
  assert.equal(portablePlugins["org.example.alpha"].deleted, false);
  assert.equal(portablePlugins["org.example.alpha"].sha256Hex, "11".repeat(32));
  assert.equal(portablePlugins["org.example.removed"].deleted, true);
  assert.equal(
    extensionStores["https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json"].name,
    "Keiyoushi",
  );
  assert.equal(
    extensionStores["https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json"].deleted,
    false,
  );
});

test("MsyncSyncClient preserves PORTABLE_REPO_*, portableInstalledPlugins, EXTENSION_STORE_*, categories, and history through real WASM + MSE2 round-trip", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const wasmDir = path.resolve(__dirname, "../../../apps/web/wasm");
  const wasmMod = await import(path.join(wasmDir, "msync_wasm.js"));
  const { createWasmBridge } = await import(path.resolve(__dirname, "../../../apps/web/src/wasmBridge.mjs"));

  await wasmMod.default({ module_or_path: fs.readFileSync(path.join(wasmDir, "msync_wasm_bg.wasm")) });
  const bridge = createWasmBridge(wasmMod);

  const storage = new Map();
  const httpFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    if (method === "MKCOL") return { ok: true, status: 201 };
    if (method === "PUT") {
      storage.set(url, init.body);
      return { ok: true, status: 201 };
    }
    if (method === "PROPFIND") {
      const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/MihonSync/devices/</D:href></D:response><D:response><D:href>/MihonSync/devices/android-1/</D:href></D:response></D:multistatus>`;
      return { ok: true, status: 207, text: async () => xml };
    }
    if (method === "GET") {
      if (!storage.has(url)) return { ok: false, status: 404 };
      const val = storage.get(url);
      if (typeof val === "string") {
        return { ok: true, status: 200, json: async () => JSON.parse(val), text: async () => val };
      }
      return { ok: true, status: 200, arrayBuffer: async () => val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength) };
    }
    return { ok: false, status: 405 };
  };

  const client = new MsyncSyncClient({ bridge, httpFetch });
  const e2eOptions = { secret: "roundtrip-passphrase", format: "mse2" };
  await client.pushSingleSnapshot({
    baseUrl: "https://drive.glcode.id/MihonSync",
    authHeader: "Basic dGVzdDp0b2s=",
    devicesPrefix: "devices",
    deviceId: "android-1",
    deviceName: "Pixel 9",
    headSeq: 1,
    e2eOptions,
    ops: [
      {
        opId: "cat-1",
        deviceId: "android-1",
        seq: 1,
        timestamp: 1000,
        type: "CATEGORY_UPSERT",
        categoryName: "Ongoing",
        categoryOrder: 0,
        categoryFlags: 0,
      },
      {
        opId: "fav-1",
        deviceId: "android-1",
        seq: 2,
        timestamp: 1100,
        type: "MANGA_FAVORITE",
        manga: { source: 12345, url: "/manga/frieren" },
        mangaMeta: { title: "Frieren", author: "Kanehito Yamada", status: 1 },
        favorite: true,
        favoriteAtMs: 1100,
      },
      {
        opId: "mcat-1",
        deviceId: "android-1",
        seq: 3,
        timestamp: 1200,
        type: "MANGA_CATEGORIES",
        manga: { source: 12345, url: "/manga/frieren" },
        categoryNames: ["Ongoing"],
      },
      {
        opId: "hist-1",
        deviceId: "android-1",
        seq: 4,
        timestamp: 1300,
        type: "HISTORY_UPSERT",
        manga: { source: 12345, url: "/manga/frieren" },
        chapter: { url: "/ch/120", name: "Chapter 120", chapterNumber: 120 },
        readAtMs: 1300,
        readDurationMs: 45000,
      },
      {
        opId: "prepo-1",
        deviceId: "android-1",
        seq: 5,
        timestamp: 1400,
        type: "PORTABLE_REPO_UPSERT",
        portableRepoUrl: "https://repo.example.org/index.json",
        portableRepoName: "Example Portable Repo",
        portableRepoSigningKey: "bb".repeat(32),
        portableInstalledPlugins: [
          {
            pluginId: "org.example.demo",
            name: "Demo Reader",
            pluginUrl: "https://repo.example.org/demo.msync-src.json",
            sha256Hex: "cc".repeat(32),
            isNsfw: false,
            updatedAtMs: 1450,
            deleted: false,
          },
        ],
      },
      {
        opId: "ext-1",
        deviceId: "android-1",
        seq: 6,
        timestamp: 1500,
        type: "EXTENSION_STORE_UPSERT",
        extensionStoreUrl: "https://keiyoushi.example.org/index.min.json",
        extensionStoreName: "Keiyoushi",
      },
    ],
  });

  const pulled = await client.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/MihonSync",
    authHeader: "Basic dGVzdDp0b2s=",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
    e2eOptions,
  });

  assert.equal(pulled.peersSynced.length, 1);
  assert.deepEqual(pulled.state.manga["12345|/manga/frieren"].categories, ["Ongoing"]);
  assert.ok(pulled.state.categories["Ongoing"]);
  assert.equal(pulled.state.history["12345|/manga/frieren|/ch/120"].readAtMs, 1300);
  assert.equal(pulled.portableRepos["https://repo.example.org/index.json"].name, "Example Portable Repo");
  assert.equal(pulled.portableRepos["https://repo.example.org/index.json"].signingKeyHex, "bb".repeat(32));
  assert.equal(pulled.portablePlugins["org.example.demo"].sha256Hex, "cc".repeat(32));
  assert.equal(pulled.portablePlugins["org.example.demo"].deleted, false);
  assert.equal(pulled.extensionStores["https://keiyoushi.example.org/index.min.json"].name, "Keiyoushi");
});

test("CORS Relay worker blocks SSRF targets, enforces Bearer auth, and handles /health and OPTIONS", async () => {
  const relayMod = await import("../../../deploy/cors-relay/worker.js");
  const { validateTargetUrl, default: worker } = relayMod;

  assert.equal(validateTargetUrl("https://cdn.example.org/page1.jpg").ok, true);
  assert.equal(validateTargetUrl("http://cdn.example.org/page1.jpg").ok, false);
  assert.equal(validateTargetUrl("https://localhost/secret").ok, false);
  assert.equal(validateTargetUrl("https://127.0.0.1/secret").ok, false);
  assert.equal(validateTargetUrl("https://10.0.0.5/internal").ok, false);
  assert.equal(validateTargetUrl("https://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateTargetUrl("https://[fc00::1]/internal").ok, false);
  assert.equal(validateTargetUrl("https://user:pass@cdn.example.org/p.jpg").ok, false);

  const preflight = await worker.fetch(new Request("https://relay.example.workers.dev/", { method: "OPTIONS" }), {});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "https://app.komikumo.com");

  const wildcardPreflight = await worker.fetch(
    new Request("https://relay.example.workers.dev/", { method: "OPTIONS" }),
    { ALLOWED_ORIGINS: "*" },
  );
  assert.equal(wildcardPreflight.headers.get("Access-Control-Allow-Origin"), "*");

  const healthOk = await worker.fetch(
    new Request("https://relay.example.workers.dev/health", {
      headers: { Authorization: "Bearer s3cr3t" },
    }),
    { RELAY_SECRET: "s3cr3t" },
  );
  assert.equal(healthOk.status, 200);
  const healthJson = await healthOk.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.authRequired, true);
  assert.equal(healthJson.authVerified, true);

  const healthBad = await worker.fetch(
    new Request("https://relay.example.workers.dev/health", {
      headers: { Authorization: "Bearer wrong" },
    }),
    { RELAY_SECRET: "s3cr3t" },
  );
  assert.equal(healthBad.status, 401);

  const unauthProxy = await worker.fetch(
    new Request("https://relay.example.workers.dev/?url=https%3A%2F%2Fcdn.example.org%2Fp.jpg"),
    { RELAY_SECRET: "s3cr3t" },
  );
  assert.equal(unauthProxy.status, 401);

  const blockedSsrf = await worker.fetch(
    new Request("https://relay.example.workers.dev/?url=https%3A%2F%2F169.254.169.254%2Flatest", {
      headers: { Authorization: "Bearer s3cr3t" },
    }),
    { RELAY_SECRET: "s3cr3t" },
  );
  assert.equal(blockedSsrf.status, 400);
});

test("createRelayAwareHttpFetch routes external HTTPS via relay and bypasses GLC, localhost, and Tauri", async () => {
  const { createRelayAwareHttpFetch } = await import("../../../apps/web/src/modules/runtime.mjs");
  const calls = [];
  const baseFetch = async (url, init = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };

  const wrapped = createRelayAwareHttpFetch({
    baseFetch,
    relayConfig: { enabled: true, url: "https://my-relay.workers.dev/", token: "tok-123" },
    isNativeTauri: false,
  });

  await wrapped("https://cdn.comics.example/ch1/01.jpg", {
    method: "GET",
    headers: { Referer: "https://comics.example/read/1" },
  });
  await wrapped("https://drive.glcode.id/MihonSync/devices/", { method: "GET" });
  await wrapped("https://localhost:4567/api/v1/source/list", { method: "GET" });

  assert.equal(calls.length, 3);
  assert.equal(
    calls[0].url,
    "https://my-relay.workers.dev/?url=https%3A%2F%2Fcdn.comics.example%2Fch1%2F01.jpg",
  );
  assert.equal(calls[0].init.headers.Authorization, "Bearer tok-123");
  assert.deepEqual(JSON.parse(calls[0].init.headers["X-MSync-Target-Headers"]), {
    Referer: "https://comics.example/read/1",
  });
  // First-party GLC Drive and localhost must NEVER be routed through third-party relay
  assert.equal(calls[1].url, "https://drive.glcode.id/MihonSync/devices/");
  assert.equal(calls[2].url, "https://localhost:4567/api/v1/source/list");

  const tauriFetch = createRelayAwareHttpFetch({
    baseFetch,
    relayConfig: { enabled: true, url: "https://my-relay.workers.dev", token: "tok-123" },
    isNativeTauri: true,
  });
  assert.equal(tauriFetch, baseFetch);
});

test("MsyncSyncClient syncs TRACK_UPSERT/TRACK_DELETE, non-secret webProviderConfig, and skips unchanged peers via knownPeerHeads", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const wasmDir = path.resolve(__dirname, "../../../apps/web/wasm");
  const wasmMod = await import(path.join(wasmDir, "msync_wasm.js"));
  const { createWasmBridge } = await import(path.resolve(__dirname, "../../../apps/web/src/wasmBridge.mjs"));
  await wasmMod.default({ module_or_path: fs.readFileSync(path.join(wasmDir, "msync_wasm_bg.wasm")) });
  const bridge = createWasmBridge(wasmMod);

  const storage = new Map();
  let snapshotGetCount = 0;

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    if (method === "PUT") {
      const body = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body || ""));
      storage.set(url, body);
      return { ok: true, status: 201, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    }
    if (method === "PROPFIND") {
      const devices = new Set();
      for (const k of storage.keys()) {
        const m = k.match(/\/devices\/([^/]+)\//);
        if (m) devices.add(m[1]);
      }
      const xml = `<d:multistatus xmlns:d="DAV:">${[...devices]
        .map((d) => `<d:response><d:href>/MihonSync/devices/${d}/</d:href></d:response>`)
        .join("")}</d:multistatus>`;
      return { ok: true, status: 207, text: async () => xml };
    }
    if (method === "GET") {
      if (url.includes("snapshot")) snapshotGetCount += 1;
      const bytes = storage.get(url);
      if (!bytes) return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
      return {
        ok: true,
        status: 200,
        text: async () => new TextDecoder().decode(bytes),
        json: async () => JSON.parse(new TextDecoder().decode(bytes)),
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      };
    }
    return { ok: false, status: 405 };
  };

  const client = new MsyncSyncClient({ bridge, httpFetch: mockFetch });
  await client.pushSingleSnapshot({
    baseUrl: "https://drive.glcode.id/MihonSync",
    authHeader: "Basic dGVzdDp0b2s=",
    devicesPrefix: "devices",
    deviceId: "android-2",
    deviceName: "Pixel 9",
    headSeq: 1,
    webProviderConfig: {
      type: "suwayomi",
      baseUrl: "https://suwayomi.home.example",
      sourceId: "42",
      corsRelayUrl: "https://relay.example.workers.dev",
      corsRelayEnabled: true,
      updatedAtMs: 5000,
    },
    ops: [
      {
        opId: "m-1",
        deviceId: "android-2",
        seq: 1,
        timestamp: 2000,
        type: "MANGA_FAVORITE",
        manga: { source: 777, url: "/manga/dandadan" },
        mangaMeta: { title: "Dandadan" },
        favorite: true,
        favoriteAtMs: 2000,
      },
      {
        opId: "tr-1",
        deviceId: "android-2",
        seq: 2,
        timestamp: 2100,
        type: "TRACK_UPSERT",
        manga: { source: 777, url: "/manga/dandadan" },
        track: {
          trackerId: 2,
          remoteId: 135496,
          title: "Dandadan",
          lastChapterRead: 165,
          totalChapters: 0,
          status: 1,
          score: 9,
          remoteUrl: "https://anilist.co/manga/135496",
        },
      },
      {
        opId: "tr-2",
        deviceId: "android-2",
        seq: 3,
        timestamp: 2200,
        type: "TRACK_UPSERT",
        manga: { source: 777, url: "/manga/dandadan" },
        track: {
          trackerId: 1,
          remoteId: 135496,
          title: "Dandadan",
          lastChapterRead: 160,
          totalChapters: 0,
          status: 1,
          score: 8,
          remoteUrl: "https://myanimelist.net/manga/135496",
        },
      },
      {
        opId: "tr-3",
        deviceId: "android-2",
        seq: 4,
        timestamp: 2300,
        type: "TRACK_DELETE",
        manga: { source: 777, url: "/manga/dandadan" },
        track: { trackerId: 1 },
      },
    ],
  });

  // First pull fetches snapshot
  const first = await client.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/MihonSync",
    authHeader: "Basic dGVzdDp0b2s=",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
  });
  assert.equal(snapshotGetCount, 1);
  assert.equal(first.changedPeers, 1);
  assert.equal(first.tracks["777|/manga/dandadan|2"].lastChapterRead, 165);
  assert.equal(first.tracks["777|/manga/dandadan|2"].score, 9);
  assert.equal(first.tracks["777|/manga/dandadan|2"].deleted, false);
  assert.equal(first.tracks["777|/manga/dandadan|1"].deleted, true);
  assert.equal(first.webProviderConfig.baseUrl, "https://suwayomi.home.example");
  assert.equal(first.webProviderConfig.corsRelayUrl, "https://relay.example.workers.dev");

  // Second incremental pull with knownPeerHeads MUST skip snapshot GET!
  const second = await client.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/MihonSync",
    authHeader: "Basic dGVzdDp0b2s=",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
    knownPeerHeads: first.peerHeads,
  });
  assert.equal(snapshotGetCount, 1);
  assert.equal(second.changedPeers, 0);
  assert.equal(second.peersSynced[0].unchanged, true);
});

test("detectDeviceDownloadRecommendation identifies Android, iOS/iPadOS, Windows, macOS, Linux, and Tauri native", async () => {
  const {
    detectDeviceDownloadRecommendation,
    isLikelyBrowserCorsOrNetworkError,
  } = await import("../../../apps/web/src/modules/runtime.mjs");

  const android = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
    isNativeTauri: false,
  });
  assert.equal(android.os, "android");
  assert.equal(android.hasNativeApp, true);
  assert.match(android.ctaLabel, /Android/);

  const ipad = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    platform: "MacIntel",
    maxTouchPoints: 5,
    isNativeTauri: false,
  });
  assert.equal(ipad.os, "ios");
  assert.equal(ipad.hasNativeApp, false);

  const mac = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6)",
    platform: "MacIntel",
    maxTouchPoints: 0,
    isNativeTauri: false,
  });
  assert.equal(mac.os, "macos");
  assert.match(mac.ctaLabel, /macOS/);

  const win = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    platform: "Win32",
    isNativeTauri: false,
  });
  assert.equal(win.os, "windows");
  assert.match(win.ctaLabel, /Windows/);

  const linux = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    platform: "Linux x86_64",
    isNativeTauri: false,
  });
  assert.equal(linux.os, "linux");
  assert.match(linux.ctaLabel, /Linux/);

  const nativeDesktop = detectDeviceDownloadRecommendation({ isNativeTauri: true });
  assert.equal(nativeDesktop.isNativeApp, true);

  assert.equal(isLikelyBrowserCorsOrNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isLikelyBrowserCorsOrNetworkError(new Error("HTTP 403 Forbidden")), true);
  assert.equal(isLikelyBrowserCorsOrNetworkError(new Error("Invalid JSON manifest")), false);
});

test("i18n provides complete EN/ID key parity and covers every data-i18n attribute in apps/web/index.html", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const {
    TRANSLATIONS,
    detectDefaultLanguage,
    normalizeLanguage,
    t,
  } = await import("../../../apps/web/src/i18n.mjs");

  assert.equal(detectDefaultLanguage("id-ID"), "id");
  assert.equal(detectDefaultLanguage("in-ID"), "id");
  assert.equal(detectDefaultLanguage("en-US"), "en");
  assert.equal(detectDefaultLanguage(""), "en");
  assert.equal(normalizeLanguage("id"), "id");
  assert.equal(normalizeLanguage("fr"), "en");
  assert.equal(t("navLibrary", "id"), "Koleksi");
  assert.equal(t("navLibrary", "en"), "Library");
  assert.equal(t("unknownKey", "id"), "unknownKey");

  const enKeys = Object.keys(TRANSLATIONS.en).sort();
  const idKeys = Object.keys(TRANSLATIONS.id).sort();
  assert.deepEqual(idKeys, enKeys, "TRANSLATIONS.id and TRANSLATIONS.en must have identical keys");

  const html = readFileSync(resolve(process.cwd(), "apps/web/index.html"), "utf8");
  const attrRe = /data-i18n(?:-placeholder)?="([^"]+)"/g;
  const usedKeys = new Set();
  for (const match of html.matchAll(attrRe)) {
    usedKeys.add(match[1]);
  }
  assert.ok(usedKeys.size >= 30, "expected data-i18n attributes in apps/web/index.html");
  for (const key of usedKeys) {
    assert.ok(key in TRANSLATIONS.en, `missing EN translation for data-i18n="${key}"`);
    assert.ok(key in TRANSLATIONS.id, `missing ID translation for data-i18n="${key}"`);
  }
});

test("detectDeviceDownloadRecommendation recognizes native Android runtime and assembleAndroidAssets bundles web+WASM cleanly", async () => {
  const { existsSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { detectDeviceDownloadRecommendation } = await import("../../../apps/web/src/modules/runtime.mjs");
  const { assembleAndroidAssets } = await import("../../../scripts/assemble-android-assets.mjs");

  const nativeAndroid = detectDeviceDownloadRecommendation({
    userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
    isNativeAndroid: true,
    isNativeTauri: false,
  });
  assert.equal(nativeAndroid.os, "android");
  assert.equal(nativeAndroid.isNativeApp, true);
  assert.equal(nativeAndroid.appName, "Komikumo Exp");

  const outDir = join(tmpdir(), `msync-android-assets-test-${Date.now()}`);
  try {
    assembleAndroidAssets(outDir);
    assert.equal(existsSync(join(outDir, "index.html")), true);
    assert.equal(existsSync(join(outDir, "favicon.svg")), true);
    assert.equal(existsSync(join(outDir, "brand/komikumo-latin-horizontal-reverse.svg")), true);
    assert.equal(existsSync(join(outDir, "brand/kumo-wave.svg")), true);
    assert.equal(existsSync(join(outDir, "brand/kumo-reading.svg")), true);
    assert.equal(existsSync(join(outDir, "src/app.mjs")), true);
    assert.equal(existsSync(join(outDir, "wasm/msync_wasm_bg.wasm")), true);
    assert.equal(existsSync(join(outDir, "packages/core-ts/src/index.mjs")), true);
    assert.equal(existsSync(join(outDir, "_redirects")), false);
    assert.equal(existsSync(join(outDir, "_headers")), false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("downloadManager helpers build stable CBZ filenames and readerPrefs normalizes volumeKeysTurnPages", async () => {
  const { buildOfflineChapterFileName, guessExtensionFromContentType } = await import(
    "../../../apps/web/src/modules/downloadManager.mjs"
  );
  const { normalizeReaderPrefs } = await import("../../../apps/web/src/readerPrefs.mjs");

  const f1 = buildOfflineChapterFileName("Solo Leveling!", { id: "ch-12", name: "Chapter 12", chapterNumber: 12 });
  const f2 = buildOfflineChapterFileName("Solo Leveling!", { id: "ch-12", name: "Chapter 12", chapterNumber: 12 });
  const f3 = buildOfflineChapterFileName("Solo Leveling!", { id: "ch-13", name: "Chapter 13", chapterNumber: 13 });
  assert.equal(f1, f2);
  assert.notEqual(f1, f3);
  assert.match(f1, /^solo-leveling__ch-12__[a-z0-9]+\.cbz$/);

  assert.equal(guessExtensionFromContentType("image/webp", "https://cdn.example.com/1"), "webp");
  assert.equal(guessExtensionFromContentType("application/octet-stream", "https://cdn.example.com/p.png?sig=1"), "png");
  assert.equal(guessExtensionFromContentType("", "https://cdn.example.com/img"), "jpg");

  assert.equal(normalizeReaderPrefs({}).volumeKeysTurnPages, false);
  assert.equal(normalizeReaderPrefs({ volumeKeysTurnPages: true }).volumeKeysTurnPages, true);
});

test("socialManager buildWorkResolvePayload matches msync-cloud WorkResolveRequest schema", async () => {
  const {
    buildChapterSyncPayload,
    buildWorkResolvePayload,
    isPublicIndexableWork,
    normalizeFingerprintText,
  } = await import("../../../apps/web/src/modules/socialManager.mjs");

  assert.equal(normalizeFingerprintText("Solo Leveling: Arise!"), "solo leveling arise");
  const payload = buildWorkResolvePayload({
    canonicalTitle: "Solo Leveling",
    author: "Chugong",
    synopsis: "An E-rank hunter awakens a hidden system.",
    status: "Completed",
    releaseYear: 2018,
    externalIds: { mal: 121496, anilist: "105398", mangadex: "32d76d19-8a05-4db0-9fc2-e0b0648fe9d0" },
    canonicalTags: ["action", "fantasy"],
  });
  assert.equal(payload.title, "Solo Leveling");
  assert.equal(payload.author, "Chugong");
  assert.equal(payload.synopsis, "An E-rank hunter awakens a hidden system.");
  assert.equal(payload.status, "completed");
  assert.equal(payload.releaseYear, 2018);
  assert.equal(payload.fingerprint.normalizedTitle, "solo leveling");
  assert.equal(payload.fingerprint.normalizedAuthor, "chugong");
  assert.equal(payload.fingerprint.externalIds.mal, 121496);
  assert.equal(payload.fingerprint.externalIds.anilist, 105398);
  assert.equal(payload.fingerprint.externalIds.mangadex, "32d76d19-8a05-4db0-9fc2-e0b0648fe9d0");
  assert.deepEqual(payload.fingerprint.canonicalTags, ["action", "fantasy"]);

  // Private Vault, Stealth profile, untitled, and NSFW works must never be indexed publicly
  assert.equal(isPublicIndexableWork({ canonicalTitle: "Public", canonicalTags: ["action"] }, { isVault: false, isStealth: false }), true);
  assert.equal(isPublicIndexableWork({ canonicalTitle: "Secret", canonicalTags: ["action"] }, { isVault: true }), false);
  assert.equal(isPublicIndexableWork({ canonicalTitle: "Stealth Work", canonicalTags: ["action"] }, { isStealth: true }), false);
  assert.equal(isPublicIndexableWork({ canonicalTitle: "Untitled", canonicalTags: ["action"] }, { isStealth: false }), false);
  assert.equal(isPublicIndexableWork({ canonicalTitle: "Adult", canonicalTags: ["NSFW"] }, { isVault: false }), false);

  // Chapter sync payload strips URLs and cleans redundant chapter prefixes
  const chs = buildChapterSyncPayload([
    { chapterNumber: 1, volume: 1, name: "Ch. 1 - The Weakest Hunter", url: "https://pirate.example/1", dateUpload: 1605916800 },
    { chapterNumber: 1, name: "", url: "https://pirate.example/dup" },
    { chapterNumber: 204.5, title: "Epilogue", publishedAtMs: 1742083200000 },
  ]);
  assert.equal(chs.length, 2);
  assert.equal(chs[0].chapterNumber, 1);
  assert.equal(chs[0].volumeNumber, 1);
  assert.equal(chs[0].chapterTitle, "The Weakest Hunter");
  assert.equal(chs[0].publishedAtMs, 1605916800000);
  assert.equal("url" in chs[0], false);
  assert.equal(chs[1].chapterNumber, 204.5);
  assert.equal(chs[1].chapterTitle, "Epilogue");
});

test("socialManager buildBatchContributeItems filters NSFW/Stealth, extracts progress chapters, and skips unchanged digests", async () => {
  const { buildBatchContributeItems } = await import("../../../apps/web/src/modules/socialManager.mjs");

  const works = [
    {
      workId: "w_1",
      canonicalTitle: "Omniscient Reader",
      author: "singNsong",
      canonicalTags: ["manhwa", "action"],
      sourceBindings: [{ sourceId: 1, url: "/series/orv" }],
    },
    {
      workId: "w_nsfw",
      canonicalTitle: "Secret Adult Manga",
      canonicalTags: ["hentai"],
      isNsfw: true,
    },
  ];
  const progressMap = {
    "ch_1": { workId: "w_1", chapterNumber: 1, chapterName: "Chapter 1 - Prologue", read: true },
    "ch_2": { workId: "w_1", chapterNumber: 2, chapterName: "Ch. 2: Three Ways to Survive", read: false },
  };

  // Stealth profile yields zero items
  assert.equal(buildBatchContributeItems(works, progressMap, { isStealth: true }, {}).length, 0);

  // Standard profile extracts only public work + its progress chapters
  const first = buildBatchContributeItems(works, progressMap, { isStealth: false }, {});
  assert.equal(first.length, 1);
  assert.equal(first[0].item.title, "Omniscient Reader");
  assert.equal(first[0].item.chapters.length, 2);
  assert.equal(first[0].item.chapters[0].chapterNumber, 2);
  assert.equal(first[0].item.chapters[0].chapterTitle, "Three Ways to Survive");

  // Re-running with stored digest skips already contributed work
  const sent = { [first[0].key]: first[0].digest };
  assert.equal(buildBatchContributeItems(works, progressMap, { isStealth: false }, sent).length, 0);

  // Adding a new chapter changes the digest so the update is queued
  const updatedProgress = {
    ...progressMap,
    "ch_3": { workId: "w_1", chapterNumber: 3, chapterName: "Ch. 3 - Contract", read: false },
  };
  const second = buildBatchContributeItems(works, updatedProgress, { isStealth: false }, sent);
  assert.equal(second.length, 1);
  assert.equal(second[0].item.chapters.length, 3);
});

test("socialManager applyCloudNormalizationToLibrary enriches SOURCE_RAW, preserves USER_OVERRIDE, and isolates NSFW", async () => {
  const { applyCloudNormalizationToLibrary } = await import("../../../apps/web/src/modules/socialManager.mjs");

  const works = [
    {
      workId: "w_raw",
      canonicalTitle: "Solo Leveling",
      canonicalTags: ["action"],
      provenance: "SOURCE_RAW",
    },
    {
      workId: "w_override",
      canonicalTitle: "Omniscient Reader",
      author: "Custom Author",
      synopsis: "My custom note",
      provenance: "USER_OVERRIDE",
    },
    {
      workId: "w_nsfw",
      canonicalTitle: "Adult Title",
      isNsfw: true,
      provenance: "SOURCE_RAW",
    },
  ];
  const summaries = [
    {
      workId: "wrk_solo",
      canonicalTitle: "Solo Leveling",
      author: "Chugong",
      synopsis: "Weakest hunter awakens.",
      status: "completed",
      releaseYear: 2018,
      coverUrl: "https://cdn.example/solo.webp",
      tags: ["action", "fantasy", "manhwa"],
      externalIds: { anilist: 105398, mal: 121496 },
    },
    {
      workId: "wrk_orv",
      canonicalTitle: "Omniscient Reader",
      author: "singNsong",
      synopsis: "Server synopsis",
      externalIds: { anilist: 119257 },
    },
    {
      workId: "wrk_adult",
      canonicalTitle: "Adult Title",
      author: "Someone",
    },
  ];

  const { works: out, enrichedCount } = applyCloudNormalizationToLibrary(works, summaries, { isStealth: false });
  assert.equal(enrichedCount, 2);

  // SOURCE_RAW work receives full enrichment + cloudWorkId + externalIds
  assert.equal(out[0].cloudWorkId, "wrk_solo");
  assert.equal(out[0].author, "Chugong");
  assert.equal(out[0].synopsis, "Weakest hunter awakens.");
  assert.equal(out[0].publicationStatus, "completed");
  assert.equal(out[0].releaseYear, 2018);
  assert.equal(out[0].coverUrl, "https://cdn.example/solo.webp");
  assert.deepEqual(out[0].canonicalTags, ["action", "fantasy", "manhwa"]);
  assert.equal(out[0].externalIds.anilist, 105398);
  assert.equal(out[0].provenance, "CATALOG_ENRICHED");

  // USER_OVERRIDE preserves custom author & synopsis while attaching cloudWorkId & externalIds
  assert.equal(out[1].cloudWorkId, "wrk_orv");
  assert.equal(out[1].author, "Custom Author");
  assert.equal(out[1].synopsis, "My custom note");
  assert.equal(out[1].externalIds.anilist, 119257);
  assert.equal(out[1].provenance, "USER_OVERRIDE");

  // NSFW work stays untouched
  assert.equal(out[2].cloudWorkId, undefined);
  assert.equal(out[2].author, undefined);
});

test("creatorsManager builds msync_creator work bindings and resolves media URLs", async () => {
  const { buildWorkFromCreatorSeries, resolveCreatorAssetUrl } = await import(
    "../../../apps/web/src/modules/creatorsManager.mjs"
  );
  const { getOnlineProviderBinding } = await import(
    "../../../apps/web/src/modules/runtime.mjs"
  );

  assert.equal(
    resolveCreatorAssetUrl("/v1/creators/media/ast_123", "https://msync-api.glcode.id/"),
    "https://msync-api.glcode.id/v1/creators/media/ast_123",
  );
  const work = buildWorkFromCreatorSeries({
    seriesId: "crs_abc",
    slug: "pendekar-langit-12ab",
    workId: "wrk_999",
    authorHandle: "komikus_id",
    title: "Pendekar Langit",
    coverUrl: "/v1/creators/media/ast_123",
    tags: ["action", "fantasy"],
  });
  assert.equal(work.workId, "wrk_999");
  assert.equal(work.author, "@komikus_id");
  assert.equal(work.coverUrl, "https://api.komikumo.com/v1/creators/media/ast_123");
  const binding = getOnlineProviderBinding(work);
  assert.equal(binding?.provider, "msync_creator");
  assert.equal(binding?.slug, "pendekar-langit-12ab");
});

test("SourcePluginClient host-scoped local auth attaches credentials strictly to allowed HTTPS hosts", async () => {
  const {
    extractSafePluginAuthConfig,
    isHostAllowedForPluginAuth,
    buildPluginAuthHeaders,
    wrapFetchWithPluginAuth,
  } = await import("../src/index.mjs");

  const cfg = extractSafePluginAuthConfig(
    {
      manifest: {
        allowedHosts: ["reader.example.org"],
        auth: {
          type: "bearer_token",
          loginUrl: "https://reader.example.org/login",
          headerName: "X-Api-Key",
        },
      },
    },
    { allowedHosts: ["reader.example.org"] },
  );
  assert.equal(cfg.type, "bearer_token");
  assert.equal(cfg.loginUrl, "https://reader.example.org/login");
  assert.equal(cfg.headerName, "X-Api-Key");

  // Rejects off-host or non-HTTPS loginUrl
  const badCfg = extractSafePluginAuthConfig(
    {
      manifest: {
        auth: { type: "webview_cookie", loginUrl: "https://evil.other.org/phish" },
      },
    },
    { allowedHosts: ["reader.example.org"] },
  );
  assert.equal(badCfg.loginUrl, undefined);

  assert.equal(isHostAllowedForPluginAuth("https://api.reader.example.org/v1", ["reader.example.org"]), true);
  assert.equal(isHostAllowedForPluginAuth("http://reader.example.org/v1", ["reader.example.org"]), false);
  assert.equal(isHostAllowedForPluginAuth("https://msync-api.glcode.id/v1/works", ["reader.example.org"]), false);

  assert.deepEqual(
    buildPluginAuthHeaders({ type: "bearer_token", token: "secret123" }, cfg),
    { "X-Api-Key": "secret123" },
  );
  assert.deepEqual(
    buildPluginAuthHeaders({ type: "webview_cookie", cookie: "sid=abc" }),
    { Cookie: "sid=abc" },
  );

  const seen = [];
  const wrapped = wrapFetchWithPluginAuth(
    async (url, init) => {
      seen.push({ url, headers: init?.headers || {} });
      return { ok: true };
    },
    {
      allowedHosts: ["reader.example.org"],
      authEntry: { type: "webview_cookie", cookie: "sid=vip_session" },
    },
  );

  await wrapped("https://reader.example.org/chapter/1", { headers: { Accept: "text/html" } });
  await wrapped("https://evil.example.net/steal", { headers: { Accept: "text/html" } });
  assert.equal(seen[0].headers.Cookie, "sid=vip_session");
  assert.equal(seen[1].headers.Cookie, undefined);
});

test("MsyncSyncClient extracts only unseen delta opFiles, pushes delta ops, and cleans up old snapshots", async () => {
  const { MsyncSyncClient } = await import("../src/index.mjs");
  const requests = [];
  const fakeBridge = {
    encodeSyncOpsGzipBase64: (jsonStr) => JSON.stringify({ ok: true, data: Buffer.from(jsonStr).toString("base64") }),
  };
  const fakeFetch = async (url, init = {}) => {
    requests.push({ method: init.method || "GET", url });
    return { ok: true, status: 204 };
  };
  const client = new MsyncSyncClient({ bridge: fakeBridge, httpFetch: fakeFetch });

  // Incremental delta extraction skips snapshotFile and already-seen opFiles
  const head = {
    headSeq: 125,
    snapshotSeq: 100,
    snapshotFile: "snapshot-00000100.jsonl.gz",
    opFiles: [
      { file: "ops/00000101-00000110.jsonl.gz", startSeq: 101, endSeq: 110, count: 10 },
      { file: "ops/00000111-00000125.jsonl.gz", startSeq: 111, endSeq: 125, count: 15 },
    ],
  };
  assert.deepEqual(client._extractHeadFiles(head, null), [
    "snapshot-00000100.jsonl.gz",
    "ops/00000101-00000110.jsonl.gz",
    "ops/00000111-00000125.jsonl.gz",
  ]);
  assert.deepEqual(client._extractHeadFiles(head, { headSeq: 110 }), [
    "ops/00000111-00000125.jsonl.gz",
  ]);
  assert.deepEqual(client._extractHeadFiles(head, { headSeq: 90 }), [
    "snapshot-00000100.jsonl.gz",
    "ops/00000101-00000110.jsonl.gz",
    "ops/00000111-00000125.jsonl.gz",
  ]);

  // pushDeltaOps uploads tiny ops/ file and preserves existing snapshotFile
  const deltaHead = await client.pushDeltaOps({
    baseUrl: "https://dav.example.com/apps/msync",
    authHeader: "Basic abc",
    devicesPrefix: "devices",
    deviceId: "web-1",
    deviceName: "MSync Web PWA",
    ops: [{ opId: "o1", type: "CHAPTER_PROGRESS", seq: 101 }],
    startSeq: 101,
    endSeq: 101,
    snapshotSeq: 100,
    snapshotFile: "snapshot-00000100.jsonl.gz",
    existingOpFiles: [],
  });
  assert.equal(deltaHead.snapshotFile, "snapshot-00000100.jsonl.gz");
  assert.equal(deltaHead.headSeq, 101);
  assert.equal(deltaHead.opFiles.length, 1);
  assert.equal(deltaHead.opFiles[0].file, "ops/00000101-00000101.jsonl.gz");

  // pushSingleSnapshot deletes previousSnapshotFile and obsoleteOpFiles
  requests.length = 0;
  await client.pushSingleSnapshot({
    baseUrl: "https://dav.example.com/apps/msync",
    authHeader: "Basic abc",
    devicesPrefix: "devices",
    deviceId: "web-1",
    deviceName: "MSync Web PWA",
    ops: [{ opId: "o2", type: "CHAPTER_PROGRESS", seq: 102 }],
    headSeq: 102,
    previousSnapshotFile: "snapshot-00000100.jsonl.gz",
    obsoleteOpFiles: [{ file: "ops/00000101-00000101.jsonl.gz" }],
  });
  const deletes = requests.filter((r) => r.method === "DELETE").map((r) => r.url);
  assert.equal(deletes.length, 2);
  assert.ok(deletes.some((u) => u.endsWith("/snapshot-00000100.jsonl.gz")));
  assert.ok(deletes.some((u) => u.endsWith("/ops/00000101-00000101.jsonl.gz")));
});

test("socialManager emits opaque non-URL source signals, trims check-first payloads, and normalizes via aliases", async () => {
  const {
    buildOpaqueSourceSignals,
    trimBatchItemForCatalogCheck,
    applyCloudNormalizationToLibrary,
  } = await import("../../../apps/web/src/modules/socialManager.mjs");

  const signals = buildOpaqueSourceSignals(
    {
      sourceBindings: [
        { sourceId: 987654321, lang: "en" },
        { pluginId: "mangadex", lang: "id" },
        { sourceId: "https://pirate.invalid/manga/solo", lang: "en" },
        { sourceId: "local_cbz", lang: "en" },
      ],
    },
    [{ chapterNumber: 12 }, { chapterNumber: 45.5 }],
  );
  assert.deepEqual(
    signals.map((s) => s.sourceKey),
    ["mihon:987654321", "msync:mangadex"],
  );
  assert.equal(signals[0].latestChapter, 45.5);

  const fullItem = {
    title: "Solo Leveling",
    author: "Chugong",
    synopsis: "E-rank hunter.",
    coverUrl: "https://cdn.example/solo.jpg",
    chapters: [
      { chapterNumber: 1, chapterTitle: "Ch 1" },
      { chapterNumber: 2, chapterTitle: "Ch 2" },
      { chapterNumber: 3, chapterTitle: "Ch 3" },
    ],
    trackerListings: [{ tracker: "anilist", remoteId: "105398", listedTitle: "Solo Leveling" }],
    sourceSignals: signals,
  };

  // Existing work with newer chapter: sends delta chapter only and strips synopsis/cover
  const delta = trimBatchItemForCatalogCheck(
    fullItem,
    { exists: true, needsMetadata: false, needsChapters: true, serverLatestChapter: 2, serverChapterCount: 2 },
    false,
  );
  assert.equal(delta.synopsis, null);
  assert.equal(delta.coverUrl, null);
  assert.deepEqual(delta.chapters.map((c) => c.chapterNumber), [3]);

  // Existing up-to-date work already contributed before: skipped completely
  const skipped = trimBatchItemForCatalogCheck(
    fullItem,
    { exists: true, needsMetadata: false, needsChapters: false, serverLatestChapter: 3, serverChapterCount: 3 },
    false,
  );
  assert.equal(skipped, null);

  // Alias matching in applyCloudNormalizationToLibrary enriches localized titles
  const { works: normalized, enrichedCount } = applyCloudNormalizationToLibrary(
    [{ id: "w1", title: "Ore dake Level Up na Ken", canonicalTags: [] }],
    [
      {
        workId: "wrk_solo",
        canonicalTitle: "Solo Leveling",
        aliases: ["Ore dake Level Up na Ken", "나 혼자만 레벨업"],
        author: "Chugong",
        externalIds: { anilist: 105398, mal: 121496 },
        tags: ["action", "fantasy"],
      },
    ],
    { profileId: "default" },
  );
  assert.equal(enrichedCount, 1);
  assert.equal(normalized[0].cloudWorkId, "wrk_solo");
  assert.equal(normalized[0].externalIds.anilist, 105398);
  assert.equal(normalized[0].author, "Chugong");
});

test("readerPrefs auto-detects webtoon metadata/dimensions and syncManager enforces Wi-Fi-only / Save-Data guard", async () => {
  const {
    hasWebtoonMetadataHint,
    shouldAutoSwitchToWebtoon,
    normalizeReaderPrefs,
  } = await import("../../../apps/web/src/readerPrefs.mjs");
  const { isAutoSyncBlockedByNetwork } = await import(
    "../../../apps/web/src/modules/syncManager.mjs"
  );

  assert.equal(hasWebtoonMetadataHint(["Action", "Manhwa", "Fantasy"]), true);
  assert.equal(hasWebtoonMetadataHint(["Cultivation", "Manhua"]), true);
  assert.equal(hasWebtoonMetadataHint(["Official Colored Webtoon"]), true);
  assert.equal(hasWebtoonMetadataHint(["Action", "Manga", "Full Color"]), false);

  assert.equal(shouldAutoSwitchToWebtoon([[1000, 1450], [1066, 1600]]), false);
  assert.equal(shouldAutoSwitchToWebtoon([[800, 1760], [1000, 1450]]), false);
  assert.equal(shouldAutoSwitchToWebtoon([[720, 1440], [720, 1440]]), true);
  assert.equal(shouldAutoSwitchToWebtoon([[720, 1800]]), true);

  const prefs = normalizeReaderPrefs({ autoScrollSpeed: 999 });
  assert.equal(prefs.autoDetectWebtoon, true);
  assert.equal(prefs.autoScrollSpeed, 120);

  assert.equal(isAutoSyncBlockedByNetwork({ saveData: true, type: "wifi" }, false), true);
  assert.equal(isAutoSyncBlockedByNetwork({ saveData: false, type: "cellular" }, false), false);
  assert.equal(isAutoSyncBlockedByNetwork({ saveData: false, type: "cellular" }, true), true);
  assert.equal(isAutoSyncBlockedByNetwork({ saveData: false, type: "wifi" }, true), false);
});

test("Wave-4 smart migration ranking, reading stats, trackers list import, update circuit breaker, cover theme, and source groups", async () => {
  const { rankMigrationSources } = await import("../../../apps/web/src/modules/migrationManager.mjs");
  const { computeReadingStats, formatReadingWrappedText } = await import(
    "../../../apps/web/src/modules/readingStats.mjs"
  );
  const { classifyUpdateError, createUpdateCircuitBreaker } = await import(
    "../../../apps/web/src/modules/updateDiagnostics.mjs"
  );
  const { pickAccentColorFromRgba } = await import("../../../apps/web/src/modules/coverTheme.mjs");
  const { filterPluginsBySourceGroup } = await import("../../../apps/web/src/modules/searchGroups.mjs");
  const {
    parseAniListMediaListCollection,
    parseMalUserMangaList,
    KitsuTrackerClient,
    MangaUpdatesTrackerClient,
    TRACKER_ID_KITSU,
    TRACKER_ID_MANGA_UPDATES,
  } = await import("../src/index.mjs");

  // 1. Smart cross-source migration ranking (only installed sources, opaque keys)
  const ranked = rankMigrationSources(
    [{ pluginId: "alpha" }, { pluginId: "beta" }, { pluginId: "gamma" }],
    [{ sourceId: 101 }, { sourceId: 202 }],
    [
      { sourceKey: "https://evil.example/manga", latestChapter: 999, reportCount: 50 },
      { sourceKey: "msync:uninstalled", latestChapter: 500, reportCount: 20 },
      { sourceKey: "msync:gamma", latestChapter: 120, reportCount: 4 },
      { sourceKey: "msync:beta", latestChapter: 135, reportCount: 2 },
      { sourceKey: "mihon:202", latestChapter: 140, reportCount: 6 },
    ],
  );
  assert.deepEqual(
    ranked.plugins.map((p) => p.pluginId),
    ["beta", "gamma", "alpha"],
  );
  assert.deepEqual(
    ranked.apkSources.map((s) => s.sourceId),
    [202, 101],
  );
  assert.equal(ranked.matchedByKey.has("https://evil.example/manga"), false);

  // 2. Reading stats & wrapped formatter
  const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const stats = computeReadingStats(
    [
      { workId: "w1", canonicalTitle: "Solo", author: "Chugong", publicationStatus: "completed", canonicalTags: ["action", "fantasy"] },
      { workId: "w2", canonicalTitle: "Tower", author: "SIU", publicationStatus: "ongoing", canonicalTags: ["action"] },
      { workId: "w3", canonicalTitle: "Unread", author: "Unknown", canonicalTags: ["slice-of-life"] },
    ],
    {
      c1: { workId: "w1", read: true, total: 20, readAtMs: nowMs },
      c2: { workId: "w1", read: true, total: 22, readAtMs: nowMs - day },
      c3: { workId: "w2", read: true, total: 18, readAtMs: nowMs - 2 * day },
    },
    nowMs,
  );
  assert.equal(stats.totalWorks, 3);
  assert.equal(stats.completedCount, 1);
  assert.equal(stats.readingCount, 1);
  assert.equal(stats.unreadCount, 1);
  assert.equal(stats.totalChaptersRead, 3);
  assert.equal(stats.currentStreakDays, 3);
  assert.equal(stats.longestStreakDays, 3);
  assert.equal(stats.topTags[0].tag, "action");
  const card = formatReadingWrappedText(stats, "Main");
  assert.ok(card.includes("Chapters read: 3"));
  assert.ok(card.includes("Streak: 3d current"));

  // 3. AniList & MAL mass list parsers + Kitsu / MangaUpdates search clients
  const alList = parseAniListMediaListCollection({
    MediaListCollection: {
      lists: [
        {
          entries: [
            {
              status: "CURRENT",
              progress: 45,
              score: 8.5,
              media: {
                id: 105398,
                idMal: 121496,
                chapters: 200,
                genres: ["Action", "Fantasy"],
                title: { english: "Solo Leveling" },
                coverImage: { large: "https://cdn.example/solo.jpg" },
              },
            },
          ],
        },
      ],
    },
  });
  assert.equal(alList.length, 1);
  assert.equal(alList[0].malId, 121496);
  assert.equal(alList[0].lastChapterRead, 45);

  const malList = parseMalUserMangaList({
    data: [
      {
        node: { id: 121496, title: "Solo Leveling", num_chapters: 200 },
        list_status: { status: "completed", num_chapters_read: 200, score: 9 },
      },
    ],
  });
  assert.equal(malList.length, 1);
  assert.equal(malList[0].remoteId, 121496);
  assert.equal(malList[0].lastChapterRead, 200);

  const kitsu = new KitsuTrackerClient({
    httpFetch: async () => ({
      ok: true,
      json: async () => ({
        data: [{ id: "41234", attributes: { canonicalTitle: "Chainsaw Man", slug: "chainsaw-man", chapterCount: 180 } }],
      }),
    }),
  });
  const kitsuHits = await kitsu.searchManga("Chainsaw Man");
  assert.equal(kitsuHits[0].trackerId, TRACKER_ID_KITSU);
  assert.equal(kitsuHits[0].remoteId, 41234);

  const mu = new MangaUpdatesTrackerClient({
    httpFetch: async () => ({
      ok: true,
      json: async () => ({
        results: [{ record: { series_id: 987654, title: "Frieren", latest_chapter: 130 } }],
      }),
    }),
  });
  const muHits = await mu.searchManga("Frieren");
  assert.equal(muHits[0].trackerId, TRACKER_ID_MANGA_UPDATES);
  assert.equal(muHits[0].remoteId, 987654);

  // 4. Update diagnostics & circuit breaker
  assert.equal(classifyUpdateError({ status: 429, message: "Too Many Requests" }).kind, "rate_limit");
  assert.equal(classifyUpdateError(new Error("Cloudflare challenge 503")).kind, "cloudflare");
  const breaker = createUpdateCircuitBreaker({ failureThreshold: 2, cooldownMs: 60_000 });
  assert.equal(breaker.canAttempt("src-a", 1000), true);
  assert.equal(breaker.recordFailure("src-a", new Error("429"), 1000).tripped, false);
  assert.equal(breaker.recordFailure("src-a", new Error("429"), 2000).tripped, true);
  assert.equal(breaker.canAttempt("src-a", 5000), false);
  assert.equal(breaker.canAttempt("src-a", 70_000), true);

  // 5. Dynamic cover theme & source group filter
  const vividPixels = new Uint8Array([
    240, 80, 60, 255,
    242, 78, 62, 255,
    10, 10, 10, 255,
  ]);
  const hex = pickAccentColorFromRgba(vividPixels);
  assert.ok(/^#[0-9a-f]{6}$/.test(hex));
  assert.equal(pickAccentColorFromRgba(new Uint8Array([20, 20, 20, 255])), null);

  const filtered = filterPluginsBySourceGroup(
    [{ pluginId: "mangadex" }, { pluginId: "asura" }, { pluginId: "komik" }],
    { name: "ID", sourceIds: ["komik"] },
  );
  assert.deepEqual(
    filtered.map((x) => x.pluginId),
    ["komik"],
  );
});

test("MsyncSyncClient paginates S3 ListObjectsV2 ContinuationToken and retries transient 503 with fresh SigV4", async () => {
  assert.equal(
    parseS3ContinuationToken(
      "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok&amp;1</NextContinuationToken></ListBucketResult>",
    ),
    "tok&1",
  );
  assert.equal(
    parseS3ContinuationToken(
      "<ListBucketResult><IsTruncated>false</IsTruncated><NextContinuationToken>ignored</NextContinuationToken></ListBucketResult>",
    ),
    null,
  );

  let signCalls = 0;
  let page1Attempts = 0;
  const requestedUrls = [];
  const bridge = {
    signS3Request(reqJson) {
      signCalls += 1;
      const req = JSON.parse(reqJson);
      return JSON.stringify({
        ok: true,
        data: { Authorization: `AWS4-MOCK-${signCalls}`, "x-canonical-query": req.canonicalQuery },
      });
    },
    parseS3ListObjectsKeys(xml) {
      const keys = [];
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1]);
      return JSON.stringify({ ok: true, data: keys });
    },
    decodeSyncOpsGzipBase64(b64) {
      return JSON.stringify({ ok: true, data: JSON.parse(Buffer.from(b64, "base64").toString("utf8")) });
    },
    applySyncBatch(reqJson) {
      const { state, ops } = JSON.parse(reqJson);
      return JSON.stringify({
        ok: true,
        data: { state, applied: ops.length, skippedStale: 0, skippedTombstoned: 0 },
      });
    },
  };

  const client = new MsyncSyncClient({
    bridge,
    httpFetch: async (url) => {
      requestedUrls.push(url);
      if (url.includes("list-type=2") && !url.includes("continuation-token=")) {
        page1Attempts += 1;
        if (page1Attempts === 1) {
          return { ok: false, status: 503, headers: new Headers() };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page&amp;2</NextContinuationToken><Contents><Key>devices/peer-1/head.json</Key></Contents></ListBucketResult>`,
        };
      }
      if (url.includes("continuation-token=page%262")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>devices/peer-2/head.json</Key></Contents></ListBucketResult>`,
        };
      }
      if (url.endsWith("/devices/peer-1/head.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schemaVersion: 1,
            deviceId: "peer-1",
            deviceName: "Pixel",
            headSeq: 1,
            snapshotSeq: 1,
            snapshotFile: "snapshot-00000001.jsonl.gz",
            opFiles: [],
            updatedAt: 1000,
          }),
        };
      }
      if (url.endsWith("/devices/peer-2/head.json")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schemaVersion: 1,
            deviceId: "peer-2",
            deviceName: "Tablet",
            headSeq: 2,
            snapshotSeq: 2,
            snapshotFile: "snapshot-00000002.jsonl.gz",
            opFiles: [],
            updatedAt: 2000,
          }),
        };
      }
      const payload = Buffer.from(JSON.stringify([{ opId: url, type: "MANGA_FAVORITE", timestamp: 1000 }]));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      };
    },
  });
  client.propfindRetryDelaysMs = [0, 0];

  const res = await client.pullAndMergeS3Peers({
    baseUrl: "https://r2.example.com/komikumo-bucket",
    region: "auto",
    accessKey: "ak",
    secretKey: "sk",
    devicesPrefix: "devices",
    localDeviceId: "local-dev",
  });

  assert.equal(page1Attempts, 2);
  assert.equal(res.peersSynced.length, 2);
  assert.deepEqual(
    res.peersSynced.map((p) => p.deviceId).sort(),
    ["peer-1", "peer-2"],
  );
  assert.equal(res.totalApplied, 2);
  assert.ok(requestedUrls.some((u) => u.includes("continuation-token=page%262")));
  assert.ok(signCalls >= 7);
});

test("MsyncSyncClient uses GL Drive If-None-Match 304, batch-delete (with 404 fallback), and stale peer GC", async () => {
  const seenHeaders = [];
  const bridge = createFakeBridge();
  bridge.decodeSyncOpsGzipBase64 = (b64) =>
    JSON.stringify({ ok: true, data: JSON.parse(Buffer.from(b64, "base64").toString("utf8")) });
  bridge.applySyncBatch = (reqJson) => {
    const { state, ops } = JSON.parse(reqJson);
    return JSON.stringify({
      ok: true,
      data: { state, applied: ops.length, skippedStale: 0, skippedTombstoned: 0 },
    });
  };

  let opFileFetched = false;
  const pullClient = new MsyncSyncClient({
    bridge,
    httpFetch: async (url, init = {}) => {
      seenHeaders.push({ url, method: init.method || "GET", headers: init.headers || {} });
      if (url.includes("/list?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ exists: true, path: "devices", directories: ["peer-a"], files: [] }),
        };
      }
      if (url.includes("peer-a%2Fhead.json")) {
        if (init.headers?.["If-None-Match"] === '"etag-v1"') {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ ETag: '"etag-v1"' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ ETag: '"etag-v1"' }),
          json: async () => ({
            schemaVersion: 1,
            deviceId: "peer-a",
            deviceName: "Phone A",
            headSeq: 3,
            snapshotSeq: 3,
            snapshotFile: "snapshot-00000003.jsonl.gz",
            opFiles: [],
            updatedAt: 5000,
          }),
        };
      }
      opFileFetched = true;
      const payload = Buffer.from(JSON.stringify([{ opId: "1", type: "MANGA_FAVORITE", timestamp: 5000 }]));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
      };
    },
  });
  pullClient.propfindRetryDelaysMs = [0];

  const firstPull = await pullClient.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.example/dav",
    glDriveApiUrl: "https://drive.example/api/drive/app/v1",
    glDriveBearerToken: "gld_tok",
    devicesPrefix: "devices",
    localDeviceId: "web-self",
  });
  assert.equal(firstPull.peerHeads["peer-a"].headEtag, '"etag-v1"');
  assert.equal(opFileFetched, true);

  opFileFetched = false;
  const secondPull = await pullClient.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.example/dav",
    glDriveApiUrl: "https://drive.example/api/drive/app/v1",
    glDriveBearerToken: "gld_tok",
    devicesPrefix: "devices",
    localDeviceId: "web-self",
    knownPeerHeads: firstPull.peerHeads,
  });
  assert.equal(opFileFetched, false);
  assert.equal(secondPull.changedPeers, 0);
  assert.equal(secondPull.peersSynced[0].unchanged, true);
  assert.equal(secondPull.peerHeads["peer-a"].headEtag, '"etag-v1"');

  // Batch-delete happy path + guard against deleting head.json or current snapshotFile
  const batchPayloads = [];
  const batchClient = new MsyncSyncClient({
    bridge,
    httpFetch: async (url, init = {}) => {
      if (url.endsWith("/batch-delete")) {
        batchPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true, deleted: [], missing: [], errors: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  batchClient.propfindRetryDelaysMs = [0];
  await batchClient.pushSingleSnapshot({
    baseUrl: "https://drive.example/dav",
    glDriveApiUrl: "https://drive.example/api/drive/app/v1",
    glDriveBearerToken: "gld_tok",
    devicesPrefix: "devices",
    deviceId: "web-self",
    deviceName: "Web",
    ops: [{ opId: "op-1", type: "MANGA_FAVORITE" }],
    headSeq: 10,
    previousSnapshotFile: "snapshot-00000005.jsonl.gz",
    obsoleteOpFiles: [
      { file: "ops/00000006-00000007.jsonl.gz" },
      { file: "ops/00000006-00000007.jsonl.gz" },
      { file: "head.json" },
      { file: "snapshot-00000010.jsonl.gz" },
    ],
  });
  assert.equal(batchPayloads.length, 1);
  assert.deepEqual(batchPayloads[0].paths, [
    "devices/web-self/snapshot-00000005.jsonl.gz",
    "devices/web-self/ops/00000006-00000007.jsonl.gz",
  ]);

  // Batch-delete 404 gracefully falls back to individual DELETE calls
  const singleDeletes = [];
  const fallbackClient = new MsyncSyncClient({
    bridge,
    httpFetch: async (url, init = {}) => {
      if (url.endsWith("/batch-delete")) return { ok: false, status: 404 };
      if (init.method === "DELETE") singleDeletes.push(url);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  fallbackClient.propfindRetryDelaysMs = [0];
  await fallbackClient.pushSingleSnapshot({
    baseUrl: "https://drive.example/dav",
    glDriveApiUrl: "https://drive.example/api/drive/app/v1",
    glDriveBearerToken: "gld_tok",
    devicesPrefix: "devices",
    deviceId: "web-self",
    deviceName: "Web",
    ops: [{ opId: "op-1", type: "MANGA_FAVORITE" }],
    headSeq: 10,
    previousSnapshotFile: "snapshot-00000005.jsonl.gz",
    obsoleteOpFiles: [{ file: "ops/00000006-00000007.jsonl.gz" }],
  });
  assert.equal(singleDeletes.length, 2);

  // Stale peer GC helper excludes localDeviceId and fresh peers
  const nowMs = 1_800_000_000_000;
  const stale = findStalePeerDevices({
    localDeviceId: "web-self",
    maxAgeMs: 90 * 24 * 60 * 60 * 1000,
    nowMs,
    peerHeads: {
      "web-self": { deviceName: "Self", updatedAt: nowMs - 200 * 86_400_000 },
      "old-phone": { deviceName: "Old Pixel", updatedAt: nowMs - 120 * 86_400_000 },
      "fresh-tab": { deviceName: "Tab", updatedAt: nowMs - 10 * 86_400_000 },
    },
  });
  assert.deepEqual(
    stale.map((d) => d.deviceId),
    ["old-phone"],
  );
});




