import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ProfileSessionController } from "../src/profileSession.mjs";
import { MsyncSyncClient } from "../src/syncClient.mjs";
import { createSyncManager } from "../../../apps/web/src/modules/syncManager.mjs";
import {
  clearProfileDataMemoryCache,
  loadProfileLibrary,
  loadProfilePeerHeads,
  loadProfileSyncConfig,
  saveProfileLibrary,
  saveProfileSyncConfig,
} from "../../../apps/web/src/store.mjs";
import { createWasmBridge } from "../../../apps/web/src/wasmBridge.mjs";
import * as wasmMod from "../../../apps/web/wasm/msync_wasm.js";

await wasmMod.default({
  module_or_path: fs.readFileSync(
    fileURLToPath(new URL("../../../apps/web/wasm/msync_wasm_bg.wasm", import.meta.url)),
  ),
});
const bridge = createWasmBridge(wasmMod);

const ROOT = "https://dav.example/msync";
const MAIN_CONNECTION = { backend: "webdav", baseUrl: ROOT, username: "reader", password: "pw", headSeq: 0 };
const VAULT_ID = "prof_vault_1";
const VAULT_WORK = {
  workId: "w-vault",
  canonicalTitle: "Vault Title",
  canonicalTags: [],
  categories: [],
  externalIds: {},
  sourceBindings: [{ sourceId: 1, url: "/vault/1" }],
};
const MAIN_WORK = {
  ...VAULT_WORK,
  workId: "w-main",
  canonicalTitle: "Main Title",
  sourceBindings: [{ sourceId: 1, url: "/main/1" }],
};

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

/** WebDAV server shared by every device in a test. `onRequest` runs before each reply. */
function createServer() {
  const files = new Map();
  const server = { files, onRequest: () => {} };
  server.fetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    server.onRequest(method, String(url));
    const reply = (status, bytes = new Uint8Array()) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => new TextDecoder().decode(bytes),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      arrayBuffer: async () => bytes.slice().buffer,
    });
    if (method === "PUT") {
      files.set(url, typeof init.body === "string" ? new TextEncoder().encode(init.body) : new Uint8Array(init.body));
      return reply(201);
    }
    if (method === "MKCOL") return reply(201);
    if (method === "DELETE") return reply(files.delete(url) ? 204 : 404);
    if (method === "PROPFIND") {
      const dir = `${String(url).replace(/\/$/, "")}/`;
      const names = new Set([...files.keys()].filter((k) => k.startsWith(dir)).map((k) => k.slice(dir.length).split("/")[0]));
      const path = new URL(dir).pathname;
      const xml = [...names].map((n) => `<d:response><d:href>${path}${n}/</d:href></d:response>`).join("");
      return reply(207, new TextEncoder().encode(`<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`));
    }
    return files.has(url) ? reply(200, files.get(url)) : reply(404);
  };
  return server;
}

/** One install of the app: its own storage, profiles and sync manager. */
function createDevice(server, deviceId, { withVault = true } = {}) {
  const storage = memoryStorage();
  const els = new Map();
  const toasts = [];
  const $ = (id) => {
    if (!els.has(id)) els.set(id, { value: "", hidden: false, textContent: "", innerHTML: "", querySelector: () => null });
    return els.get(id);
  };
  const state = { bridge, deviceId, activeView: "library", reader: {} };
  const device = { state, $, toasts, storage };
  device.use = () => {
    globalThis.localStorage = storage;
    globalThis.window = { fetch: server.fetch, crypto: globalThis.crypto, location: { href: "https://app.example/" } };
    clearProfileDataMemoryCache();
  };
  device.use();
  const getActiveProfile = () => state.session.activeProfile;
  device.sync = createSyncManager({
    state,
    $,
    showToast: (msg) => toasts.push(msg),
    getActiveProfile,
    getLibrary: () => loadProfileLibrary(getActiveProfile().profileId),
    setLibrary: (works) => saveProfileLibrary(getActiveProfile().profileId, works),
    renderLibrary() {},
    renderHome() {},
    renderStatusFooter() {},
  });
  state.session = new ProfileSessionController(bridge, null, undefined, () => device.sync.flushPendingAutoPush());
  saveProfileSyncConfig("default", MAIN_CONNECTION);
  if (withVault) {
    state.session.addProfile({
      displayName: "Vault",
      profileId: VAULT_ID,
      pin: "2580",
      allowNsfw: true,
      isHidden: true,
      flagSecure: true,
      autoLockSeconds: 60,
      e2eEncryptedSync: true,
    });
  }
  device.openVault = () => {
    assert.ok(state.session.unlockByPin("2580"));
    device.sync.hydrateSyncForm();
  };
  device.lock = () => {
    assert.ok(state.session.onAppBackground());
    device.sync.hydrateSyncForm();
  };
  return device;
}

