/**
 * Platform-agnostic Sync v1 HTTP orchestrator interoperable with `mihon-sync` Android peers.
 *
 * - Default profile syncs under `devices/<deviceId>/` (100% backward-compatible).
 * - Custom/private profiles sync under `profiles/<profileId>/devices/<deviceId>/` and optionally
 *   encrypt payloads E2E via `msync-core` XChaCha20-Poly1305 before uploading.
 */
export class MsyncSyncClient {
  /**
   * @param {object} deps
   * @param {object} deps.bridge - MsyncCoreBridge (`encodeSyncOpsGzipBase64`, `decodeSyncOpsGzipBase64`, `encryptE2ePayloadBase64`, `decryptE2ePayloadBase64`, `parseWebdavHrefs`)
   * @param {typeof fetch} deps.httpFetch - Platform HTTP implementation (`fetch` or HarmonyOS `@kit.NetworkKit` adapter)
   */
  constructor({ bridge, httpFetch }) {
    this.bridge = bridge;
    this.httpFetch = httpFetch;
  }

  buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return `${cleanBase}/${devicesPrefix}/${deviceId}/head.json`;
  }

  buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return `${cleanBase}/${devicesPrefix}/${deviceId}/${snapshotFile}`;
  }

  async pushSingleSnapshot({
    baseUrl,
    authHeader,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    headSeq,
    e2eOptions = null,
    nowMs = Date.now(),
  }) {
    const encodedEnv = JSON.parse(this.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
    if (!encodedEnv.ok) throw new Error(encodedEnv.error || "Failed to encode snapshot");

    let wireBase64 = encodedEnv.data;
    let snapshotFile = `snapshot-${headSeq}.json.gz`;

    if (e2eOptions) {
      const encEnv = JSON.parse(
        this.bridge.encryptE2ePayloadBase64(e2eOptions.secret, e2eOptions.saltHex, wireBase64),
      );
      if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt snapshot");
      wireBase64 = encEnv.data;
      snapshotFile = `snapshot-${headSeq}.json.gz.mse1`;
    }

    const bodyBytes = base64ToUint8Array(wireBase64);
    const snapshotUrl = this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile);
    const snapRes = await this.httpFetch(snapshotUrl, {
      method: "PUT",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    });
    if (!snapRes.ok) {
      throw new Error(`Snapshot upload failed: HTTP ${snapRes.status}`);
    }

    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq,
      snapshotSeq: headSeq,
      snapshotFile,
      opFiles: [],
      updatedAt: nowMs,
    };

    const headUrl = this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId);
    const headRes = await this.httpFetch(headUrl, {
      method: "PUT",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(head),
    });
    if (!headRes.ok) {
      throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
    }

    return head;
  }

  /**
   * Discovers peer devices via WebDAV PROPFIND, downloads each peer's snapshot & opFiles,
   * decrypts `.mse1` E2E envelopes when present, and merges operations via `msync-core` LWW engine.
   */
  async pullAndMergeWebdavPeers({
    baseUrl,
    authHeader,
    devicesPrefix,
    localDeviceId,
    initialState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} },
    e2eOptions = null,
  }) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const listUrl = `${cleanBase}/${devicesPrefix}/`;
    const propRes = await this.httpFetch(listUrl, {
      method: "PROPFIND",
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`,
    });
    if (propRes.status === 404) {
      return {
        state: initialState,
        peersSynced: [],
        totalApplied: 0,
        skippedStale: 0,
        skippedTombstoned: 0,
        ops: [],
      };
    }
    if (!propRes.ok && propRes.status !== 207) {
      throw new Error(`WebDAV PROPFIND failed: HTTP ${propRes.status}`);
    }

    const xml = await propRes.text();
    const hrefsEnv = JSON.parse(this.bridge.parseWebdavHrefs(xml));
    if (!hrefsEnv.ok) throw new Error(hrefsEnv.error || "Failed to parse WebDAV PROPFIND XML");

    const prefixSegment = `/${devicesPrefix.replace(/^\/+|\/+$/g, "")}/`;
    const peerIds = new Set();
    for (const rawHref of hrefsEnv.data || []) {
      const idx = rawHref.indexOf(prefixSegment);
      if (idx === -1) continue;
      const remainder = rawHref.slice(idx + prefixSegment.length).replace(/^\/+|\/+$/g, "");
      if (!remainder || remainder.includes("/")) continue;
      if (remainder !== localDeviceId) {
        peerIds.add(decodeURIComponent(remainder));
      }
    }

    let currentState = initialState;
    const peersSynced = [];
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;

    for (const peerId of peerIds) {
      const headRes = await this.httpFetch(this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId), {
        method: "GET",
        headers: authHeader ? { Authorization: authHeader } : {},
      });
      if (!headRes.ok) continue;
      const head = await headRes.json();
      const files = [];
      if (head.snapshotFile) files.push(head.snapshotFile);
      if (Array.isArray(head.opFiles)) files.push(...head.opFiles);

      for (const fileName of files) {
        const fileRes = await this.httpFetch(this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName), {
          method: "GET",
          headers: authHeader ? { Authorization: authHeader } : {},
        });
        if (!fileRes.ok) continue;
        const rawBytes = new Uint8Array(await fileRes.arrayBuffer());
        let gzipBase64 = uint8ArrayToBase64(rawBytes);

        const isMse1 =
          fileName.endsWith(".mse1") ||
          (rawBytes.length >= 4 &&
            rawBytes[0] === 0x4d &&
            rawBytes[1] === 0x53 &&
            rawBytes[2] === 0x45 &&
            rawBytes[3] === 0x31);
        const isMse2 =
          fileName.endsWith(".mse2") ||
          (rawBytes.length >= 4 &&
            rawBytes[0] === 0x4d &&
            rawBytes[1] === 0x53 &&
            rawBytes[2] === 0x45 &&
            rawBytes[3] === 0x32);
        if (isMse1 || isMse2) {
          if (!e2eOptions?.secret || (isMse1 && !e2eOptions?.saltHex)) {
            throw new Error(`Peer ${peerId} uses E2E encryption; enter passphrase to decrypt`);
          }
          const decEnv = JSON.parse(
            this.bridge.decryptE2ePayloadBase64(e2eOptions.secret, e2eOptions.saltHex || "", gzipBase64),
          );
          if (!decEnv.ok) throw new Error(decEnv.error || `Failed to decrypt ${fileName}`);
          gzipBase64 = decEnv.data;
        }

        const opsEnv = JSON.parse(this.bridge.decodeSyncOpsGzipBase64(gzipBase64));
        if (!opsEnv.ok) throw new Error(opsEnv.error || `Failed to decode ${fileName}`);
        const ops = opsEnv.data || [];
        collectedOps.push(...ops);

        const mergeEnv = JSON.parse(
          this.bridge.applySyncBatch(JSON.stringify({ state: currentState, ops })),
        );
        if (!mergeEnv.ok) throw new Error(mergeEnv.error || "Failed to merge sync batch");
        currentState = mergeEnv.data.state;
        totalApplied += mergeEnv.data.applied;
        skippedStale += mergeEnv.data.skippedStale;
        skippedTombstoned += mergeEnv.data.skippedTombstoned;
      }
      peersSynced.push({ deviceId: peerId, deviceName: head.deviceName || peerId, headSeq: head.headSeq || 0 });
    }

    return {
      state: currentState,
      peersSynced,
      totalApplied,
      skippedStale,
      skippedTombstoned,
      ops: collectedOps,
    };
  }
}

function base64ToUint8Array(b64) {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
