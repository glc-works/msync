import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as wasm from "../../../apps/web/wasm/msync_wasm.js";
import { createWasmBridge, unwrapEnvelope } from "../../../apps/web/src/wasmBridge.mjs";
import { ProfileSessionController, MsyncSyncClient, SourcePluginClient } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wasmPath = path.resolve(__dirname, "../../../apps/web/wasm/msync_wasm_bg.wasm");

wasm.initSync({ module: fs.readFileSync(wasmPath) });
const bridge = createWasmBridge(wasm);

test("Real Rust WASM + ProfileSessionController: Argon2id PIN, stealth vault routing, and background auto-lock", () => {
  let privacyEnabled = false;
  const session = new ProfileSessionController(bridge, null, (enabled) => {
    privacyEnabled = enabled;
  });

  // Add visible profile + stealth hidden NSFW profile
  const comicsId = session.addProfile({
    displayName: "Manhwa",
    allowNsfw: false,
    isHidden: false,
    flagSecure: false,
    e2eEncryptedSync: false,
    autoLockSeconds: 0,
    pin: null,
  });
  const secretId = session.addProfile({
    displayName: "Private Vault",
    allowNsfw: true,
    isHidden: true,
    flagSecure: true,
    e2eEncryptedSync: true,
    autoLockSeconds: 60,
    pin: "2580",
  });

  assert.ok(comicsId.startsWith("prof_"));
  assert.ok(secretId.startsWith("prof_"));
  // Hidden stealth profile must NOT appear in visibleProfiles
  assert.equal(session.visibleProfiles.length, 2);
  assert.equal(
    session.visibleProfiles.some((p) => p.profileId === secretId),
    false,
  );

  // Wrong PIN returns null without leaking stealth profile
  assert.equal(session.unlockByPin("0000"), null);
  assert.equal(session.activeProfile.profileId, "default");

  // Stealth PIN silently routes directly to the hidden vault and enables privacy mode
  const unlocked = session.unlockByPin("2580");
  assert.equal(unlocked.profileId, secretId);
  assert.equal(privacyEnabled, true);
  assert.equal(session.activeSyncDevicesPrefix, `profiles/${secretId}/devices`);

  // Backgrounding automatically returns to safe default profile and clears privacy mode
  assert.equal(session.onAppBackground(), true);
  assert.equal(session.activeProfile.profileId, "default");
  assert.equal(privacyEnabled, false);
});

test("Real Rust WASM + MsyncSyncClient: Gzip + XChaCha20-Poly1305 (.mse1) round-trip", async () => {
  const uploads = [];
  const client = new MsyncSyncClient({
    bridge,
    httpFetch: async (url, init) => {
      uploads.push({ url, body: init.body });
      return { ok: true, status: 201 };
    },
  });

  const ops = [
    {
      opId: "op_wasm_1",
      deviceId: "web-test",
      seq: 1,
      timestamp: 1733290000000,
      type: "MANGA_FAVORITE",
      manga: { source: 123, url: "/manga/solo" },
      mangaMeta: {
        title: "Solo Leveling",
        status: 0,
        workId: "msw_01",
        canonicalTags: ["action", "manhwa"],
      },
      favorite: true,
      favoriteAtMs: 1733290000000,
    },
  ];

  const saltHex = "00112233445566778899aabbccddeeff";
  const head = await client.pushSingleSnapshot({
    baseUrl: "https://dav.example.com/msync",
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: "profiles/prof_vault/devices",
    deviceId: "web-test",
    deviceName: "MSync Web PWA",
    ops,
    headSeq: 1,
    e2eOptions: { secret: "top-secret-passphrase", saltHex, format: "mse1" },
    nowMs: 1733290001000,
  });

  assert.equal(head.snapshotFile, "snapshot-00000001.jsonl.gz.mse1");
  assert.equal(uploads.length, 2);

  // Verify MSE1 magic header & full decrypt + gunzip round-trip through Rust WASM
  const cipherBytes = uploads[0].body;
  assert.equal(Buffer.from(cipherBytes.slice(0, 4)).toString("ascii"), "MSE1");
  const decryptedB64 = unwrapEnvelope(
    bridge.decryptE2ePayloadBase64("top-secret-passphrase", saltHex, Buffer.from(cipherBytes).toString("base64")),
  );
  const decodedOps = unwrapEnvelope(bridge.decodeSyncOpsGzipBase64(decryptedB64));
  assert.equal(decodedOps.length, 1);
  assert.equal(decodedOps[0].opId, "op_wasm_1");
});

test("Real Rust WASM canonical tag normalization & chapter parsing", () => {
  const komedi = unwrapEnvelope(bridge.canonicalizeTag("komedi"));
  assert.equal(komedi.id, "comedy");

  const ch = unwrapEnvelope(bridge.parseChapterNumber("Vol. 3 Bab 12.5"));
  assert.equal(ch.number, 12.5);
});

