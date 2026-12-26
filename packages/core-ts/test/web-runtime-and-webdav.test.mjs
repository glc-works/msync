import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AniListTrackerClient,
  MsyncSyncClient,
  MyAnimeListTrackerClient,
  TRACKER_ID_ANILIST,
  TRACKER_ID_MAL,
  TRACKER_STATUS,
} from "../src/index.mjs";
import {
  computeReaderOverlayStyle,
  computeSpreadSlice,
  resolveTapAction,
} from "../../../apps/web/src/readerPrefs.mjs";
import {
  base64ToBytes,
  bindingKey,
  bytesToBase64,
  createRelayAwareHttpFetch,
  escapeHtml,
  getAndroidBridge,
  getAndroidDistributionFlavor,
  guessImageMime,
  isAndroidBiometricAvailable,
  naturalCompare,
  sanitizeSafeImageUrl,
  shouldGuideToAddSource,
} from "../../../apps/web/src/modules/runtime.mjs";
import {
  buildCoverInnerHtml,
  isLikelyImagePayload,
  pickCoverAccentGradient,
} from "../../../apps/web/src/modules/coverLoader.mjs";
import { assembleDesktopDist } from "../../../scripts/assemble-desktop-dist.mjs";

test("web runtime helpers escape HTML, sanitize image URLs, and sort naturally", () => {
  assert.equal(escapeHtml(`<img src="x" onerror='y'>&`), "&lt;img src=&quot;x&quot; onerror=&#39;y&#39;&gt;&amp;");
  assert.equal(sanitizeSafeImageUrl("https://cdn.example/cover.webp"), "https://cdn.example/cover.webp");
  assert.equal(sanitizeSafeImageUrl("blob:https://msync.example/123"), "blob:https://msync.example/123");
  assert.equal(sanitizeSafeImageUrl("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(sanitizeSafeImageUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeSafeImageUrl("data:text/html;base64,PHNjcmlwdD4="), "");

  assert.equal(guessImageMime("page_01.WEBP"), "image/webp");
  assert.equal(guessImageMime("unknown.bin"), "image/jpeg");
  assert.equal(bytesToBase64(new Uint8Array([77, 83, 121, 110, 99])), "TVN5bmM=");
  assert.deepEqual(Array.from(base64ToBytes("TVN5bmM=")), [77, 83, 121, 110, 99]);
  assert.deepEqual(Array.from(base64ToBytes("")), []);
  assert.deepEqual(["ch10", "ch2", "ch1"].sort(naturalCompare), ["ch1", "ch2", "ch10"]);
  assert.equal(
    bindingKey({ provider: "suwayomi", sourceId: 7, mangaId: 42, url: "/m/42" }),
    "suwayomi|7|42||/m/42",
  );
});

test("readerPrefs computes dual-page LTR/RTL cover-offset spreads and grayscale/invert filters", () => {
  assert.deepEqual(
    computeSpreadSlice({ totalPages: 5, pageIndex: 0, mode: "double", skipFirstPageInSpread: true }),
    { indices: [0], nextIndex: 1, prevIndex: 0, isLastSpread: false },
  );
  assert.deepEqual(
    computeSpreadSlice({ totalPages: 5, pageIndex: 1, mode: "double", skipFirstPageInSpread: true }),
    { indices: [2, 1], nextIndex: 3, prevIndex: 0, isLastSpread: false },
  );
  assert.deepEqual(
    computeSpreadSlice({ totalPages: 5, pageIndex: 1, mode: "double_ltr", skipFirstPageInSpread: true }),
    { indices: [1, 2], nextIndex: 3, prevIndex: 0, isLastSpread: false },
  );
  assert.deepEqual(
    computeSpreadSlice({ totalPages: 4, pageIndex: 2, mode: "double_ltr", skipFirstPageInSpread: false }),
    { indices: [2, 3], nextIndex: 3, prevIndex: 0, isLastSpread: true },
  );
  assert.equal(resolveTapAction({ tapZone: "default", mode: "double_ltr", relX: 0.8 }), "next");
  assert.equal(resolveTapAction({ tapZone: "default", mode: "double", relX: 0.8 }), "prev");
  assert.equal(computeReaderOverlayStyle({ tint: "grayscale" }).cssFilter, "grayscale(1)");
  assert.equal(computeReaderOverlayStyle({ tint: "invert" }).cssFilter, "invert(1) hue-rotate(180deg)");
});

test("AniList and MyAnimeList 2-way tracker clients search and push progress cleanly", async () => {
  const alCalls = [];
  const al = new AniListTrackerClient({
    accessToken: "al_tok",
    httpFetch: async (url, init) => {
      alCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
      if (init.body.includes("Viewer")) {
        return { ok: true, status: 200, json: async () => ({ data: { Viewer: { id: 7, name: "dexa" } } }) };
      }
      if (init.body.includes("SaveMediaListEntry")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: { SaveMediaListEntry: { id: 99, status: "CURRENT", progress: 33, score: 8.5 } },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            Page: {
              media: [
                {
                  id: 12345,
                  siteUrl: "https://anilist.co/manga/12345",
                  chapters: 120,
                  title: { userPreferred: "Absolute Regression" },
                  mediaListEntry: { status: "CURRENT", progress: 32, score: 8 },
                },
              ],
            },
          },
        }),
      };
    },
  });
  const viewer = await al.getViewer();
  assert.equal(viewer.username, "dexa");
  const hits = await al.searchManga("Absolute Regression");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].trackerId, TRACKER_ID_ANILIST);
  assert.equal(hits[0].lastChapterRead, 32);
  const pushedAl = await al.updateProgress({
    remoteId: 12345,
    lastChapterRead: 33,
    status: TRACKER_STATUS.READING,
    score: 8.5,
  });
  assert.equal(pushedAl.lastChapterRead, 33);
  assert.equal(alCalls[0].auth, "Bearer al_tok");

  const malCalls = [];
  const mal = new MyAnimeListTrackerClient({
    accessToken: "mal_tok",
    httpFetch: async (url, init) => {
      malCalls.push({ url, method: init.method, body: init.body });
      if (url.includes("/users/@me")) {
        return { ok: true, status: 200, json: async () => ({ id: 42, name: "dexa_mal" }) };
      }
      if (init.method === "PUT") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "reading", num_chapters_read: 34, score: 9 }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ node: { id: 555, title: "Ao Ashi", num_chapters: 390, my_list_status: { status: "reading", num_chapters_read: 100, score: 9 } } }],
        }),
      };
    },
  });
  assert.equal((await mal.getViewer()).username, "dexa_mal");
  const malHits = await mal.searchManga("Ao Ashi");
  assert.equal(malHits[0].trackerId, TRACKER_ID_MAL);
  const pushedMal = await mal.updateProgress({ remoteId: 555, lastChapterRead: 34, status: TRACKER_STATUS.READING, score: 9 });
  assert.equal(pushedMal.lastChapterRead, 34);
  assert.match(malCalls.find((c) => c.method === "PUT").body, /num_chapters_read=34/);
});

