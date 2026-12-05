import test from "node:test";
import assert from "node:assert/strict";
import { ProfileSessionController, MsyncSyncClient, SuwayomiProvider, KomgaProvider } from "../src/index.mjs";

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