test("Real Rust WASM + MsyncSyncClient: two-way WebDAV PROPFIND pull, .mse1 decrypt, and LWW merge", async () => {
  const remoteFiles = new Map();
  const baseUrl = "https://dav.example.com/msync";
  const prefix = "profiles/prof_secret/devices";
  const saltHex = "00112233445566778899aabbccddeeff";
  const secret = "vault-passphrase";

  const mockFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    if (method === "PUT") {
      remoteFiles.set(url, init.body);
      return { ok: true, status: 201 };
    }
    if (method === "PROPFIND") {
      const xml = `<?xml version="1.0" encoding="utf-8"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/msync/${prefix}/</d:href></d:response>
          <d:response><d:href>/msync/${prefix}/android-peer/</d:href></d:response>
          <d:response><d:href>/msync/${prefix}/web-local/</d:href></d:response>
        </d:multistatus>`;
      return { ok: true, status: 207, text: async () => xml };
    }
    if (method === "GET") {
      const data = remoteFiles.get(url);
      if (!data) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")),
        arrayBuffer: async () => (data instanceof Uint8Array ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : Buffer.from(data)),
      };
    }
    return { ok: false, status: 405 };
  };

  const client = new MsyncSyncClient({ bridge, httpFetch: mockFetch });

  // Peer Android device pushes an encrypted snapshot
  await client.pushSingleSnapshot({
    baseUrl,
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: prefix,
    deviceId: "android-peer",
    deviceName: "Huawei Pura 70",
    ops: [
      {
        opId: "op_android_1",
        deviceId: "android-peer",
        seq: 1,
        timestamp: 1733291000000,
        type: "MANGA_FAVORITE",
        manga: { source: 42, url: "/manga/omniscient-reader" },
        mangaMeta: {
          title: "Omniscient Reader",
          status: 1,
          workId: "msw_orv",
          canonicalTags: ["action", "fantasy"],
        },
        favorite: true,
        favoriteAtMs: 1733291000000,
      },
    ],
    headSeq: 1,
    e2eOptions: { secret, saltHex },
    nowMs: 1733291000000,
  });

  // Local Web client pulls & merges from remote peers
  const merged = await client.pullAndMergeWebdavPeers({
    baseUrl,
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: prefix,
    localDeviceId: "web-local",
    e2eOptions: { secret, saltHex },
  });

  assert.equal(merged.peersSynced.length, 1);
  assert.equal(merged.peersSynced[0].deviceId, "android-peer");
  assert.equal(merged.totalApplied, 1);
  assert.equal(merged.ops[0].mangaMeta.title, "Omniscient Reader");
});

test("Real Rust WASM 2-way .tachibk export -> import round-trip & MSE2 Android E2E compatibility", () => {
  const exportedBytes = bridge.exportTachibkBytes(
    JSON.stringify([
      {
        workId: "msw_test_1",
        canonicalTitle: "Frieren: Beyond Journey's End",
        author: "Kanehito Yamada",
        canonicalTags: ["fantasy", "adventure"],
        externalIds: { anilist: 118586, mal: 126287 },
        sourceBindings: [{ sourceId: 777, url: "/manga/frieren", sourceName: "MangaDex" }],
      },
    ]),
    1733292000000,
  );
  assert.ok(exportedBytes instanceof Uint8Array);
  assert.equal(exportedBytes[0], 0x1f);
  assert.equal(exportedBytes[1], 0x8b);

  const imported = unwrapEnvelope(bridge.importTachibkBytes(exportedBytes, "web-roundtrip", 1733292001000));
  assert.equal(imported.works.length, 1);
  assert.equal(imported.works[0].titles.canonical, "Frieren: Beyond Journey's End");
  assert.equal(imported.works[0].externalIds.anilist, 118586);
  assert.equal(imported.works[0].externalIds.mal, 126287);

  // Verify MSE2 (PBKDF2 + AES-256-GCM) encrypt -> auto-detected decrypt round-trip
  const plainB64 = Buffer.from("hello-android-mse2").toString("base64");
  const mse2B64 = unwrapEnvelope(bridge.encryptE2eMse2Base64("shared-passphrase", plainB64));
  const rawMse2 = Buffer.from(mse2B64, "base64");
  assert.equal(rawMse2.subarray(0, 4).toString("ascii"), "MSE2");
  const decB64 = unwrapEnvelope(bridge.decryptE2ePayloadBase64("shared-passphrase", "", mse2B64));
  assert.equal(Buffer.from(decB64, "base64").toString("utf8"), "hello-android-mse2");
});