test("coverLoader generates lazy cover markup with empty alt and validates image payloads", () => {
  const html = buildCoverInnerHtml({
    coverUrl: "https://cdn.example/ao-ashi.jpg",
    title: "Ao Ashi <script>",
    kicker: "Sports",
    footer: "1 source",
  });
  assert.match(html, /data-cover-src="https:\/\/cdn\.example\/ao-ashi\.jpg"/);
  assert.match(html, /alt=""/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes(' src="https://cdn.example/ao-ashi.jpg"'));

  const noCoverHtml = buildCoverInnerHtml({ coverUrl: "", title: "Solo Leveling" });
  assert.ok(!noCoverHtml.includes("<img "));
  assert.match(noCoverHtml, /work-cover-fallback/);
  assert.equal(pickCoverAccentGradient("Ao Ashi"), pickCoverAccentGradient("Ao Ashi"));

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const htmlErr = new TextEncoder().encode("<!DOCTYPE html><html>403</html>");
  assert.equal(isLikelyImagePayload(jpeg, "application/octet-stream"), true);
  assert.equal(isLikelyImagePayload(png, ""), true);
  assert.equal(isLikelyImagePayload(webp, ""), true);
  assert.equal(isLikelyImagePayload(htmlErr, "text/html"), false);
  assert.equal(isLikelyImagePayload(htmlErr, "image/svg+xml"), false);
});

test("MsyncSyncClient performs lazy WebDAV MKCOL only on 404/409 then retries PUT", async () => {
  const calls = [];
  let putAttempt = 0;
  const mockBridge = {
    encodeSyncOpsGzipBase64: () => JSON.stringify({ ok: true, data: "H4sIAAAAAAAAAwMAAAAAAAAAAA==" }),
  };
  const client = new MsyncSyncClient({
    bridge: mockBridge,
    httpFetch: async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url });
      if ((init.method || "GET") === "PUT" && url.includes("snapshot-")) {
        putAttempt += 1;
        if (putAttempt === 1) return { ok: false, status: 409 };
        return { ok: true, status: 201 };
      }
      if (init.method === "MKCOL") return { ok: true, status: 201 };
      return { ok: true, status: 200 };
    },
  });

  const res = await client.pushSingleSnapshot({
    baseUrl: "https://dav.example/remote.php/dav/files/alice/msync",
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: "devices",
    deviceId: "web-1",
    ops: [{ opId: "1", type: "MANGA_FAVORITE" }],
    headSeq: 1,
  });

  assert.equal(res.headSeq, 1);
  assert.equal(putAttempt, 2);
  const mkcols = calls.filter((c) => c.method === "MKCOL").map((c) => c.url);
  assert.deepEqual(mkcols, [
    "https://dav.example/remote.php/dav/files/alice/msync/devices/",
    "https://dav.example/remote.php/dav/files/alice/msync/devices/web-1/",
  ]);
});