async function waitFor(check) {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check(), "timed out");
}

async function seedVaultFromAnotherDevice(server) {
  const other = createDevice(server, "other-device");
  saveProfileLibrary(VAULT_ID, [VAULT_WORK]);
  other.openVault();
  other.sync.rememberE2eSecret("open sesame");
  assert.equal((await other.sync.linkActiveProfileToMain()).ok, true);
  return other;
}

const vaultFiles = (server) => [...server.files.keys()].filter((k) => k.startsWith(`${ROOT}/profiles/${VAULT_ID}/`));
const mainFiles = (server) => [...server.files.keys()].filter((k) => k.startsWith(`${ROOT}/devices/`));

test("a vault reaches a second device with the same Sync ID and passphrase, using Main's account", async () => {
  const server = createServer();
  await seedVaultFromAnotherDevice(server);
  assert.ok(vaultFiles(server).some((k) => k.endsWith(".mse2")), "the vault is uploaded encrypted");
  assert.deepEqual(mainFiles(server), []);

  const device = createDevice(server, "this-device");
  saveProfileLibrary("default", [MAIN_WORK]);
  device.sync.hydrateSyncForm();
  assert.equal(device.$("sync-link-main-wrap").hidden, true, "Main has nothing to link to");
  device.openVault();
  assert.equal(device.$("sync-link-main-wrap").hidden, false);

  assert.equal((await device.sync.linkActiveProfileToMain()).needsPassphrase, true);
  assert.deepEqual(loadProfileLibrary(VAULT_ID), []);
  device.sync.rememberE2eSecret("open sesame");
  assert.equal((await device.sync.pullSyncPeers()).added, 1);
  assert.equal(loadProfileLibrary(VAULT_ID)[0].canonicalTitle, "Vault Title");
  assert.deepEqual(loadProfileLibrary("default").map((w) => w.canonicalTitle), ["Main Title"]);
});

test("a vault that locks while downloading is never merged into Main", async () => {
  const server = createServer();
  await seedVaultFromAnotherDevice(server);
  const device = createDevice(server, "this-device");
  saveProfileLibrary("default", [MAIN_WORK]);
  device.openVault();
  await device.sync.linkActiveProfileToMain();
  device.sync.rememberE2eSecret("open sesame");

  server.onRequest = (method, url) => {
    if (method === "GET" && url.includes("snapshot-")) {
      server.onRequest = () => {};
      device.lock();
    }
  };
  assert.equal((await device.sync.pullSyncPeers()).skipped, true);
  assert.deepEqual(loadProfileLibrary("default").map((w) => w.canonicalTitle), ["Main Title"]);
  assert.deepEqual(loadProfilePeerHeads(VAULT_ID), {});

  device.openVault();
  assert.equal((await device.sync.pullSyncPeers()).added, 1, "the next pull still gets the vault");
});

test("the vault's passphrase is not used for Main", async () => {
  const server = createServer();
  const device = await seedVaultFromAnotherDevice(server);
  saveProfileLibrary("default", [MAIN_WORK]);
  assert.equal(device.$("sync-e2e-secret").value, "open sesame");
  device.lock();
  assert.equal(device.$("sync-e2e-secret").value, "");
  assert.equal((await device.sync.pushSyncSnapshot()).ok, true);
  assert.ok(mainFiles(server).length > 0);
  assert.ok(!mainFiles(server).some((k) => k.endsWith(".mse2")));
});