test("Real Rust WASM S3 SigV4 2-way MSE2 push + pull/merge and Android OpFileEntry objects", async () => {
  const remoteObjects = new Map();
  const baseUrl = "https://r2.example.com/my-bucket/msync";
  const prefix = "profiles/prof_paired_99/devices";

  const mockS3Fetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const parsed = new URL(url);
    assert.ok(init.headers?.Authorization?.startsWith("AWS4-HMAC-SHA256 "), "Every S3 call must be SigV4 signed");
    const key = parsed.pathname.replace(/^\/my-bucket\//, "");

    if (method === "PUT") {
      remoteObjects.set(key, init.body);
      return { ok: true, status: 200 };
    }
    if (method === "GET" && parsed.searchParams.get("list-type") === "2") {
      const listPrefix = parsed.searchParams.get("prefix") || "";
      const entries = Array.from(remoteObjects.keys())
        .filter((k) => k.startsWith(listPrefix))
        .map((k) => `<Contents><Key>${k}</Key></Contents>`)
        .join("");
      return {
        ok: true,
        status: 200,
        text: async () => `<ListBucketResult>${entries}</ListBucketResult>`,
      };
    }
    if (method === "GET") {
      const data = remoteObjects.get(key);
      if (!data) return { ok: false, status: 404 };
      return {
        ok: true,
        status: 200,
        json: async () => JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")),
        arrayBuffer: async () =>
          data instanceof Uint8Array
            ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
            : Buffer.from(data),
      };
    }
    return { ok: false, status: 405 };
  };

  const client = new MsyncSyncClient({ bridge, httpFetch: mockS3Fetch });
  const head = await client.pushSingleSnapshotS3({
    baseUrl,
    region: "auto",
    accessKey: "AKIA_TEST",
    secretKey: "SECRET_TEST",
    devicesPrefix: prefix,
    deviceId: "android-peer",
    deviceName: "Android S3 Peer",
    ops: [
      {
        opId: "op_s3_1",
        deviceId: "android-peer",
        seq: 1,
        timestamp: 1733293000000,
        type: "MANGA_FAVORITE",
        manga: { source: 99, url: "/manga/solo-leveling" },
        mangaMeta: { title: "Solo Leveling", status: 1, workId: "msw_sl", canonicalTags: ["action"] },
        favorite: true,
        favoriteAtMs: 1733293000000,
      },
    ],
    headSeq: 1,
    e2eOptions: { secret: "r2-vault-pass" },
    nowMs: 1733293000000,
  });

  // Default E2E push must now produce .jsonl.gz.mse2 (interoperable with Android mihon-sync v0.21.3-sync.13+)
  assert.ok(head.snapshotFile.endsWith(".jsonl.gz.mse2"), `Expected .mse2, got ${head.snapshotFile}`);

  // Also inject an Android-style OpFileEntry object into head.opFiles to verify object-entry parsing
  const deltaOp = [
    {
      opId: "op_s3_2",
      deviceId: "android-peer",
      seq: 2,
      timestamp: 1733293005000,
      type: "MANGA_FAVORITE",
      manga: { source: 99, url: "/manga/tower-of-god" },
      mangaMeta: { title: "Tower of God", status: 1, workId: "msw_tog", canonicalTags: ["fantasy"] },
      favorite: true,
      favoriteAtMs: 1733293005000,
    },
  ];
  const deltaGzipB64 = unwrapEnvelope(bridge.encodeSyncOpsGzipBase64(JSON.stringify(deltaOp)));
  const deltaMse2B64 = unwrapEnvelope(bridge.encryptE2eMse2Base64("r2-vault-pass", deltaGzipB64));
  remoteObjects.set(`msync/${prefix}/android-peer/ops/00000002-00000002.jsonl.gz.mse2`, Buffer.from(deltaMse2B64, "base64"));
  head.headSeq = 2;
  head.opFiles = [{ file: "ops/00000002-00000002.jsonl.gz.mse2", startSeq: 2, endSeq: 2, count: 1 }];
  remoteObjects.set(`msync/${prefix}/android-peer/head.json`, JSON.stringify(head));

  const merged = await client.pullAndMergeS3Peers({
    baseUrl,
    region: "auto",
    accessKey: "AKIA_TEST",
    secretKey: "SECRET_TEST",
    devicesPrefix: prefix,
    localDeviceId: "web-local",
    e2eOptions: { secret: "r2-vault-pass" },
  });

  assert.equal(merged.peersSynced.length, 1);
  assert.equal(merged.totalApplied, 2);
  const titles = Object.values(merged.state.manga).map((m) => m.meta.title).sort();
  assert.deepEqual(titles, ["Solo Leveling", "Tower of God"]);
});

test("Real Rust WASM supports cross-device custom profileId pairing and rejects duplicates", () => {
  const session = new ProfileSessionController(bridge);
  const id = session.addProfile({
    displayName: "Paired Android Vault",
    profileId: "prof_android_sync_42",
    pin: "4242",
    isHidden: true,
    allowNsfw: true,
    e2eEncryptedSync: true,
  });
  assert.equal(id, "prof_android_sync_42");
  const unlocked = session.unlockByPin("4242");
  assert.equal(unlocked.profileId, "prof_android_sync_42");
  assert.equal(session.activeSyncDevicesPrefix, "profiles/prof_android_sync_42/devices");

  assert.throws(() => {
    session.addProfile({
      displayName: "Duplicate",
      profileId: "prof_android_sync_42",
    });
  }, /Invalid or duplicate profileId/);
});

test("Real Rust WASM packCbzBytes -> inspectCbzBytes -> readCbzEntryBytes with natural sort, ComicInfo.xml, and msync.json", () => {
  const pages = [
    { name: "10.jpg", dataBase64: Buffer.from("JPEG_PAGE_10").toString("base64") },
    { name: "2.jpg", dataBase64: Buffer.from("JPEG_PAGE_02").toString("base64") },
    { name: "1.jpg", dataBase64: Buffer.from("JPEG_PAGE_01").toString("base64") },
  ];
  const meta = {
    workId: "msw_cbz_test_1",
    seriesTitle: "Frieren",
    chapterTitle: "Chapter 12.5",
    chapterNumber: 12.5,
    canonicalTags: ["fantasy", "adventure"],
  };

  const cbzBytes = bridge.packCbzBytes(JSON.stringify(pages), JSON.stringify(meta));
  assert.ok(cbzBytes instanceof Uint8Array);
  assert.equal(cbzBytes[0], 0x50); // 'P'
  assert.equal(cbzBytes[1], 0x4b); // 'K'

  const info = unwrapEnvelope(bridge.inspectCbzBytes(cbzBytes));
  assert.deepEqual(info.pages, ["0001.jpg", "0002.jpg", "0003.jpg"]);
  assert.equal(info.meta.workId, "msw_cbz_test_1");
  assert.equal(info.meta.seriesTitle, "Frieren");
  assert.equal(info.meta.chapterNumber, 12.5);

  // Natural sort must place 1.jpg -> 0001.jpg, 2.jpg -> 0002.jpg, 10.jpg -> 0003.jpg
  assert.equal(Buffer.from(bridge.readCbzEntryBytes(cbzBytes, "0001.jpg")).toString("utf8"), "JPEG_PAGE_01");
  assert.equal(Buffer.from(bridge.readCbzEntryBytes(cbzBytes, "0002.jpg")).toString("utf8"), "JPEG_PAGE_02");
  assert.equal(Buffer.from(bridge.readCbzEntryBytes(cbzBytes, "0003.jpg")).toString("utf8"), "JPEG_PAGE_10");

  const comicInfo = Buffer.from(bridge.readCbzEntryBytes(cbzBytes, "ComicInfo.xml")).toString("utf8");
  assert.ok(comicInfo.includes("<Series>Frieren</Series>"));
  assert.ok(comicInfo.includes("<Number>12.5</Number>"));
});

