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