test("changes waiting to upload are sent for the vault when it locks", async () => {
  const server = createServer();
  const device = await seedVaultFromAnotherDevice(server);
  const before = loadProfileSyncConfig(VAULT_ID).headSeq;
  saveProfileLibrary(VAULT_ID, [VAULT_WORK, { ...VAULT_WORK, workId: "w-2", sourceBindings: [{ sourceId: 1, url: "/vault/2" }] }]);
  assert.equal(device.sync.scheduleAutoPush(), true);
  device.lock();
  await waitFor(() => loadProfileSyncConfig(VAULT_ID).headSeq > before);
  assert.deepEqual(mainFiles(server), []);
});

test("a linked profile follows Main's account, and disconnecting it leaves Main alone", async () => {
  const server = createServer();
  const device = await seedVaultFromAnotherDevice(server);
  saveProfileSyncConfig("default", { ...MAIN_CONNECTION, password: "rotated", glcRefreshToken: "identity" });
  assert.equal(loadProfileSyncConfig(VAULT_ID).password, "rotated");
  assert.equal(loadProfileSyncConfig(VAULT_ID).glcRefreshToken, undefined);
  assert.ok(loadProfileSyncConfig(VAULT_ID).snapshotFile);

  saveProfileSyncConfig("default", { ...MAIN_CONNECTION, username: "someone-else" });
  assert.equal(loadProfileSyncConfig(VAULT_ID).snapshotFile, undefined);

  await device.sync.signOutAndRevokeGlcOAuth();
  assert.equal(loadProfileSyncConfig(VAULT_ID).baseUrl, "");
  assert.equal(loadProfileSyncConfig("default").baseUrl, ROOT);
});

test("a short-lived GL ID token is not offered to other profiles", () => {
  const device = createDevice(createServer(), "this-device");
  for (const [password, hidden] of [["eyJ.short.lived", true], ["gld_device", false]]) {
    saveProfileSyncConfig("default", { ...MAIN_CONNECTION, backend: "glc", password });
    device.state.session.onAppBackground();
    device.openVault();
    assert.equal(device.$("sync-link-main-wrap").hidden, hidden);
  }
});

test("a new device finds a vault with only its passphrase", async () => {
  const server = createServer();
  await seedVaultFromAnotherDevice(server);
  const info = server.files.get(`${ROOT}/profiles/${VAULT_ID}/profile.json.mse2`);
  assert.equal(new TextDecoder().decode(info.slice(0, 4)), "MSE2");
  assert.ok(!Buffer.from(info).includes("Vault"));

  const device = createDevice(server, "this-device", { withVault: false });
  assert.deepEqual(await device.sync.findPrivateProfiles("wrong"), []);
  const found = await device.sync.findPrivateProfiles("open sesame");
  assert.deepEqual(found, [{ profileId: VAULT_ID, displayName: "Vault", isNsfwVault: true, isHidden: true }]);

  device.sync.addFoundProfile(found[0], { pin: "1357", passphrase: "open sesame" });
  assert.deepEqual(device.state.session.visibleProfiles.map((p) => p.profileId), ["default"]);
  assert.ok(device.state.session.unlockByPin("1357"));
  assert.equal((await device.sync.pullSyncPeers({ silent: true })).added, 1);
  assert.equal(loadProfileLibrary(VAULT_ID)[0].canonicalTitle, "Vault Title");
  assert.deepEqual(await device.sync.findPrivateProfiles("open sesame"), [], "it is already on this device");
});

test("a found vault is not added when its PIN is taken", async () => {
  const server = createServer();
  await seedVaultFromAnotherDevice(server);
  const device = createDevice(server, "this-device", { withVault: false });
  const [info] = await device.sync.findPrivateProfiles("open sesame");
  device.state.session.addProfile({ displayName: "Other", profileId: "prof_other", pin: "1357" });
  assert.throws(() => device.sync.addFoundProfile(info, { pin: "1357", passphrase: "open sesame" }));
  assert.equal(loadProfileSyncConfig(VAULT_ID).baseUrl, "");
});