test("Real Rust WASM matchCanonicalWork returns AUTO_LINK, SUGGEST_MERGE, and CREATE_NEW", () => {
  const existing = [
    {
      workId: "msw_frieren",
      titles: { canonical: "Sousou no Frieren", localized: {}, alt: [] },
      properties: { authors: ["Kanehito Yamada"], artists: [] },
      canonicalTags: ["fantasy"],
      externalIds: { anilist: 118586 },
      sourceBindings: [{ sourceId: 10, url: "/manga/frieren" }],
      provenance: "SOURCE_RAW",
    },
  ];

  // Exact external ID match -> AUTO_LINK
  const autoLink = unwrapEnvelope(
    bridge.matchCanonicalWork(
      JSON.stringify({
        existing,
        candidateTitle: "Frieren: Beyond Journey's End",
        candidateAuthor: null,
        candidateIds: { anilist: 118586 },
        candidateBinding: { sourceId: 99, url: "/other/frieren" },
      }),
    ),
  );
  assert.equal(autoLink.decision, "AUTO_LINK");
  assert.equal(autoLink.workId, "msw_frieren");

  // Normalized title + author match without shared IDs -> SUGGEST_MERGE
  const suggest = unwrapEnvelope(
    bridge.matchCanonicalWork(
      JSON.stringify({
        existing,
        candidateTitle: "sousou no frieren!",
        candidateAuthor: "Kanehito Yamada",
        candidateIds: {},
        candidateBinding: null,
      }),
    ),
  );
  assert.equal(suggest.decision, "SUGGEST_MERGE");
  assert.equal(suggest.workId, "msw_frieren");

  // Unrelated work -> CREATE_NEW
  const createNew = unwrapEnvelope(
    bridge.matchCanonicalWork(
      JSON.stringify({
        existing,
        candidateTitle: "Kingdom",
        candidateAuthor: "Yasuhisa Hara",
        candidateIds: {},
        candidateBinding: null,
      }),
    ),
  );
  assert.equal(createNew.decision, "CREATE_NEW");
});

test("Real Rust WASM enrichWorksFromCatalog enriches SOURCE_RAW works from anchor-snapshot.json while preserving USER_OVERRIDE", () => {
  const snapshotPath = path.resolve(__dirname, "../../../apps/web/catalog/anchor-snapshot.json");
  const catalog = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  assert.ok(Array.isArray(catalog.entries) && catalog.entries.length >= 10);

  const works = [
    {
      workId: "msw_raw_solo",
      titles: { canonical: "Na Honjaman Level Up", localized: {}, alt: [] },
      properties: { authors: [], artists: [] },
      canonicalTags: [],
      externalIds: {},
      sourceBindings: [{ sourceId: 1, url: "/m/solo" }],
      provenance: "SOURCE_RAW",
    },
    {
      workId: "msw_custom_frieren",
      titles: { canonical: "My Favorite Elf Story", localized: {}, alt: [] },
      properties: { authors: ["Kanehito Yamada"], artists: [] },
      canonicalTags: ["cozy"],
      externalIds: { anilist: 118586 },
      sourceBindings: [{ sourceId: 2, url: "/m/frieren" }],
      provenance: "USER_OVERRIDE",
    },
  ];

  const enriched = unwrapEnvelope(bridge.enrichWorksFromCatalog(JSON.stringify({ works, catalog })));
  assert.equal(enriched.enrichedCount, 2);

  // SOURCE_RAW upgraded cleanly via alt title lookup
  const solo = enriched.works[0];
  assert.equal(solo.titles.canonical, "Solo Leveling");
  assert.equal(solo.externalIds.anilist, 105398);
  assert.equal(solo.externalIds.mal, 121496);
  assert.equal(solo.properties.originFormat, "MANHWA");
  assert.equal(solo.provenance, "CURATED_CATALOG");

  // USER_OVERRIDE keeps custom title/tags/provenance while absorbing missing MAL ID
  const frieren = enriched.works[1];
  assert.equal(frieren.titles.canonical, "My Favorite Elf Story");
  assert.equal(frieren.provenance, "USER_OVERRIDE");
  assert.equal(frieren.externalIds.mal, 126287);
  assert.ok(frieren.canonicalTags.includes("cozy"));
});

