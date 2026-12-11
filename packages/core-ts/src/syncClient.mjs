/**
 * Platform-agnostic Sync v1 HTTP orchestrator interoperable with `mihon-sync` Android peers.
 *
 * - Default profile syncs under `devices/<deviceId>/` (100% backward-compatible).
 * - Custom/private profiles sync under `profiles/<profileId>/devices/<deviceId>/` and encrypt
 *   payloads E2E via cross-platform `MSE2` (`PBKDF2-HMAC-SHA256` 120k + `AES-256-GCM`, `.jsonl.gz.mse2`)
 *   by default so Android `mihon-sync` v0.21.3-sync.13+ and MSync Web/HarmonyOS interoperate seamlessly.
 * - Supports WebDAV (Basic Auth & GLC Drive Bearer Auth) AND S3-compatible storage (Cloudflare R2 /
 *   Backblaze B2 / MinIO / AWS S3) via pure-Rust `S3SigV4Signer`.
 */
export class MsyncSyncClient {
  /**
   * @param {object} deps
   * @param {object} deps.bridge - MsyncCoreBridge (`encodeSyncOpsGzipBase64`, `decodeSyncOpsGzipBase64`, `encryptE2eMse2Base64`, `encryptE2ePayloadBase64`, `decryptE2ePayloadBase64`, `parseWebdavHrefs`, `parseS3ListObjectsKeys`, `signS3Request`, `applySyncBatch`)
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

  _encodeSnapshotPayload(ops, headSeq, e2eOptions) {
    const encodedEnv = JSON.parse(this.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
    if (!encodedEnv.ok) throw new Error(encodedEnv.error || "Failed to encode snapshot");

    const seqPadded = String(headSeq).padStart(8, "0");
    let wireBase64 = encodedEnv.data;
    let snapshotFile = `snapshot-${seqPadded}.jsonl.gz`;

    if (e2eOptions?.secret) {
      const format = e2eOptions.format || "mse2";
      if (format === "mse1") {
        if (!e2eOptions.saltHex) {
          throw new Error("MSE1 encryption requires a 16-byte saltHex");
        }
        const encEnv = JSON.parse(
          this.bridge.encryptE2ePayloadBase64(e2eOptions.secret, e2eOptions.saltHex, wireBase64),
        );
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt snapshot (MSE1)");
        wireBase64 = encEnv.data;
        snapshotFile = `snapshot-${seqPadded}.jsonl.gz.mse1`;
      } else {
        const encEnv = JSON.parse(this.bridge.encryptE2eMse2Base64(e2eOptions.secret, wireBase64));
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt snapshot (MSE2)");
        wireBase64 = encEnv.data;
        snapshotFile = `snapshot-${seqPadded}.jsonl.gz.mse2`;
      }
    }

    return {
      bodyBytes: base64ToUint8Array(wireBase64),
      wireBase64,
      snapshotFile,
    };
  }

  _decodeAndMergeFile(rawBytes, fileName, peerId, currentState, e2eOptions) {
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

    const mergeEnv = JSON.parse(
      this.bridge.applySyncBatch(JSON.stringify({ state: currentState, ops })),
    );
    if (!mergeEnv.ok) throw new Error(mergeEnv.error || "Failed to merge sync batch");
    return {
      ops,
      state: mergeEnv.data.state,
      applied: mergeEnv.data.applied,
      skippedStale: mergeEnv.data.skippedStale,
      skippedTombstoned: mergeEnv.data.skippedTombstoned,
    };
  }

  _extractHeadFiles(head) {
    const files = [];
    if (head?.snapshotFile) files.push(head.snapshotFile);
    if (Array.isArray(head?.opFiles)) {
      for (const entry of head.opFiles) {
        if (typeof entry === "string" && entry) {
          files.push(entry);
        } else if (entry && typeof entry.file === "string" && entry.file) {
          files.push(entry.file);
        }
      }
    }
    return files;
  }

  async _ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId }) {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const relDir = `${String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "")}/${encodeURIComponent(deviceId)}`;
    const segments = relDir.split("/").filter(Boolean);
    let current = cleanBase;
    for (const seg of segments) {
      current = `${current}/${seg}`;
      try {
        await this.httpFetch(`${current}/`, {
          method: "MKCOL",
          headers: authHeader ? { Authorization: authHeader } : {},
        });
      } catch {
        // Ignore network/method errors on servers that auto-create or disallow MKCOL.
      }
    }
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
    const { bodyBytes, snapshotFile } = this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const snapshotUrl = this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile);
    const putInit = {
      method: "PUT",
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    };
    let snapRes = await this.httpFetch(snapshotUrl, putInit);
    if (!snapRes.ok && (snapRes.status === 404 || snapRes.status === 409)) {
      await this._ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId });
      snapRes = await this.httpFetch(snapshotUrl, putInit);
    }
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
        ...(authHeader ? { Authorization: authHeader } : {}),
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
   * Discovers peer devices via WebDAV PROPFIND, downloads each peer's snapshot & opFiles
   * (supporting both Android OpFileEntry objects and plain strings), auto-decrypts `.mse2`/`.mse1`,
   * and merges operations via `msync-core` LWW engine.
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
      const files = this._extractHeadFiles(head);

      for (const fileName of files) {
        const fileRes = await this.httpFetch(this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName), {
          method: "GET",
          headers: authHeader ? { Authorization: authHeader } : {},
        });
        if (!fileRes.ok) continue;
        const rawBytes = new Uint8Array(await fileRes.arrayBuffer());
        const merged = this._decodeAndMergeFile(rawBytes, fileName, peerId, currentState, e2eOptions);
        collectedOps.push(...merged.ops);
        currentState = merged.state;
        totalApplied += merged.applied;
        skippedStale += merged.skippedStale;
        skippedTombstoned += merged.skippedTombstoned;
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

  _signS3(method, urlObj, region, accessKey, secretKey, payloadBase64 = "", canonicalQuery = "") {
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const env = JSON.parse(
      this.bridge.signS3Request(
        JSON.stringify({
          method,
          host: urlObj.host,
          canonicalUri: urlObj.pathname || "/",
          canonicalQuery,
          region: region || "auto",
          accessKey,
          secretKey,
          amzDate,
          payloadBase64,
        }),
      ),
    );
    if (!env.ok) throw new Error(env.error || "Failed to sign S3 SigV4 request");
    return env.data;
  }

  /**
   * Pushes a compacted Sync v1 snapshot + head.json to an S3-compatible bucket (R2 / B2 / MinIO / AWS S3)
   * using pure-Rust AWS Signature V4 signing.
   */
  async pushSingleSnapshotS3({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    headSeq,
    e2eOptions = null,
    nowMs = Date.now(),
  }) {
    const { bodyBytes, wireBase64, snapshotFile } = this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const snapshotUrl = new URL(this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile));
    const snapHeaders = this._signS3("PUT", snapshotUrl, region, accessKey, secretKey, wireBase64);
    const snapRes = await this.httpFetch(snapshotUrl.toString(), {
      method: "PUT",
      headers: {
        ...snapHeaders,
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    });
    if (!snapRes.ok) {
      throw new Error(`S3 snapshot upload failed: HTTP ${snapRes.status}`);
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
    const headJson = JSON.stringify(head);
    const headBytes = new TextEncoder().encode(headJson);
    const headUrl = new URL(this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId));
    const headHeaders = this._signS3(
      "PUT",
      headUrl,
      region,
      accessKey,
      secretKey,
      uint8ArrayToBase64(headBytes),
    );
    const headRes = await this.httpFetch(headUrl.toString(), {
      method: "PUT",
      headers: {
        ...headHeaders,
        "Content-Type": "application/json",
      },
      body: headBytes,
    });
    if (!headRes.ok) {
      throw new Error(`S3 head.json upload failed: HTTP ${headRes.status}`);
    }
    return head;
  }

