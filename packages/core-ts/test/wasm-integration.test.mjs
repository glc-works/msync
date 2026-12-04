import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as wasm from "../../../apps/web/wasm/msync_wasm.js";
import { createWasmBridge, unwrapEnvelope } from "../../../apps/web/src/wasmBridge.mjs";
import { ProfileSessionController, MsyncSyncClient } from "../src/index.mjs";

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
    e2eOptions: { secret: "top-secret-passphrase", saltHex },
    nowMs: 1733290001000,
  });

  assert.equal(head.snapshotFile, "snapshot-1.json.gz.mse1");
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