test("Real Rust WASM pairDownloads matches offline archives by metadata and normalized title without extra collision", () => {
  const works = [
    {
      workId: "msw_solo",
      titles: { canonical: "Solo Leveling", localized: {}, alt: ["Na Honjaman Level Up"] },
      properties: { authors: ["Chugong"], artists: [] },
      canonicalTags: ["action"],
      externalIds: { anilist: 105398 },
      sourceBindings: [{ sourceId: 10, url: "/m/solo" }],
      provenance: "CURATED_CATALOG",
    },
  ];
  const candidates = [
    {
      path: "/downloads/Local/solo_ch12.cbz",
      seriesFolder: "Misc",
      chapterFolder: "solo_ch12",
      meta: {
        workId: "msw_solo",
        seriesTitle: "Solo Leveling",
        chapterTitle: "Vol. 2 Bab 12.5",
        canonicalTags: [],
      },
    },
    {
      path: "/downloads/MangaDex/Na Honjaman Level Up/Extra Omake",
      seriesFolder: "Na Honjaman Level Up",
      chapterFolder: "Extra Omake",
      meta: null,
    },
  ];

  const paired = unwrapEnvelope(bridge.pairDownloads(JSON.stringify({ candidates, works })));
  assert.equal(paired.length, 2);
  assert.equal(paired[0].confidence, "EXACT_METADATA");
  assert.equal(paired[0].workId, "msw_solo");
  assert.equal(paired[0].chapterVolume, 2);
  assert.equal(paired[0].chapterNumber, 12.5);
  assert.equal(paired[0].isExtra, false);

  assert.equal(paired[1].confidence, "TITLE_CHAPTER_MATCH");
  assert.equal(paired[1].workId, "msw_solo");
  assert.equal(paired[1].isExtra, true);
  assert.equal(paired[1].chapterNumber, undefined);
});

test("Real Rust WASM WORK_MERGE and WORK_SPLIT Sync v1 events replicate deterministically while preserving chapter progress", () => {
  const ops = [
    {
      opId: "fav-1",
      deviceId: "dev-a",
      seq: 1,
      timestamp: 1000,
      type: "MANGA_FAVORITE",
      manga: { source: 1, url: "/m/1" },
      mangaMeta: { title: "Work A", status: 1, workId: "msw_a" },
      favorite: true,
      favoriteAtMs: 1000,
    },
    {
      opId: "fav-2",
      deviceId: "dev-a",
      seq: 2,
      timestamp: 1001,
      type: "MANGA_FAVORITE",
      manga: { source: 2, url: "/m/2" },
      mangaMeta: { title: "Work B", status: 1, workId: "msw_b" },
      favorite: true,
      favoriteAtMs: 1001,
    },
    {
      opId: "ch-2",
      deviceId: "dev-a",
      seq: 3,
      timestamp: 1002,
      type: "CHAPTER_PROGRESS",
      manga: { source: 2, url: "/m/2" },
      chapter: { url: "/c/5", name: "Ch. 5", chapterNumber: 5 },
      read: true,
      bookmark: false,
      lastPageRead: 22,
    },
    {
      opId: "wm-1",
      deviceId: "dev-a",
      seq: 4,
      timestamp: 2000,
      type: "WORK_MERGE",
      primaryWorkId: "msw_a",
      absorbedWorkId: "msw_b",
    },
  ];

  const emptyState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} };
  const afterMerge = unwrapEnvelope(bridge.applySyncBatch(JSON.stringify({ state: emptyState, ops })));
  assert.equal(afterMerge.state.workMerges.msw_b.primaryWorkId, "msw_a");
  assert.equal(afterMerge.state.manga["2|/m/2"].meta.workId, "msw_a");
  assert.equal(afterMerge.state.chapters["2|/m/2|/c/5"].lastPageRead, 22);

  // Split binding 2|/m/2 back into msw_b at ts=3000 -> merge removed, progress preserved
  const afterSplit = unwrapEnvelope(
    bridge.applySyncBatch(
      JSON.stringify({
        state: afterMerge.state,
        ops: [
          {
            opId: "ws-1",
            deviceId: "dev-b",
            seq: 5,
            timestamp: 3000,
            type: "WORK_SPLIT",
            primaryWorkId: "msw_a",
            absorbedWorkId: "msw_b",
            splitWorkId: "msw_b",
            splitTitle: "Work B Restored",
            manga: { source: 2, url: "/m/2" },
          },
        ],
      }),
    ),
  );
  assert.equal(afterSplit.state.workMerges.msw_b, undefined);
  assert.equal(afterSplit.state.manga["2|/m/2"].meta.workId, "msw_b");
  assert.equal(afterSplit.state.chapters["2|/m/2|/c/5"].lastPageRead, 22);
});