  /**
   * Discovers peer devices via S3 ListObjectsV2, downloads each peer's head.json and snapshots/ops
   * with SigV4 signing, auto-decrypts `.mse2`/`.mse1`, and merges via `msync-core`.
   */
  async pullAndMergeS3Peers({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    localDeviceId,
    initialState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} },
    e2eOptions = null,
  }) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const baseParsed = new URL(cleanBase);
    // Bucket root is origin + first path segment when using path-style URLs (e.g. https://endpoint/bucket/prefix)
    const pathSegments = baseParsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    let bucketRootUrl;
    let objectPrefix;
    if (pathSegments.length >= 1) {
      bucketRootUrl = new URL(`${baseParsed.origin}/${pathSegments[0]}`);
      const subPrefix = pathSegments.slice(1).join("/");
      objectPrefix = [subPrefix, devicesPrefix.replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/") + "/";
    } else {
      bucketRootUrl = new URL(`${baseParsed.origin}/`);
      objectPrefix = `${devicesPrefix.replace(/^\/+|\/+$/g, "")}/`;
    }

    const queryPairs = [
      ["list-type", "2"],
      ["prefix", objectPrefix],
    ];
    const canonicalQuery = queryPairs
      .map(([k, v]) => `${encodeS3Component(k)}=${encodeS3Component(v)}`)
      .sort()
      .join("&");
    const listHeaders = this._signS3("GET", bucketRootUrl, region, accessKey, secretKey, "", canonicalQuery);
    const listRes = await this.httpFetch(`${bucketRootUrl.toString()}?${canonicalQuery}`, {
      method: "GET",
      headers: listHeaders,
    });
    if (listRes.status === 404) {
      return {
        state: initialState,
        peersSynced: [],
        totalApplied: 0,
        skippedStale: 0,
        skippedTombstoned: 0,
        ops: [],
      };
    }
    if (!listRes.ok) {
      throw new Error(`S3 ListObjectsV2 failed: HTTP ${listRes.status}`);
    }

    const xml = await listRes.text();
    const keysEnv = JSON.parse(this.bridge.parseS3ListObjectsKeys(xml));
    if (!keysEnv.ok) throw new Error(keysEnv.error || "Failed to parse S3 ListObjectsV2 XML");

    const peerIds = new Set();
    for (const key of keysEnv.data || []) {
      const idx = key.indexOf(objectPrefix);
      if (idx === -1) continue;
      const rest = key.slice(idx + objectPrefix.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const peerId = rest.slice(0, slash);
      if (peerId && peerId !== localDeviceId) {
        peerIds.add(peerId);
      }
    }

    let currentState = initialState;
    const peersSynced = [];
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;

    for (const peerId of peerIds) {
      const headUrl = new URL(this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId));
      const headHeaders = this._signS3("GET", headUrl, region, accessKey, secretKey);
      const headRes = await this.httpFetch(headUrl.toString(), {
        method: "GET",
        headers: headHeaders,
      });
      if (!headRes.ok) continue;
      const head = await headRes.json();
      const files = this._extractHeadFiles(head);

      for (const fileName of files) {
        const fileUrl = new URL(this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName));
        const fileHeaders = this._signS3("GET", fileUrl, region, accessKey, secretKey);
        const fileRes = await this.httpFetch(fileUrl.toString(), {
          method: "GET",
          headers: fileHeaders,
        });
        if (!fileRes.ok) continue;
        const rawBytes = new Uint8Array(await fileRes.arrayBuffer());
        const merged = this._decodeAndMergeFile(rawBytes, fileName, peerId, currentState, e2eOptions);
        collectedOps.push(...merged.ops);
        currentState = merged.state;
        totalApplied += merged.applied;
        skippedStale += merged.skippedStale;
        skippedTombstoned += merged.skippedTombstoned;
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

function encodeS3Component(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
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