test("assembleDesktopDist bundles apps/web and packages/core-ts together for Tauri", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "msync-desktop-dist-"));
  try {
    assembleDesktopDist(tmpOut);
    assert.ok(fs.existsSync(path.join(tmpOut, "index.html")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "app.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "runtime.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "coverLoader.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "trackersManager.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "backupManager.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "migrationManager.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "canonicalLibrary.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "libraryView.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "homeSearchView.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "workDetailView.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "profileVaultView.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "packages", "core-ts", "src", "index.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "packages", "core-ts", "src", "migration.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "packages", "core-ts", "src", "diagnostics.mjs")));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("detectMissingChapters detects chapter gaps and ignores consecutive or fractional chapters", async () => {
  const { detectMissingChapters } = await import("../src/index.mjs");
  assert.equal(detectMissingChapters(12, 13), null);
  assert.equal(detectMissingChapters(12, 12.5), null);
  assert.equal(detectMissingChapters(12.5, 13), null);
  assert.equal(detectMissingChapters(null, 14), null);
  assert.deepEqual(detectMissingChapters(12, 15), {
    missingCount: 2,
    from: 12,
    to: 15,
    firstMissing: 13,
    lastMissing: 14,
  });
});

test("matchChaptersForMigration transfers read state, bookmarks, and infers watermark", async () => {
  const { matchChaptersForMigration } = await import("../src/index.mjs");
  const oldChapters = [
    { chapterNumber: 1, chapterName: "Ch. 1 Dawn", read: true, bookmark: false, page: 18 },
    { chapterNumber: 3, chapterName: "Ch. 3 Awakening", read: true, bookmark: true, page: 22 },
    { chapterNumber: 4, chapterName: "Ch. 4 Horizon", read: false, bookmark: false, page: 5 },
  ];
  const newChapters = [
    { chapterNumber: 1, name: "Chapter 1" },
    { chapterNumber: 2, name: "Chapter 2" },
    { chapterNumber: 3, name: "Chapter 3" },
    { chapterNumber: 4, name: "Chapter 4" },
    { chapterNumber: 5, name: "Chapter 5" },
  ];
  const report = matchChaptersForMigration(oldChapters, newChapters);
  assert.equal(report.oldCount, 3);
  assert.equal(report.newCount, 5);
  assert.equal(report.matchedReadCount, 3);
  assert.equal(report.matchedBookmarkCount, 1);
  assert.equal(report.chapterDelta, 1);
  assert.equal(report.matched[1].matchedBy, "highest_read_watermark");
  assert.equal(report.matched[1].read, true);
  assert.equal(report.matched[2].bookmark, true);
  assert.equal(report.matched[3].page, 5);
  assert.equal(report.matched[4].read, false);
});

test("filterAndSortChapters filters unread/downloaded/bookmarked and toggles sort order", async () => {
  const { filterAndSortChapters } = await import("../src/index.mjs");
  const list = [
    { chapterNumber: 1, originalIndex: 2, read: true, downloaded: true, bookmark: false },
    { chapterNumber: 2, originalIndex: 1, read: false, downloaded: true, bookmark: true },
    { chapterNumber: 3, originalIndex: 0, read: false, downloaded: false, bookmark: false },
  ];
  assert.deepEqual(
    filterAndSortChapters(list, { filter: "unread", sort: "asc" }).map((c) => c.chapterNumber),
    [2, 3],
  );
  assert.deepEqual(
    filterAndSortChapters(list, { filter: "downloaded", sort: "desc" }).map((c) => c.chapterNumber),
    [2, 1],
  );
  assert.deepEqual(
    filterAndSortChapters(list, { filter: "bookmarked", sort: "desc" }).map((c) => c.chapterNumber),
    [2],
  );
});

test("computeGridWindow slices large libraries cleanly into incremental batches", async () => {
  const { computeGridWindow } = await import("../src/index.mjs");
  assert.deepEqual(computeGridWindow({ totalItems: 250, renderedCount: 0, batchSize: 96 }), {
    start: 0,
    end: 96,
    remaining: 154,
    hasMore: true,
  });
  assert.deepEqual(computeGridWindow({ totalItems: 250, renderedCount: 192, batchSize: 96 }), {
    start: 192,
    end: 250,
    remaining: 0,
    hasMore: false,
  });
});

test("formatSyncDiagnostics renders Mihon-compatible plain-text diagnostics", async () => {
  const { formatSyncDiagnostics } = await import("../src/index.mjs");
  const text = formatSyncDiagnostics({
    appVersion: "0.9.0",
    platform: "android",
    flavor: "full",
    backend: "glc_drive",
    accountEmail: "dexa@glmail.id",
    deviceId: "web-abc123",
    endpoint: "/apps/mihon-sync-efd3f074",
    autoSyncEnabled: true,
    headSeq: 42,
    libraryCount: 120,
    progressCount: 980,
    offlineChaptersCount: 14,
    autoBackupsCount: 3,
    incognitoMode: true,
    peers: ["mihon-pixel8"],
  });
  assert.match(text, /Komikumo Diagnostics/);
  assert.match(text, /0\.9\.0 \(android\/full\)/);
  assert.match(text, /Backend: GLC_DRIVE/);
  assert.match(text, /Local headSeq: 42/);
  assert.match(text, /Incognito mode: ON/);
  assert.match(text, /Peers: mihon-pixel8/);
});

test("store write-through cache survives localStorage QuotaExceededError for large libraries", async () => {
  const prevStorage = globalThis.localStorage;
  const backing = new Map();
  globalThis.localStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => {
      if (String(v).length > 500) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, String(v));
    },
    removeItem: (k) => backing.delete(k),
  };
  try {
    const store = await import("../../../apps/web/src/store.mjs");
    store.clearProfileDataMemoryCache("quota-test");
    const bigWorks = Array.from({ length: 40 }, (_, i) => ({
      workId: `w_${i}`,
      canonicalTitle: `Long Series Title Number ${i}`,
      sourceBindings: [{ sourceId: 1, url: `/manga/${i}` }],
    }));
    store.saveProfileLibrary("quota-test", bigWorks);
    const loaded = store.loadProfileLibrary("quota-test");
    assert.equal(loaded.length, 40);
    assert.equal(loaded[39].workId, "w_39");
    // Oversized mirror removed from localStorage without crashing
    assert.equal(backing.has("msync.v1.profile.quota-test.library"), false);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("extracted canonicalLibrary helpers compute progress summary and merge bindings cleanly", async () => {
  const { getWorkProgressSummary, mergeWorksIntoPrimary } = await import(
    "../../../apps/web/src/modules/canonicalLibrary.mjs"
  );
  const merged = mergeWorksIntoPrimary(
    {
      workId: "w1",
      canonicalTitle: "Solo Leveling",
      canonicalTags: ["action"],
      externalIds: { mal: 121496 },
      sourceBindings: [{ sourceId: 1, url: "/a" }],
    },
    {
      workId: "w2",
      canonicalTitle: "Solo Leveling (Mirror)",
      author: "Chugong",
      canonicalTags: ["fantasy"],
      externalIds: { anilist: 105398 },
      sourceBindings: [{ sourceId: 2, url: "/b" }],
    },
  );
  assert.equal(merged.sourceBindings.length, 2);
  assert.equal(merged.author, "Chugong");
  assert.equal(merged.externalIds.anilist, 105398);
  assert.equal(merged.mergedFrom.length, 1);

  const summary = getWorkProgressSummary(merged, {
    "1|/a|ch1": { workId: "w1", chapterNumber: 1, read: true },
    "1|/a|ch2": { workId: "w1", chapterNumber: 2, read: false, page: 4 },
  });
  assert.equal(summary.readCount, 1);
  assert.equal(summary.unreadCount, 1);
  assert.equal(summary.status, "reading");
  assert.equal(summary.percent, 50);
});

test("large synced library (500 works x 25,000 chapters) summarizes and deduplicates history in O(W + P)", async () => {
  const { getWorkProgressSummary } = await import("../../../apps/web/src/modules/canonicalLibrary.mjs");
  const { buildDedupedHistoryItems } = await import("../../../apps/web/src/modules/homeSearchView.mjs");

  const works = [];
  const progressMap = {};
  const now = 1_750_000_000_000;
  for (let w = 0; w < 500; w += 1) {
    const workId = `msw_scale_${w}`;
    const url = `/manga/series-${w}`;
    works.push({
      workId,
      canonicalTitle: `Scale Series ${w}`,
      sourceBindings: [{ sourceId: 7, url }],
    });
    for (let c = 1; c <= 50; c += 1) {
      progressMap[`7|${url}|ch-${c}`] = {
        workId,
        mangaUrl: url,
        mangaSource: 7,
        chapterName: `Chapter ${c}`,
        chapterNumber: c,
        read: c <= 40,
        page: c === 41 ? 5 : 0,
        readAtMs: now - (500 - w) * 60_000 + c * 100,
        updatedAt: now - (500 - w) * 60_000 + c * 100,
      };
    }
  }

  const t0 = performance.now();
  let totalUnread = 0;
  for (const w of works) {
    totalUnread += getWorkProgressSummary(w, progressMap).unreadCount;
  }
  const history = buildDedupedHistoryItems(works, progressMap);
  const elapsedMs = performance.now() - t0;

  assert.equal(totalUnread, 500 * 10);
  assert.equal(history.length, 500);
  assert.equal(history[0].work.workId, "msw_scale_499");
  assert.equal(history[0].chapter, "Chapter 50");
  // Previously O(W * P) took 5,000ms+ on desktop and 15,000ms+ on mobile WebView.
  assert.ok(elapsedMs < 500, `Expected O(W + P) pass under 500ms, got ${elapsedMs.toFixed(1)}ms`);
});

test("Source Assistant detects missing Mihon APK sources and matches exact minimal APK extensions", async () => {
  const { analyzeMissingLibrarySources, matchMissingSourcesInApkCatalogs } = await import(
    "../../../apps/web/src/modules/sourceAssistant.mjs"
  );

  const works = [
    {
      workId: "w1",
      canonicalTitle: "Solo Leveling",
      sourceBindings: [{ sourceId: 6970911198, url: "/manga/solo" }],
    },
    {
      workId: "w2",
      canonicalTitle: "Omniscient Reader",
      sourceBindings: [{ sourceId: 6970911198, url: "/manga/orv" }],
    },
    {
      workId: "w3",
      canonicalTitle: "Blue Lock",
      sourceBindings: [{ sourceId: 999999, url: "/manga/bluelock" }],
    },
    {
      workId: "w4",
      canonicalTitle: "Already Active Plugin Work",
      sourceBindings: [{ provider: "msync_plugin", pluginId: "mangadex", url: "/title/1" }],
    },
    {
      workId: "w5",
      canonicalTitle: "Local CBZ Work",
      sourceBindings: [{ provider: "local", sourceId: 0, url: "/local/ch1.cbz" }],
    },
  ];

  const analysis = analyzeMissingLibrarySources({
    works,
    installedPlugins: [{ manifest: { pluginId: "mangadex", name: "MangaDex" } }],
    installedApkSources: [],
    syncedApkStores: [{ name: "Keiyoushi", url: "https://example.com/index.min.json" }],
  });

  assert.equal(analysis.missingWorkCount, 3);
  assert.equal(analysis.groups.length, 2);
  assert.equal(analysis.groups[0].sourceId, "6970911198");
  assert.equal(analysis.groups[0].count, 2);
  assert.deepEqual(analysis.missingApkSourceIds, ["6970911198", "999999"]);

  const catalog = [
    {
      pkg: "eu.kanade.tachiyomi.extension.en.asura",
      name: "Asura Scans",
      apkUrl: "https://example.com/apk/asura.apk",
      lang: "en",
      version: "1.4.30",
      code: 30,
      nsfw: false,
      sources: [{ id: "6970911198", name: "Asura Scans", lang: "en" }],
    },
    {
      pkg: "eu.kanade.tachiyomi.extension.en.unrelated",
      name: "Unrelated Source",
      apkUrl: "https://example.com/apk/unrelated.apk",
      lang: "en",
      version: "1.0.0",
      code: 1,
      nsfw: false,
      sources: [{ id: "123456", name: "Unrelated", lang: "en" }],
    },
  ];
  const counts = new Map([
    ["6970911198", 2],
    ["999999", 1],
  ]);
  const { matchedExtensions, unmatchedSourceIds } = matchMissingSourcesInApkCatalogs(
    analysis.missingApkSourceIds,
    catalog,
    counts,
  );
  assert.equal(matchedExtensions.length, 1);
  assert.equal(matchedExtensions[0].pkg, "eu.kanade.tachiyomi.extension.en.asura");
  assert.equal(matchedExtensions[0].affectedWorkCount, 2);
  assert.deepEqual(unmatchedSourceIds, ["999999"]);
});

test("haptics helper respects opt-out preference and routes to native Android bridge", async () => {
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const backing = new Map();
  const fired = [];
  globalThis.localStorage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };
  globalThis.window = {
    __MSYNC_ANDROID_BRIDGE__: {
      haptic: (kind) => fired.push(kind),
    },
  };
  try {
    const { isHapticsEnabled, setHapticsEnabled, triggerHaptic } = await import(
      "../../../apps/web/src/modules/haptics.mjs"
    );
    assert.equal(isHapticsEnabled(), true);
    assert.equal(triggerHaptic("confirm"), true);
    assert.deepEqual(fired, ["confirm"]);
    setHapticsEnabled(false);
    assert.equal(isHapticsEnabled(), false);
    assert.equal(triggerHaptic("light"), false);
    assert.deepEqual(fired, ["confirm"]);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("selectChapterUpdateCandidates resolves Mihon Sync numeric sourceId bindings and enforces Smart Update skipCompleted", async () => {
  const { selectChapterUpdateCandidates } = await import(
    "../../../apps/web/src/modules/pluginsManager.mjs"
  );

  const works = [
    {
      workId: "w_mihon_ongoing",
      canonicalTitle: "Mihon Ongoing Series",
      publicationStatus: "ongoing",
      // Mihon Sync binding omits provider and only supplies numeric sourceId
      sourceBindings: [{ sourceId: 6970911198, url: "/manga/ongoing" }],
    },
    {
      workId: "w_completed_all_read",
      canonicalTitle: "Finished Manga",
      publicationStatus: "completed",
      sourceBindings: [{ provider: "msync_plugin", pluginId: "mangadex", url: "/title/done" }],
    },
    {
      workId: "w_completed_with_unread",
      canonicalTitle: "Finished Manga Unread",
      publicationStatus: "completed",
      sourceBindings: [{ provider: "msync_plugin", pluginId: "mangadex", url: "/title/unread" }],
    },
    {
      workId: "w_uninstalled_apk",
      canonicalTitle: "Missing APK Source",
      publicationStatus: "ongoing",
      sourceBindings: [{ sourceId: 12345678, url: "/manga/missing" }],
    },
  ];

  const progressMap = {
    "md|done|1": { workId: "w_completed_all_read", chapterNumber: 1, read: true },
    "md|unread|1": { workId: "w_completed_with_unread", chapterNumber: 1, read: true },
    "md|unread|2": { workId: "w_completed_with_unread", chapterNumber: 2, read: false },
  };

  const smart = selectChapterUpdateCandidates({
    works,
    installedPlugins: [{ manifest: { pluginId: "mangadex", name: "MangaDex" } }],
    installedApkSources: [{ sourceId: "6970911198", name: "Asura Scans" }],
    progressMap,
    skipCompleted: true,
    maxWorks: 50,
  });

  assert.equal(smart.skippedCompletedCount, 1);
  assert.equal(smart.candidates.length, 2);
  assert.equal(smart.candidates[0].work.workId, "w_mihon_ongoing");
  assert.equal(smart.candidates[0].resolvedType, "android_apk");
  assert.equal(smart.candidates[0].binding.provider, "android_apk");
  assert.equal(smart.candidates[0].binding.sourceId, "6970911198");
  assert.equal(smart.candidates[1].work.workId, "w_completed_with_unread");

  const full = selectChapterUpdateCandidates({
    works,
    installedPlugins: [{ manifest: { pluginId: "mangadex", name: "MangaDex" } }],
    installedApkSources: [{ sourceId: "6970911198", name: "Asura Scans" }],
    progressMap,
    skipCompleted: false,
    maxWorks: 50,
  });
  assert.equal(full.skippedCompletedCount, 0);
  assert.equal(full.candidates.length, 3);
});

test("findAvailablePortablePluginUpdates and findAvailableApkExtensionUpdates detect newer versions and ignore up-to-date/shared packages", async () => {
  const { compareVersionStrings, findAvailablePortablePluginUpdates } = await import(
    "../../../apps/web/src/modules/pluginsManager.mjs"
  );
  const { findAvailableApkExtensionUpdates } = await import(
    "../../../apps/web/src/modules/apkExtensionsManager.mjs"
  );

  assert.equal(compareVersionStrings("1.2.10", "1.2.9"), 1);
  assert.equal(compareVersionStrings("v1.0.0", "1.0.0"), 0);
  assert.equal(compareVersionStrings("0.9.6", "0.9.7"), -1);

  const portableUpdates = findAvailablePortablePluginUpdates(
    [
      { manifest: { pluginId: "mangadex", name: "MangaDex", version: "1.0.0" }, sha256Hex: "aaa" },
      { manifest: { pluginId: "comick", name: "ComicK", version: "1.2.0" }, sha256Hex: "bbb" },
      { manifest: { pluginId: "up-to-date", name: "UpToDate", version: "2.0.0" }, sha256Hex: "ccc" },
    ],
    [
      {
        indexUrl: "https://plugins.example.com/index.json",
        plugins: [
          { manifest: { pluginId: "mangadex", name: "MangaDex", version: "1.1.0" }, sha256Hex: "aaa2" },
          { manifest: { pluginId: "comick", name: "ComicK", version: "1.2.0" }, sha256Hex: "bbb_hotfix" },
          { manifest: { pluginId: "up-to-date", name: "UpToDate", version: "2.0.0" }, sha256Hex: "ccc" },
        ],
      },
    ],
  );
  assert.equal(portableUpdates.length, 2);
  assert.equal(portableUpdates[0].pluginId, "mangadex");
  assert.equal(portableUpdates[0].latestVersion, "1.1.0");
  assert.equal(portableUpdates[1].pluginId, "comick");

  const apkUpdates = findAvailableApkExtensionUpdates(
    [
      { pkgName: "eu.kanade.tachiyomi.extension.en.asura", name: "Asura", versionName: "1.4.20", versionCode: 20, isShared: false },
      { pkgName: "eu.kanade.tachiyomi.extension.en.shared", name: "SharedExt", versionName: "1.0.0", versionCode: 1, isShared: true },
      { pkgName: "eu.kanade.tachiyomi.extension.en.latest", name: "LatestExt", versionName: "1.4.5", versionCode: 5, isShared: false },
    ],
    [
      { pkg: "eu.kanade.tachiyomi.extension.en.asura", name: "Asura Scans", version: "1.4.30", code: 30, apkUrl: "https://repo.example/asura-30.apk" },
      { pkg: "eu.kanade.tachiyomi.extension.en.asura", name: "Asura Scans", version: "1.4.25", code: 25, apkUrl: "https://repo.example/asura-25.apk" },
      { pkg: "eu.kanade.tachiyomi.extension.en.shared", name: "SharedExt", version: "2.0.0", code: 99, apkUrl: "https://repo.example/shared.apk" },
      { pkg: "eu.kanade.tachiyomi.extension.en.latest", name: "LatestExt", version: "1.4.5", code: 5, apkUrl: "https://repo.example/latest.apk" },
    ],
  );
  assert.equal(apkUpdates.length, 1);
  assert.equal(apkUpdates[0].pkg, "eu.kanade.tachiyomi.extension.en.asura");
  assert.equal(apkUpdates[0].latestCode, 30);
  assert.equal(apkUpdates[0].apkUrl, "https://repo.example/asura-30.apk");
});

test("computeSyncStatusBannerState and summarizePeerDevices surface actionable alerts and peer devices cleanly", async () => {
  const { computeSyncStatusBannerState, summarizePeerDevices } = await import(
    "../../../apps/web/src/modules/syncManager.mjs"
  );

  // Healthy & idle stays hidden
  assert.equal(
    computeSyncStatusBannerState({ connected: true, online: true, phase: "synced", hasPendingPush: false }),
    null,
  );
  // Session expiry surfaces 1-tap sign-in banner
  const reauth = computeSyncStatusBannerState({
    connected: true,
    online: true,
    phase: "error",
    error: "HTTP 401 Session expired or revoked",
  });
  assert.equal(reauth?.kind, "reauth");
  // Offline with pending local edits
  const offline = computeSyncStatusBannerState({
    connected: true,
    online: false,
    phase: "pending",
    hasPendingPush: true,
  });
  assert.equal(offline?.kind, "offline_pending");
  // Wi-Fi only mode blocking upload on cellular
  const wifi = computeSyncStatusBannerState({
    connected: true,
    online: true,
    phase: "pending",
    hasPendingPush: true,
    wifiBlocked: true,
  });
  assert.equal(wifi?.kind, "wifi_paused");

  const now = 1_750_000_000_000;
  const peers = summarizePeerDevices({
    peerHeads: {
      "379c3859": { deviceName: "HBP-LX9", headSeq: 42, updatedAtMs: now - 5 * 60_000 },
      "msync-desktop-9a8b7c": { headSeq: 12, updatedAtMs: now - 3 * 3600_000 },
    },
    localDeviceId: "msync-android-111111",
    localDeviceLabel: "This device (android)",
    localSyncedAtMs: now - 20_000,
    localHeadSeq: 18,
    nowMs: now,
  });
  assert.equal(peers.length, 3);
  assert.equal(peers[0].isLocal, true);
  assert.equal(peers[0].relativeTime, "Just now");
  assert.equal(peers[1].name, "HBP-LX9");
  assert.equal(peers[1].relativeTime, "5m ago");
  assert.equal(peers[2].relativeTime, "3h ago");
});

test("category-filtered Smart Updates, scheduled auto-check, and dead-source streak tracking behave deterministically", async () => {
  const {
    selectChapterUpdateCandidates,
    shouldRunScheduledChapterCheck,
    updateWorkFailureStreaks,
  } = await import("../../../apps/web/src/modules/pluginsManager.mjs");

  const works = [
    {
      workId: "w_reading",
      canonicalTitle: "Reading Title",
      categoryIds: ["cat_reading"],
      sourceBindings: [{ provider: "msync_plugin", pluginId: "mangadex", url: "/1" }],
    },
    {
      workId: "w_hold",
      canonicalTitle: "On Hold Title",
      categoryIds: ["cat_hold"],
      sourceBindings: [{ provider: "msync_plugin", pluginId: "mangadex", url: "/2" }],
    },
  ];
  const filtered = selectChapterUpdateCandidates({
    works,
    installedPlugins: [{ manifest: { pluginId: "mangadex" } }],
    categoryId: "cat_reading",
    skipCompleted: true,
  });
  assert.equal(filtered.candidates.length, 1);
  assert.equal(filtered.candidates[0].work.workId, "w_reading");
  assert.equal(filtered.skippedCategoryCount, 1);

  const now = 1_750_000_000_000;
  assert.equal(
    shouldRunScheduledChapterCheck({ intervalHours: 12, lastCheckedAtMs: now - 13 * 3600_000, nowMs: now, online: true, wifiBlocked: false }),
    true,
  );
  assert.equal(
    shouldRunScheduledChapterCheck({ intervalHours: 12, lastCheckedAtMs: now - 4 * 3600_000, nowMs: now, online: true, wifiBlocked: false }),
    false,
  );
  assert.equal(
    shouldRunScheduledChapterCheck({ intervalHours: 12, lastCheckedAtMs: 0, nowMs: now, online: true, wifiBlocked: true }),
    false,
  );

  let streaks = updateWorkFailureStreaks({}, {
    failedEntries: [{ workId: "w_bad", title: "Dead Source Manga", sourceKey: "badsrc", label: "Source Parser Error" }],
  });
  assert.equal(streaks.w_bad.count, 1);
  streaks = updateWorkFailureStreaks(streaks, {
    failedEntries: [{ workId: "w_bad", title: "Dead Source Manga", sourceKey: "badsrc", label: "Source Parser Error" }],
  });
  assert.equal(streaks.w_bad.count, 2);
  streaks = updateWorkFailureStreaks(streaks, { succeededWorkIds: ["w_bad"] });
  assert.equal(streaks.w_bad, undefined);
});

test("shouldGuideToAddSource guides fresh empty profiles to add their first source", () => {
  assert.equal(shouldGuideToAddSource(), true);
  assert.equal(
    shouldGuideToAddSource({ workCount: 0, pluginCount: 0, apkCount: 0, hasServerProvider: false }),
    true,
  );
  assert.equal(
    shouldGuideToAddSource({ workCount: 1, pluginCount: 0, apkCount: 0, hasServerProvider: false }),
    false,
  );
  assert.equal(
    shouldGuideToAddSource({ workCount: 0, pluginCount: 1, apkCount: 0, hasServerProvider: false }),
    false,
  );
  assert.equal(
    shouldGuideToAddSource({ workCount: 0, pluginCount: 0, apkCount: 2, hasServerProvider: false }),
    false,
  );
  assert.equal(
    shouldGuideToAddSource({ workCount: 0, pluginCount: 0, apkCount: 0, hasServerProvider: true }),
    false,
  );
});

test("i18n supports EN, ID, zh-CN, zh-TW, ja, ko, and ar with complete keys", async () => {
  const {
    SUPPORTED_LANGUAGES,
    TRANSLATIONS,
    detectDefaultLanguage,
    normalizeLanguage,
    t,
  } = await import("../../../apps/web/src/i18n.mjs");

  const expectedCodes = ["en", "id", "zh-CN", "zh-TW", "ja", "ko", "ar"];
  assert.deepEqual(
    SUPPORTED_LANGUAGES.map((l) => l.code),
    expectedCodes,
  );

  assert.equal(normalizeLanguage("zh_CN"), "zh-CN");
  assert.equal(normalizeLanguage("zh-Hans"), "zh-CN");
  assert.equal(normalizeLanguage("zh-TW"), "zh-TW");
  assert.equal(normalizeLanguage("zh-HK"), "zh-TW");
  assert.equal(normalizeLanguage("zh-Hant-TW"), "zh-TW");
  assert.equal(normalizeLanguage("ja-JP"), "ja");
  assert.equal(normalizeLanguage("ko-KR"), "ko");
  assert.equal(normalizeLanguage("ar-SA"), "ar");
  assert.equal(normalizeLanguage("in-ID"), "id");
  assert.equal(detectDefaultLanguage("fr-FR"), "en");

  const baseKeys = Object.keys(TRANSLATIONS.en);
  for (const code of expectedCodes) {
    assert.ok(TRANSLATIONS[code], `missing dictionary for ${code}`);
    for (const key of baseKeys) {
      assert.equal(typeof TRANSLATIONS[code][key], "string", `missing key ${code}.${key}`);
      assert.ok(TRANSLATIONS[code][key].trim().length > 0, `empty key ${code}.${key}`);
    }
    assert.ok(t("onboardAddSource", code).length > 0);
  }
});

test("extractClipboardSourceUrl extracts clean HTTPS, OPDS, WebDAV, and deep-link source URLs", async () => {
  const { extractClipboardSourceUrl } = await import("../../../apps/web/src/modules/runtime.mjs");
  assert.equal(
    extractClipboardSourceUrl("  https://example.org/repo/index.json  "),
    "https://example.org/repo/index.json",
  );
  assert.equal(
    extractClipboardSourceUrl("Try this feed: https://comics.example/opds/root.xml!"),
    "https://comics.example/opds/root.xml",
  );
  assert.equal(
    extractClipboardSourceUrl("tachiyomi://add-repo?url=https%3A%2F%2Fexample.org%2Findex.min.json"),
    "https://example.org/index.min.json",
  );
  assert.equal(
    extractClipboardSourceUrl("msync://add-repo?url=https%3A%2F%2Fexample.org%2Ffeed.xml"),
    "https://example.org/feed.xml",
  );
  assert.equal(
    extractClipboardSourceUrl("komikumo://add-repo?url=https%3A%2F%2Fexample.org%2Fkomikumo.json"),
    "https://example.org/komikumo.json",
  );
  assert.equal(extractClipboardSourceUrl("javascript:alert(1)"), "");
  assert.equal(extractClipboardSourceUrl("not a url at all"), "");
  assert.equal(extractClipboardSourceUrl(""), "");
});

test("Android bridge helpers resolve __MSYNC_ANDROID_BRIDGE__ cleanly without ReferenceError", () => {
  const prevWin = globalThis.window;
  try {
    globalThis.window = {};
    assert.equal(getAndroidBridge(), null);
    assert.equal(isAndroidBiometricAvailable(), false);
    assert.equal(getAndroidDistributionFlavor(), "");

    globalThis.window = {
      __MSYNC_ANDROID_BRIDGE__: {
        isBiometricAvailable: () => true,
        getDistributionFlavor: () => "full",
      },
    };
    assert.ok(getAndroidBridge());
    assert.equal(isAndroidBiometricAvailable(), true);
    assert.equal(getAndroidDistributionFlavor(), "full");
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test("createRelayAwareHttpFetch never routes first-party komikumo.com calls through a third-party relay", async () => {
  const seenUrls = [];
  const baseFetch = async (url) => {
    seenUrls.push(String(url));
    return new Response("ok", { status: 200 });
  };
  const relayFetch = createRelayAwareHttpFetch({
    baseFetch,
    relayConfig: {
      enabled: true,
      url: "https://relay.example.dev/proxy",
    },
  });
  await relayFetch("https://api.komikumo.com/v1/works");
  await relayFetch("https://komikumo.com/obtainium.json");
  await relayFetch("https://thirdparty.example/manga");

  assert.equal(seenUrls[0], "https://api.komikumo.com/v1/works");
  assert.equal(seenUrls[1], "https://komikumo.com/obtainium.json");
  assert.ok(seenUrls[2].startsWith("https://relay.example.dev/proxy/?url="));
});

test("MsyncSyncClient retries transient WebDAV PROPFIND 503/429 responses cleanly", async () => {
  let attempts = 0;
  const mockFetch = async (_url, init) => {
    if (init?.method === "PROPFIND") {
      attempts++;
      if (attempts === 1) return new Response("unavailable", { status: 503 });
      if (attempts === 2) return new Response("slow down", { status: 429 });
      return new Response(
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/apps/mihon-sync/devices/</d:href></d:response></d:multistatus>`,
        { status: 207 },
      );
    }
    return new Response("", { status: 404 });
  };
  const mockBridge = {
    parseWebdavHrefs: () => JSON.stringify({ ok: true, data: ["/apps/mihon-sync/devices/"] }),
  };
  const client = new MsyncSyncClient({ bridge: mockBridge, httpFetch: mockFetch });
  client.propfindRetryDelaysMs = [0, 0];
  const res = await client.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/apps/mihon-sync",
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
  });
  assert.equal(attempts, 3);
  assert.deepEqual(res.peersSynced, []);
});

test("MsyncSyncClient uses native GL Drive App REST API for pull/push and falls back to WebDAV on 404", async () => {
  const seen = [];
  const stored = new Map();
  const mockFetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const parsed = new URL(String(url));
    const qPath = parsed.searchParams.get("path") || "";
    seen.push(`${method} ${parsed.pathname}${qPath ? `?path=${qPath}` : ""}`);
    assert.equal(init.headers?.Authorization, "Bearer gld_rest_tok");
    if (method === "PUT" && parsed.pathname === "/api/drive/app/v1/file") {
      stored.set(qPath, init.body);
      return new Response(JSON.stringify({ ok: true, path: qPath }), { status: 200 });
    }
    if (method === "GET" && parsed.pathname === "/api/drive/app/v1/list") {
      return new Response(
        JSON.stringify({ exists: true, path: qPath, directories: ["web-1", "android-peer"], files: [] }),
        { status: 200 },
      );
    }
    if (method === "GET" && parsed.pathname === "/api/drive/app/v1/file") {
      if (qPath === "devices/android-peer/head.json") {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            deviceId: "android-peer",
            deviceName: "Pixel 9",
            headSeq: 1,
            snapshotSeq: 1,
            snapshotFile: "snapshot-00000001.jsonl.gz",
            opFiles: [],
            updatedAt: 1000,
          }),
          { status: 200 },
        );
      }
      if (qPath === "devices/android-peer/snapshot-00000001.jsonl.gz") {
        const snap = stored.get("devices/web-1/snapshot-00000001.jsonl.gz");
        return new Response(snap, { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const mockBridge = {
    encodeSyncOpsGzipBase64: () => JSON.stringify({ ok: true, data: Buffer.from("[]").toString("base64") }),
    decodeSyncOpsGzipBase64: () => JSON.stringify({ ok: true, data: [] }),
    applySyncBatch: (raw) => {
      const { state } = JSON.parse(raw);
      return JSON.stringify({ ok: true, data: { state, applied: 0, skippedStale: 0, skippedTombstoned: 0 } });
    },
    parseWebdavHrefs: () => JSON.stringify({ ok: true, data: [] }),
  };

  const client = new MsyncSyncClient({ bridge: mockBridge, httpFetch: mockFetch });
  client.propfindRetryDelaysMs = [0];

  await client.pushSingleSnapshot({
    baseUrl: "https://drive.glcode.id/apps/mihon-sync",
    authHeader: "Basic ignored",
    glDriveApiUrl: "https://panel.glcode.id/api/drive/app/v1",
    glDriveBearerToken: "gld_rest_tok",
    devicesPrefix: "devices",
    deviceId: "web-1",
    deviceName: "Komikumo Web",
    ops: [],
    headSeq: 1,
  });

  const pulled = await client.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/apps/mihon-sync",
    authHeader: "Basic ignored",
    glDriveApiUrl: "https://panel.glcode.id/api/drive/app/v1",
    glDriveBearerToken: "gld_rest_tok",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
  });

  assert.equal(pulled.peersSynced.length, 1);
  assert.equal(pulled.peersSynced[0].deviceId, "android-peer");
  assert.ok(seen.includes("PUT /api/drive/app/v1/file?path=devices/web-1/head.json"));
  assert.ok(seen.includes("GET /api/drive/app/v1/list?path=devices"));
  assert.ok(!seen.some((s) => s.startsWith("PROPFIND")));

  const fallbackSeen = [];
  const fallbackClient = new MsyncSyncClient({
    bridge: { parseWebdavHrefs: () => JSON.stringify({ ok: true, data: ["/apps/mihon-sync/devices/"] }) },
    httpFetch: async (url, init = {}) => {
      const parsed = new URL(String(url));
      fallbackSeen.push(`${init.method || "GET"} ${parsed.pathname}`);
      if (parsed.pathname === "/api/drive/app/v1/list") {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/apps/mihon-sync/devices/</d:href></d:response></d:multistatus>`,
        { status: 207 },
      );
    },
  });
  fallbackClient.propfindRetryDelaysMs = [0];
  const fbRes = await fallbackClient.pullAndMergeWebdavPeers({
    baseUrl: "https://drive.glcode.id/apps/mihon-sync",
    authHeader: "Basic dGVzdDp0ZXN0",
    glDriveApiUrl: "https://panel.glcode.id/api/drive/app/v1",
    glDriveBearerToken: "gld_rest_tok",
    devicesPrefix: "devices",
    localDeviceId: "web-1",
  });
  assert.deepEqual(fbRes.peersSynced, []);
  assert.deepEqual(fallbackSeen, ["GET /api/drive/app/v1/list", "PROPFIND /apps/mihon-sync/devices/"]);
});

test("Wave 1A: js_sandbox verifies real SHA-256 and blocks computed constructor escapes", async () => {
  const { SourcePluginClient } = await import("../src/sourcePluginClient.mjs");
  const { validateJsSandboxBundle } = await import("../src/openFormats.mjs");
  const crypto = await import("node:crypto");

  const validBundle = {
    kind: "js_sandbox",
    baseUrl: "https://example.org",
    manifest: {
      pluginId: "demo-js",
      name: "Demo JS",
      allowedHosts: ["example.org"],
    },
    script: "function buildRequest(ctx) { return { url: ctx.baseUrl }; }",
  };
  const raw = JSON.stringify(validBundle);
  const realHash = crypto.createHash("sha256").update(raw, "utf8").digest("hex");

  const client = new SourcePluginClient({ bridge: {}, httpFetch: async () => new Response("") });
  const verified = client.verifyPluginBundleJson(raw, realHash);
  assert.equal(verified.sha256Hex, realHash);

  assert.throws(
    () => client.verifyPluginBundleJson(raw, "0".repeat(64)),
    /SHA-256 mismatch/i,
  );

  assert.throws(
    () =>
      validateJsSandboxBundle({
        ...validBundle,
        script: 'function buildRequest() { return ""["con"+"structor"]; }',
      }),
    /disallowed dynamic property access/i,
  );

  assert.throws(
    () =>
      validateJsSandboxBundle({
        ...validBundle,
        script: "function buildRequest() { return String.fromCharCode(97); }",
      }),
    /disallowed dynamic property access/i,
  );
});

test("Wave 1A: decodeNativeFetchResponse preserves Headers and decodes text lazily", async () => {
  const { decodeNativeFetchResponse } = await import("../../../apps/web/src/modules/runtime.mjs");
  const payloadBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const res = decodeNativeFetchResponse({
    status: 429,
    contentType: "image/png",
    bodyBase64: Buffer.from(payloadBytes).toString("base64"),
    headers: { "retry-after": "15", etag: '"abc123"' },
  });
  assert.equal(res.status, 429);
  assert.equal(res.ok, false);
  assert.equal(res.headers.get("retry-after"), "15");
  assert.equal(res.headers.get("etag"), '"abc123"');
  assert.equal(res.headers.get("content-type"), "image/png");
  const buf = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual([...buf], [...payloadBytes]);
});

test("Wave 1A: saveProfileSyncOpSignatures survives localStorage QuotaExceededError cleanly", async () => {
  const store = await import("../../../apps/web/src/store.mjs");
  const origLocalStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: () => {
      const err = new Error("QuotaExceededError");
      err.name = "QuotaExceededError";
      throw err;
    },
    removeItem: (k) => mem.delete(k),
  };
  try {
    store.clearProfileDataMemoryCache("quota-sigs");
    assert.doesNotThrow(() => {
      store.saveProfileSyncOpSignatures("quota-sigs", {
        "MANGA_FAVORITE|1|/a": "v2:12345678abcdef01:42",
      });
    });
    const loaded = store.loadProfileSyncOpSignatures("quota-sigs");
    assert.equal(loaded["MANGA_FAVORITE|1|/a"], "v2:12345678abcdef01:42");
  } finally {
    globalThis.localStorage = origLocalStorage;
  }
});

test("Wave 3: computeDeltaOpsWithTombstones emits delta tombstones for unfavorite, category, repo, and tracker removals", async () => {
  const { computeDeltaOpsWithTombstones } = await import("../../../apps/web/src/modules/syncManager.mjs");
  const buildOpKeyAndSig = (op) => {
    if (op.type === "MANGA_FAVORITE") {
      return { key: `MANGA_FAVORITE|${op.manga.source}|${op.manga.url}`, sig: JSON.stringify(op) };
    }
    if (op.type === "CATEGORY_UPSERT") {
      return { key: `CATEGORY_UPSERT|${op.categoryName}`, sig: JSON.stringify(op) };
    }
    return { key: `${op.type}|${op.opId}`, sig: JSON.stringify(op) };
  };

  const keptFav = { type: "MANGA_FAVORITE", manga: { source: 1, url: "/m/keep" }, favorite: true };
  const prevSigs = {
    "MANGA_FAVORITE|1|/m/keep": JSON.stringify(keptFav),
    "MANGA_FAVORITE|2|/m/unfav": "old-sig-unfav",
    "MANGA_CATEGORIES|2|/m/unfav": "old-sig-cats-unfav",
    "MANGA_CATEGORIES|1|/m/keep": "old-sig-cats-cleared",
    "CATEGORY_UPSERT|Action": "old-sig-cat",
    "PORTABLE_REPO_UPSERT|https://repo.example/index.json": "old-sig-repo",
    "TRACK_UPSERT|1|/m/keep|2": "old-sig-track",
  };

  const res = computeDeltaOpsWithTombstones({
    ops: [keptFav],
    prevSigs,
    buildOpKeyAndSig,
    deviceId: "web-dev-1",
    nowMs: 1_800_000_000_000,
  });

  assert.equal(res.requiresCompaction, false);
  assert.equal(res.removedCount, 6);
  const byType = new Map(res.changedOps.map((op) => [op.type, op]));
  assert.equal(byType.get("MANGA_FAVORITE")?.favorite, false);
  assert.equal(byType.get("MANGA_FAVORITE")?.manga?.url, "/m/unfav");
  assert.deepEqual(byType.get("MANGA_CATEGORIES")?.categoryNames, []);
  assert.equal(byType.get("MANGA_CATEGORIES")?.manga?.url, "/m/keep");
  assert.equal(byType.get("CATEGORY_DELETE")?.categoryName, "Action");
  assert.equal(byType.get("PORTABLE_REPO_DELETE")?.portableRepoUrl, "https://repo.example/index.json");
  assert.equal(byType.get("TRACK_DELETE")?.trackerId, 2);

  // Unknown removed keys fall back safely to full compaction
  const unknownRes = computeDeltaOpsWithTombstones({
    ops: [keptFav],
    prevSigs: { ...prevSigs, "HISTORY_UPSERT|1|/m/keep|/ch/1": "old-hist" },
    buildOpKeyAndSig,
    deviceId: "web-dev-1",
    nowMs: 1_800_000_000_000,
  });
  assert.equal(unknownRes.requiresCompaction, true);
});