test("Real Rust WASM + SourcePluginClient: Ed25519 BYOR repo, SHA-256 bundle, HTML selectors, NSFW isolation & Cloudflare detection", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  // Extract raw 32-byte Ed25519 public key from SPKI DER (last 32 bytes)
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubKeyHex = Buffer.from(spki.subarray(spki.length - 32)).toString("hex");

  const sfwBundle = {
    kind: "declarative_html",
    manifest: {
      pluginId: "community-html-id",
      name: "Community HTML Reader",
      lang: "id",
      version: "1.2.0",
      abiVersion: 1,
      isNsfw: false,
      allowedHosts: ["reader.example.org", "cdn.reader.example.org"],
      maxRequestsPerMinute: 30,
    },
    baseUrl: "https://reader.example.org",
    searchUrlTemplate: "https://reader.example.org/search?q={query}&page={page}",
    chaptersUrlTemplate: "https://reader.example.org/series/{mangaId}",
    pagesUrlTemplate: "https://reader.example.org/read/{chapterId}",
    search: {
      item: "article.card",
      title: "h3.title",
      url: "a.link",
      author: ".author",
      cover: "img.cover",
      tags: ".genre",
      nextPage: "a.next-page",
    },
    chapters: {
      item: "li.ch-row",
      name: "a.ch-link",
      url: "a.ch-link",
      scanlator: ".group",
    },
    pages: {
      image: "#reader img.page",
    },
    headers: {
      Referer: "https://reader.example.org/",
    },
  };
  const sfwBundleJson = JSON.stringify(sfwBundle);
  const sfwSha256 = crypto.createHash("sha256").update(sfwBundleJson).digest("hex");

  const nsfwBundle = {
    ...sfwBundle,
    manifest: {
      ...sfwBundle.manifest,
      pluginId: "community-nsfw-id",
      name: "Community Mature",
      isNsfw: true,
    },
  };
  const nsfwBundleJson = JSON.stringify(nsfwBundle);
  const nsfwSha256 = crypto.createHash("sha256").update(nsfwBundleJson).digest("hex");

  const repoIndex = {
    schemaVersion: 1,
    repoId: "keiyoushi-style-portable",
    name: "Portable Community Repo",
    website: "https://repo.example.org",
    signingKeyHex: pubKeyHex,
    updatedAtMs: 1733300000000,
    plugins: [
      {
        manifest: sfwBundle.manifest,
        kind: "declarative_html",
        pluginUrl: "https://repo.example.org/plugins/community-html-id.msync-src.json",
        sha256Hex: sfwSha256,
      },
      {
        manifest: nsfwBundle.manifest,
        kind: "declarative_html",
        pluginUrl: "https://repo.example.org/plugins/community-nsfw-id.msync-src.json",
        sha256Hex: nsfwSha256,
      },
    ],
  };
  const payloadJson = JSON.stringify(repoIndex);
  const signatureHex = crypto.sign(null, Buffer.from(payloadJson, "utf8"), privateKey).toString("hex");
  const signedIndex = { payloadJson, signatureHex };

  const routes = new Map([
    ["https://repo.example.org/index.json", { status: 200, body: JSON.stringify(signedIndex) }],
    ["https://repo.example.org/plugins/community-html-id.msync-src.json", { status: 200, body: sfwBundleJson }],
    [
      "https://reader.example.org/search?q=solo%20leveling&page=1",
      {
        status: 200,
        body: `<html><body>
          <article class="card">
            <a class="link" href="/series/solo-leveling"><h3 class="title">Solo Leveling</h3></a>
            <span class="author">Chugong</span>
            <img class="cover" data-src="https://cdn.reader.example.org/covers/solo.webp" />
            <span class="genre">Aksi</span>
            <span class="genre">Fantasi</span>
          </article>
          <a class="next-page" href="/search?q=solo&page=2">Next</a>
        </body></html>`,
      },
    ],
    [
      "https://reader.example.org/series/solo-leveling",
      {
        status: 200,
        body: `<ul>
          <li class="ch-row"><a class="ch-link" href="/read/solo-12-5">Bab 12.5 — Extra</a><span class="group">IDScan</span></li>
        </ul>`,
      },
    ],
    [
      "https://reader.example.org/read/solo-12-5",
      {
        status: 200,
        body: `<div id="reader">
          <img class="page" data-lazy-src="https://cdn.reader.example.org/p1.webp" />
          <img class="page" src="/img/p2.webp" />
        </div>`,
      },
    ],
    [
      "https://reader.example.org/search?q=cloudflare&page=1",
      {
        status: 403,
        body: "<html><title>Just a moment...</title><div class='cf-challenge'>Verify</div></html>",
      },
    ],
  ]);

  const mockFetch = async (url) => {
    const hit = routes.get(url);
    if (!hit) return { ok: false, status: 404, text: async () => "not found" };
    return { ok: hit.status >= 200 && hit.status < 300, status: hit.status, text: async () => hit.body };
  };

  const client = new SourcePluginClient({ bridge, httpFetch: mockFetch });

  // 1. Standard SFW profile verifies Ed25519 signature and hides NSFW plugin
  const sfwRepo = await client.fetchAndVerifyRepo({
    indexUrl: "https://repo.example.org/index.json",
    expectedSigningKeyHex: pubKeyHex,
    allowNsfw: false,
  });
  assert.equal(sfwRepo.repo.repoId, "keiyoushi-style-portable");
  assert.equal(sfwRepo.repo.plugins.length, 1);
  assert.equal(sfwRepo.repo.plugins[0].manifest.pluginId, "community-html-id");

  // 2. Vault NSFW profile sees both plugins
  const vaultRepo = await client.fetchAndVerifyRepo({
    indexUrl: "https://repo.example.org/index.json",
    expectedSigningKeyHex: pubKeyHex,
    allowNsfw: true,
  });
  assert.equal(vaultRepo.repo.plugins.length, 2);

  // 3. Wrong pinned Ed25519 key is rejected
  await assert.rejects(
    client.fetchAndVerifyRepo({
      indexUrl: "https://repo.example.org/index.json",
      expectedSigningKeyHex: "0".repeat(64),
      allowNsfw: false,
    }),
    /pinned trust key/i,
  );

  // 4. Fetch & SHA-256 verify plugin bundle (+ reject tampered hash)
  const verifiedBundle = await client.fetchAndVerifyPluginBundle({
    pluginUrl: sfwRepo.repo.plugins[0].pluginUrl,
    expectedSha256Hex: sfwRepo.repo.plugins[0].sha256Hex,
  });
  assert.equal(verifiedBundle.kind, "declarative_html");
  assert.equal(verifiedBundle.sha256Hex, sfwSha256);

  await assert.rejects(
    client.fetchAndVerifyPluginBundle({
      pluginUrl: sfwRepo.repo.plugins[0].pluginUrl,
      expectedSha256Hex: "f".repeat(64),
    }),
    /SHA-256 mismatch/i,
  );

  // 5. Full Declarative HTML Search -> Chapters -> Pages inside Rust WASM
  const search = await client.search({
    bundle: verifiedBundle.bundle,
    allowNsfw: false,
    query: "solo leveling",
    page: 1,
  });
  assert.equal(search.hasNextPage, true);
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].title, "Solo Leveling");
  assert.deepEqual(search.items[0].canonicalTags, ["action", "fantasy"]);
  assert.equal(search.items[0].thumbnailUrl, "https://cdn.reader.example.org/covers/solo.webp");

  const chapters = await client.chapters({
    bundle: verifiedBundle.bundle,
    allowNsfw: false,
    mangaId: search.items[0].id,
  });
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].chapterNumber, 12.5);
  assert.equal(chapters[0].scanlator, "IDScan");

  const pages = await client.pages({
    bundle: verifiedBundle.bundle,
    allowNsfw: false,
    chapterId: chapters[0].id,
  });
  assert.deepEqual(pages.pageUrls, [
    "https://cdn.reader.example.org/p1.webp",
    "https://reader.example.org/img/p2.webp",
  ]);

  // 6. Cloudflare challenge surfaces ChallengeRequired without bypassing
  await assert.rejects(
    client.search({
      bundle: verifiedBundle.bundle,
      allowNsfw: false,
      query: "cloudflare",
      page: 1,
    }),
    /WebView verification required/i,
  );

  // 7. Standard profile blocks NSFW plugin execution inside Rust WASM
  await assert.rejects(
    client.search({
      bundle: nsfwBundle,
      allowNsfw: false,
      query: "test",
      page: 1,
    }),
    /NSFW source .* is blocked/i,
  );
});