test("a vault uploaded before this feature becomes findable without library changes", async () => {
  const server = createServer();
  const device = await seedVaultFromAnotherDevice(server);
  const infoUrl = `${ROOT}/profiles/${VAULT_ID}/profile.json.mse2`;
  server.files.delete(infoUrl);
  const restarted = createSyncManager({
    state: device.state,
    $: device.$,
    showToast() {},
    getActiveProfile: () => device.state.session.activeProfile,
    getLibrary: () => loadProfileLibrary(VAULT_ID),
  });
  restarted.rememberE2eSecret("open sesame");
  assert.equal((await restarted.pushSyncSnapshot({ silent: true })).unchanged, true);
  assert.ok(server.files.has(infoUrl));
});

test("a vault that syncs unencrypted is never announced", async () => {
  const server = createServer();
  const device = createDevice(server, "this-device", { withVault: false });
  device.state.session.addProfile({ displayName: "Plain", profileId: "prof_plain", e2eEncryptedSync: false });
  device.state.session.switchToOpenProfile("prof_plain");
  device.sync.hydrateSyncForm();
  saveProfileLibrary("prof_plain", [VAULT_WORK]);
  assert.equal((await device.sync.linkActiveProfileToMain()).ok, true);
  assert.ok([...server.files.keys()].some((k) => k.includes("/profiles/prof_plain/")));
  assert.ok(![...server.files.keys()].some((k) => k.endsWith("profile.json.mse2")));
});

const INFO = { profileId: VAULT_ID, displayName: "Vault", isNsfwVault: true, isHidden: false };

test("profiles are found through GL Drive's API without asking WebDAV", async () => {
  const files = new Map([[`profiles/prof_old/devices/a/head.json`, new Uint8Array()]]);
  const httpFetch = async (url, { method, body }) => {
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(origin, "https://api.example", "WebDAV can be blocked by the browser");
    const path = searchParams.get("path");
    if (method === "PUT") files.set(path, body);
    const directories = [...new Set([...files.keys()].map((k) => k.split("/")[1]))];
    return {
      ok: pathname === "/list" || files.has(path),
      status: pathname === "/list" || files.has(path) ? 200 : 404,
      json: async () => ({ exists: true, directories }),
      arrayBuffer: async () => files.get(path).slice().buffer,
    };
  };
  const client = new MsyncSyncClient({ bridge, httpFetch });
  const connection = { baseUrl: ROOT, authHeader: "", glDriveApiUrl: "https://api.example", glDriveBearerToken: "gld_x" };
  await client.publishProfileInfo(connection, "open sesame", INFO);
  assert.deepEqual(await client.findProfiles(connection, "open sesame"), [INFO]);
});

test("profiles are found in S3", async () => {
  const files = new Map();
  const httpFetch = async (url, { method, body, headers }) => {
    assert.ok(Object.keys(headers).some((h) => h.toLowerCase() === "authorization"));
    const { pathname, searchParams } = new URL(url);
    if (method === "PUT") files.set(pathname, body);
    if (searchParams.has("list-type")) {
      assert.equal(searchParams.get("prefix"), "msync/profiles/");
      const keys = [...files.keys()].map((k) => `<Contents><Key>${k.replace("/bucket/", "")}</Key></Contents>`);
      return { ok: true, status: 200, text: async () => `<ListBucketResult>${keys.join("")}</ListBucketResult>` };
    }
    return { ok: true, status: 200, arrayBuffer: async () => files.get(pathname).slice().buffer };
  };
  const client = new MsyncSyncClient({ bridge, httpFetch });
  const connection = { baseUrl: "https://s3.example/bucket/msync", region: "auto", accessKey: "a", secretKey: "b" };
  await client.publishProfileInfo(connection, "open sesame", INFO);
  assert.deepEqual(await client.findProfiles(connection, "open sesame"), [INFO]);
});