test("Real Rust WASM + SourcePluginClient: Tier-3 wasmi sandboxed WASM GraphQL POST plugin executes inside browser WASM", async () => {
  const tier3Bundle = {
    kind: "wasm_sandbox",
    manifest: {
      pluginId: "example-wasm-graphql",
      name: "Example WASM GraphQL (Template)",
      lang: "en",
      version: "1.0.0",
      abiVersion: 1,
      isNsfw: false,
      allowedHosts: ["api.example.org", "cdn.example.org"],
      maxRequestsPerMinute: 30,
    },
    wasmBase64:
      "AGFzbQEAAAABDAJgAX8Bf2ACf38BfgMEAwABAQUDAQABB0UEBm1lbW9yeQIAC21zeW5jX2FsbG9jAAATbXN5bmNfYnVpbGRfcmVxdWVzdAABFG1zeW5jX3BhcnNlX3Jlc3BvbnNlAAIKHgMGAEGAgAELCgBCmYGAgICAAQsKAEKLgoCAgIAECwuzAwIAQYAIC5kBeyJtZXRob2QiOiJQT1NUIiwidXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5vcmcvZ3JhcGhxbCIsImhlYWRlcnMiOnsiY29udGVudC10eXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LCJib2R5Ijoie1wicXVlcnlcIjpcInsgY2F0YWxvZyB7IGlkIHRpdGxlIH0gfVwifSJ9AEGAIAuLAnsia2luZCI6InNlYXJjaCIsInBhZ2UiOnsiaGFzTmV4dFBhZ2UiOmZhbHNlLCJpdGVtcyI6W3siaWQiOiJkZW1vLTEiLCJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLm9yZy9zZXJpZXMvZGVtby0xIiwidGl0bGUiOiJFeGFtcGxlIFdBU00gU2VyaWVzIiwiYXV0aG9yIjoiVGVtcGxhdGUgQXV0aG9yIiwidGh1bWJuYWlsVXJsIjoiaHR0cHM6Ly9jZG4uZXhhbXBsZS5vcmcvY292ZXIud2VicCIsImNhbm9uaWNhbFRhZ3MiOlsiRmFudGFzeSIsIkFkdmVudHVyZSJdfV19fQ==",
    maxFuel: 5000000,
    maxMemoryPages: 64,
  };

  let capturedMethod = null;
  let capturedBody = null;
  const mockFetch = async (url, init = {}) => {
    capturedMethod = init.method;
    capturedBody = init.body;
    assert.equal(url, "https://api.example.org/graphql");
    return { ok: true, status: 200, text: async () => "{}" };
  };

  const client = new SourcePluginClient({ bridge, httpFetch: mockFetch });
  const verified = client.verifyPluginBundleJson(JSON.stringify(tier3Bundle));
  assert.equal(verified.kind, "wasm_sandbox");

  const page = await client.search({
    bundle: verified.bundle,
    allowNsfw: false,
    query: "demo",
    page: 1,
  });
  assert.equal(capturedMethod, "POST");
  assert.match(capturedBody, /catalog/);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, "Example WASM Series");
  assert.deepEqual(page.items[0].canonicalTags, ["fantasy", "adventure"]);
});

test("Real Rust WASM v0.5.1 cross-repo golden contract: coreInfo, JSONL + legacy array Sync v1, latestUrlTemplate & errorCode", async () => {
  const zlib = await import("node:zlib");

  // 1. Introspection: v0.5.1, schemaVersion 1, browser WASM omits aidoku_aix
  const info = unwrapEnvelope(bridge.coreInfo());
  assert.equal(info.version, "0.5.1");
  assert.equal(info.schemaVersion, 1);
  assert.equal(info.pluginAbiVersion, 1);
  assert.ok(info.capabilities.includes("sync_v1_jsonl"));
  assert.ok(info.capabilities.includes("sync_v1_array_compat"));
  assert.ok(info.capabilities.includes("plugin_action_filters"));
  assert.ok(info.capabilities.includes("structured_error_codes"));
  assert.ok(!info.capabilities.includes("aidoku_aix"));

  // 2. Sync v1 canonical Gzipped JSONL encoding + forward-compatible ops + WORK_MERGE aliases
  const ops = [
    {
      opId: "c-1",
      deviceId: "mihon-android-1",
      seq: 1,
      timestamp: 1733400000000,
      type: "TRACK_UPSERT",
      manga: { source: 1, url: "/m/solo" },
    },
    {
      opId: "c-2",
      deviceId: "mihon-android-1",
      seq: 2,
      timestamp: 1733400001000,
      type: "PORTABLE_REPO_UPSERT",
    },
    {
      opId: "c-3",
      deviceId: "mihon-android-1",
      seq: 3,
      timestamp: 1733400002000,
      type: "WORK_MERGE",
      targetWorkId: "wrk-primary",
      sourceWorkId: "wrk-dup",
    },
  ];
  const gzB64 = unwrapEnvelope(bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
  const rawJsonl = zlib.gunzipSync(Buffer.from(gzB64, "base64")).toString("utf8").trim();
  const lines = rawJsonl.split("\n");
  assert.equal(lines.length, 3, "Sync v1 canonical payload must be JSONL (1 op per line)");
  assert.ok(!rawJsonl.startsWith("["), "Sync v1 canonical payload must not be a JSON array");

  const decoded = unwrapEnvelope(bridge.decodeSyncOpsGzipBase64(gzB64));
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0].type, "TRACK_UPSERT");
  assert.equal(decoded[1].type, "PORTABLE_REPO_UPSERT");
  assert.equal(decoded[2].primaryWorkId, "wrk-primary");
  assert.equal(decoded[2].absorbedWorkId, "wrk-dup");

  // 3. Backward-compatible decoding of legacy gzipped JSON array payloads
  const legacyGz = zlib
    .gzipSync(
      Buffer.from(
        JSON.stringify([
          { opId: "leg-1", deviceId: "web-old", seq: 1, timestamp: 1000, type: "MANGA_FAVORITE", favorite: true },
        ]),
        "utf8",
      ),
    )
    .toString("base64");
  const legacyDecoded = unwrapEnvelope(bridge.decodeSyncOpsGzipBase64(legacyGz));
  assert.equal(legacyDecoded.length, 1);
  assert.equal(legacyDecoded[0].opId, "leg-1");

  // 4. latestUrlTemplate routing + structured errorCode on NSFW block
  const htmlBundle = {
    kind: "declarative_html",
    manifest: {
      pluginId: "id.latest-demo",
      name: "Latest Demo",
      lang: "id",
      version: "1.0.0",
      abiVersion: 1,
      isNsfw: false,
      allowedHosts: ["demo.example.org"],
      maxRequestsPerMinute: 30,
    },
    baseUrl: "https://demo.example.org",
    searchUrlTemplate: "https://demo.example.org/search?q={query}&page={page}",
    popularUrlTemplate: "https://demo.example.org/popular?page={page}",
    latestUrlTemplate: "https://demo.example.org/latest?page={page}",
    search: { item: "article.card", title: "h3", url: "a[href]" },
    chapters: { item: "li", name: "a", url: "a[href]" },
    pages: { image: "img" },
  };

  let fetchedUrl = null;
  const pluginClient = new SourcePluginClient({
    bridge,
    httpFetch: async (url) => {
      fetchedUrl = url;
      return {
        ok: true,
        status: 200,
        text: async () =>
          `<html><body><article class="card"><a href="/m/latest-1"><h3>Latest Hit</h3></a></article></body></html>`,
      };
    },
  });
  const latestPage = await pluginClient.latest({ bundle: htmlBundle, allowNsfw: false, page: 2 });
  assert.equal(fetchedUrl, "https://demo.example.org/latest?page=2");
  assert.equal(latestPage.items[0].title, "Latest Hit");

  const nsfwBundle = {
    ...htmlBundle,
    manifest: { ...htmlBundle.manifest, pluginId: "id.nsfw-demo", isNsfw: true },
  };
  await assert.rejects(
    () => pluginClient.search({ bundle: nsfwBundle, allowNsfw: false, query: "x" }),
    (err) => err.code === "NSFW_BLOCKED",
  );
});







