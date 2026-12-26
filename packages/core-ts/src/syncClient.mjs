// A peer file that stays missing or unreadable is retried for at least this long and this often, then skipped so one
// bad file can't fail that peer's sync forever. The peer's next snapshot still carries the skipped changes.
export const FAILED_FILE_GRACE_MS = 24 * 60 * 60 * 1000;
export const FAILED_FILE_MIN_ATTEMPTS = 5;
export const DEFAULT_STALE_DEVICE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_S3_LIST_PAGES = 50;
const GL_DRIVE_BATCH_DELETE_LIMIT = 100;
const PROFILE_INFO_FILE = "profile.json.mse2";

class UnreadableSyncFileError extends Error {}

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

  async _encodePayloadFile(ops, baseName, e2eOptions) {
    const needsRawPortableJsonl =
      Array.isArray(ops) &&
      ops.some(
        (op) =>
          op &&
          (op.type === "PORTABLE_REPO_UPSERT" ||
            op.type === "PORTABLE_REPO_DELETE" ||
            op.type === "TRACK_UPSERT" ||
            op.type === "TRACK_DELETE" ||
            Boolean(op.portableRepoUrl)),
      );

    let wireBase64 = null;
    if (needsRawPortableJsonl) {
      const jsonl = ops.map((op) => JSON.stringify(op)).join("\n") + (ops.length ? "\n" : "");
      const gz = await gzipUtf8(jsonl);
      if (gz) wireBase64 = uint8ArrayToBase64(gz);
    }
    if (!wireBase64) {
      const encodedEnv = JSON.parse(this.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
      if (!encodedEnv.ok) throw new Error(encodedEnv.error || "Failed to encode sync payload");
      wireBase64 = encodedEnv.data;
    }

    let fileName = `${baseName}.jsonl.gz`;

    if (e2eOptions?.secret) {
      const format = e2eOptions.format || "mse2";
      if (format === "mse1") {
        if (!e2eOptions.saltHex) {
          throw new Error("MSE1 encryption requires a 16-byte saltHex");
        }
        const encEnv = JSON.parse(
          this.bridge.encryptE2ePayloadBase64(e2eOptions.secret, e2eOptions.saltHex, wireBase64),
        );
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt sync payload (MSE1)");
        wireBase64 = encEnv.data;
        fileName = `${baseName}.jsonl.gz.mse1`;
      } else {
        const encEnv = JSON.parse(this.bridge.encryptE2eMse2Base64(e2eOptions.secret, wireBase64));
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt sync payload (MSE2)");
        wireBase64 = encEnv.data;
        fileName = `${baseName}.jsonl.gz.mse2`;
      }
    }

    return {
      bodyBytes: base64ToUint8Array(wireBase64),
      wireBase64,
      fileName,
    };
  }

  async _encodeSnapshotPayload(ops, headSeq, e2eOptions) {
    const seqPadded = String(headSeq).padStart(8, "0");
    const encoded = await this._encodePayloadFile(ops, `snapshot-${seqPadded}`, e2eOptions);
    return {
      bodyBytes: encoded.bodyBytes,
      wireBase64: encoded.wireBase64,
      snapshotFile: encoded.fileName,
    };
  }

  async _decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions) {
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

    let gzipBytes = rawBytes;
    let gzipBase64 = null;

    if (isMse1 || isMse2) {
      if (!e2eOptions?.secret || (isMse1 && !e2eOptions?.saltHex)) {
        throw new Error(`Peer ${peerId} uses E2E encryption; enter passphrase to decrypt`);
      }
      const decEnv = JSON.parse(
        this.bridge.decryptE2ePayloadBase64(
          e2eOptions.secret,
          e2eOptions.saltHex || "",
          uint8ArrayToBase64(rawBytes),
        ),
      );
      if (!decEnv.ok) throw new Error(decEnv.error || `Failed to decrypt ${fileName}`);
      gzipBase64 = decEnv.data;
      gzipBytes = base64ToUint8Array(gzipBase64);
    }

    // Prefer single-pass native DecompressionStream gunzip + JSONL parse (avoids base64 + double JSON parse
    // and preserves additive fields like portableRepoUrl/portableRepoName/portableRepoSigningKey).
    const rawText = await gunzipUtf8(gzipBytes);
    if (rawText !== null) {
      return parseRawSyncOpsJsonl(rawText);
    }

    const b64 = gzipBase64 ?? uint8ArrayToBase64(gzipBytes);
    const opsEnv = JSON.parse(this.bridge.decodeSyncOpsGzipBase64(b64));
    if (!opsEnv.ok) throw new UnreadableSyncFileError(opsEnv.error || `Failed to decode ${fileName}`);
    return opsEnv.data || [];
  }

  _mergeBatchedOps(ops, currentState) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { state: currentState, applied: 0, skippedStale: 0, skippedTombstoned: 0 };
    }
    const mergeEnv = JSON.parse(
      this.bridge.applySyncBatch(JSON.stringify({ state: currentState, ops })),
    );
    if (!mergeEnv.ok) throw new Error(mergeEnv.error || "Failed to merge sync batch");
    return {
      state: mergeEnv.data.state,
      applied: mergeEnv.data.applied,
      skippedStale: mergeEnv.data.skippedStale,
      skippedTombstoned: mergeEnv.data.skippedTombstoned,
    };
  }

  /**
   * Merges large sync op batches in chunks while yielding between batches so mobile WebView
   * animations and tap events stay responsive during initial sign-in sync.
   */
  async _mergeBatchedOpsAsync(ops, currentState, { chunkSize = 3000, onProgress = null } = {}) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { state: currentState, applied: 0, skippedStale: 0, skippedTombstoned: 0 };
    }
    if (ops.length <= chunkSize) {
      const res = this._mergeBatchedOps(ops, currentState);
      if (typeof onProgress === "function") onProgress(ops.length, ops.length);
      return res;
    }
    let state = currentState;
    let applied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    for (let i = 0; i < ops.length; i += chunkSize) {
      const slice = ops.slice(i, i + chunkSize);
      const res = this._mergeBatchedOps(slice, state);
      state = res.state;
      applied += res.applied;
      skippedStale += res.skippedStale;
      skippedTombstoned += res.skippedTombstoned;
      if (typeof onProgress === "function") {
        onProgress(Math.min(i + slice.length, ops.length), ops.length);
      }
      if (i + chunkSize < ops.length) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return { state, applied, skippedStale, skippedTombstoned };
  }

  async _decodeAndMergeFile(rawBytes, fileName, peerId, currentState, e2eOptions) {
    const ops = await this._decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions);
    const merged = this._mergeBatchedOps(ops, currentState);
    return {
      ops,
      state: merged.state,
      applied: merged.applied,
      skippedStale: merged.skippedStale,
      skippedTombstoned: merged.skippedTombstoned,
    };
  }

  _extractHeadFiles(head, prevKnown = null) {
    const files = [];
    const lastSeenSeq = Number(prevKnown?.headSeq) || 0;
    const snapshotSeq = Number(head?.snapshotSeq) || 0;
    const needsSnapshot = Boolean(head?.snapshotFile) && (lastSeenSeq <= 0 || snapshotSeq > lastSeenSeq);
    if (needsSnapshot) {
      files.push(head.snapshotFile);
    }
    const effectiveStartSeq = needsSnapshot ? snapshotSeq : lastSeenSeq;

    if (Array.isArray(head?.opFiles)) {
      const entries = [...head.opFiles].sort(
        (a, b) => (Number(a?.startSeq) || 0) - (Number(b?.startSeq) || 0),
      );
      for (const entry of entries) {
        if (typeof entry === "string" && entry) {
          files.push(entry);
        } else if (entry && typeof entry.file === "string" && entry.file) {
          const endSeq = Number(entry.endSeq);
          if (!Number.isFinite(endSeq) || endSeq <= 0 || endSeq > effectiveStartSeq) {
            files.push(entry.file);
          }
        }
      }
    }
    return files;
  }

  /**
   * Downloads and decodes the files of one peer that weren't merged yet, including those that failed on earlier syncs.
   * `failedFiles` lists what is still missing or unreadable, to be stored with the peer's head for the next sync.
   * `fetchFile` resolves to the file's HTTP response.
   */
  async _pullPeerFiles({ peerId, head, prevKnown, fetchFile, e2eOptions, nowMs }) {
    const ops = [];
    const failedFiles = [];
    const previousFailures = new Map((prevKnown?.failedFiles || []).map((f) => [f.file, f]));

    const download = async (fileName) => {
      const res = await fetchFile(fileName);
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Download of ${fileName} from peer ${peerId} failed: HTTP ${res.status}`);
      }
      return { fileName, rawBytes: res.ok ? new Uint8Array(await res.arrayBuffer()) : null };
    };
    const pull = async (fileNames) => {
      const failed = new Set();
      const FETCH_BATCH = 4;
      for (let i = 0; i < fileNames.length; i += FETCH_BATCH) {
        for (const { fileName, rawBytes } of await Promise.all(fileNames.slice(i, i + FETCH_BATCH).map(download))) {
          let fileOps = null;
          if (rawBytes) {
            try {
              fileOps = await this._decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions);
            } catch (err) {
              if (!(err instanceof UnreadableSyncFileError)) throw err;
            }
          }
          if (fileOps) {
            for (const op of fileOps) ops.push(op);
            continue;
          }
          failed.add(fileName);
          const previous = previousFailures.get(fileName);
          const attempts = (previous?.attempts || 0) + 1;
          const firstFailedAtMs = previous?.firstFailedAtMs ?? nowMs;
          if (attempts < FAILED_FILE_MIN_ATTEMPTS || nowMs - firstFailedAtMs < FAILED_FILE_GRACE_MS) {
            failedFiles.push({ file: fileName, attempts, firstFailedAtMs });
          }
        }
      }
      return failed;
    };

    let newFiles = this._extractHeadFiles(head, prevKnown);
    // A new snapshot replaces every older file, so earlier failures no longer matter.
    if (previousFailures.size > 0 && !newFiles.includes(head.snapshotFile)) {
      const allFiles = this._extractHeadFiles(head);
      const retryFiles = allFiles.filter((f) => previousFailures.has(f));
      const stillFailed = await pull(retryFiles);
      const firstRecovered = allFiles.findIndex((f) => previousFailures.has(f) && !stillFailed.has(f));
      // Later files were merged without the recovered one. Merge them again so its older changes don't win.
      newFiles = allFiles.filter(
        (f, i) =>
          !previousFailures.has(f) && (newFiles.includes(f) || (firstRecovered !== -1 && i > firstRecovered)),
      );
    }
    await pull(newFiles);
    return { ops, failedFiles };
  }

  async _ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId, subDir = "" }) {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const extra = String(subDir || "").replace(/^\/+|\/+$/g, "");
    const relDir = [
      String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, ""),
      encodeURIComponent(deviceId),
      extra,
    ]
      .filter(Boolean)
      .join("/");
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

  async _deleteWebdavFileBestEffort(url, authHeader) {
    try {
      await this.httpFetch(url, {
        method: "DELETE",
        headers: authHeader ? { Authorization: authHeader } : {},
      });
    } catch {
      // ignore cleanup failures
    }
  }

  _buildGlDriveEndpointUrl(apiBaseUrl, endpoint, relPath) {
    const cleanApi = String(apiBaseUrl || "").replace(/\/+$/, "");
    const cleanPath = String(relPath || "").replace(/^\/+|\/+$/g, "");
    return cleanPath
      ? `${cleanApi}/${endpoint}?path=${encodeURIComponent(cleanPath)}`
      : `${cleanApi}/${endpoint}`;
  }

  async _deleteGlDriveFilesBestEffort(glDriveApiUrl, glAuthHeader, relPaths) {
    const uniquePaths = Array.from(new Set((relPaths || []).filter(Boolean)));
    if (uniquePaths.length === 0) return;

    if (uniquePaths.length > 1) {
      const batchUrl = `${String(glDriveApiUrl || "").replace(/\/+$/, "")}/batch-delete`;
      let fallbackToSingle = false;
      for (let i = 0; i < uniquePaths.length; i += GL_DRIVE_BATCH_DELETE_LIMIT) {
        const chunk = uniquePaths.slice(i, i + GL_DRIVE_BATCH_DELETE_LIMIT);
        try {
          const res = await this._fetchWithRetry(batchUrl, {
            method: "POST",
            headers: {
              Authorization: glAuthHeader,
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ paths: chunk }),
          });
          if (res.status === 404 || res.status === 405) {
            fallbackToSingle = true;
            break;
          }
          if (!res.ok) {
            fallbackToSingle = true;
            break;
          }
        } catch {
          fallbackToSingle = true;
          break;
        }
      }
      if (!fallbackToSingle) return;
    }

    await Promise.all(
      uniquePaths.map((rel) =>
        this._deleteWebdavFileBestEffort(
          this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", rel),
          glAuthHeader,
        ),
      ),
    );
  }

  async _fetchWithRetry(url, initOrBuilder) {
    const transientStatuses = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
    const retryDelaysMs = Array.isArray(this.propfindRetryDelaysMs)
      ? this.propfindRetryDelaysMs
      : [300, 900];
    let res = null;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const init = typeof initOrBuilder === "function" ? initOrBuilder() : initOrBuilder;
        res = await this.httpFetch(url, init);
        if (attempt < retryDelaysMs.length && transientStatuses.has(res.status)) {
          const retryAfterSec = Number.parseInt(res.headers?.get?.("Retry-After") || "", 10);
          const delayMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 3000)
              : retryDelaysMs[attempt];
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        return res;
      } catch (err) {
        if (attempt >= retryDelaysMs.length) throw err;
        const delayMs = retryDelaysMs[attempt];
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return res;
  }

  async pushSingleSnapshot({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    headSeq,
    e2eOptions = null,
    webProviderConfig = null,
    previousSnapshotFile = null,
    obsoleteOpFiles = [],
    nowMs = Date.now(),
  }) {
    const { bodyBytes, snapshotFile } = await this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    const relDeviceDir = `${cleanPrefix}/${deviceId}`;
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    if (useGlDriveApi) {
      const snapUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/${snapshotFile}`);
      const snapRes = await this._fetchWithRetry(snapUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      });
      if (snapRes.status === 404 || snapRes.status === 405) {
        useGlDriveApi = false;
      } else if (!snapRes.ok) {
        throw new Error(`Snapshot upload failed: HTTP ${snapRes.status}`);
      }
    }

    if (!useGlDriveApi) {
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
      ...(webProviderConfig ? { webProviderConfig } : {}),
    };

    if (useGlDriveApi) {
      const headUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/head.json`);
      const headRes = await this._fetchWithRetry(headUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    } else {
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
    }

    // Best-effort cleanup of replaced snapshot & superseded op files so Drive storage stays lean.
    const toDelete = [];
    const seenDelete = new Set();
    const queueDelete = (rel) => {
      const clean = String(rel || "").replace(/^\/+/, "");
      if (!clean || clean === snapshotFile || clean === "head.json" || seenDelete.has(clean)) return;
      seenDelete.add(clean);
      toDelete.push(clean);
    };
    if (previousSnapshotFile && previousSnapshotFile !== snapshotFile) {
      queueDelete(previousSnapshotFile);
    }
    for (const entry of obsoleteOpFiles || []) {
      const rel = typeof entry === "string" ? entry : entry?.file;
      if (rel) queueDelete(rel);
    }
    if (toDelete.length > 0) {
      if (useGlDriveApi) {
        await this._deleteGlDriveFilesBestEffort(
          glDriveApiUrl,
          glAuthHeader,
          toDelete.map((rel) => `${relDeviceDir}/${rel}`),
        );
      } else {
        await Promise.all(
          toDelete.map((rel) =>
            this._deleteWebdavFileBestEffort(
              this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, rel),
              authHeader,
            ),
          ),
        );
      }
    }

    return head;
  }

  /**
   * Uploads a tiny incremental delta op file under `ops/<startSeq>-<endSeq>.jsonl.gz(.mse2)`
   * while keeping the existing compacted snapshot intact so peers only download a few KB.
   */
  async pushDeltaOps({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    startSeq,
    endSeq,
    snapshotSeq,
    snapshotFile,
    existingOpFiles = [],
    e2eOptions = null,
    webProviderConfig = null,
    nowMs = Date.now(),
  }) {
    const startPad = String(startSeq).padStart(8, "0");
    const endPad = String(endSeq).padStart(8, "0");
    const { bodyBytes, fileName } = await this._encodePayloadFile(ops, `${startPad}-${endPad}`, e2eOptions);
    const relPath = `ops/${fileName}`;
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    const relDeviceDir = `${cleanPrefix}/${deviceId}`;
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    if (useGlDriveApi) {
      const opUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/${relPath}`);
      const opRes = await this._fetchWithRetry(opUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      });
      if (opRes.status === 404 || opRes.status === 405) {
        useGlDriveApi = false;
      } else if (!opRes.ok) {
        throw new Error(`Delta op upload failed: HTTP ${opRes.status}`);
      }
    }

    if (!useGlDriveApi) {
      const opUrl = this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, relPath);
      const putInit = {
        method: "PUT",
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      };
      let opRes = await this.httpFetch(opUrl, putInit);
      if (!opRes.ok && (opRes.status === 404 || opRes.status === 409)) {
        await this._ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId, subDir: "ops" });
        opRes = await this.httpFetch(opUrl, putInit);
      }
      if (!opRes.ok) {
        throw new Error(`Delta op upload failed: HTTP ${opRes.status}`);
      }
    }

    const opFiles = [
      ...(Array.isArray(existingOpFiles) ? existingOpFiles : []),
      {
        file: relPath,
        startSeq,
        endSeq,
        count: ops.length,
      },
    ];
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq: endSeq,
      snapshotSeq,
      snapshotFile,
      opFiles,
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
    };

    if (useGlDriveApi) {
      const headUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/head.json`);
      const headRes = await this._fetchWithRetry(headUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    } else {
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
    }
    return head;
  }

  /** Child folders of `relPath`, or `null` when it doesn't exist. `unsupported` means: use WebDAV instead. */
  async _listGlDriveDirectories(glDriveApiUrl, glAuthHeader, relPath) {
    const res = await this._fetchWithRetry(this._buildGlDriveEndpointUrl(glDriveApiUrl, "list", relPath), {
      method: "GET",
      headers: {
        Authorization: glAuthHeader,
        Accept: "application/json",
      },
    });
    if (res.status === 404 || res.status === 405) return { unsupported: true, directories: null };
    if (!res.ok) throw new Error(`GL Drive list failed: HTTP ${res.status}`);
    const listing = await res.json();
    if (!listing?.exists) return { unsupported: false, directories: null };
    const directories = (listing.directories || []).filter((dir) => typeof dir === "string" && dir);
    return { unsupported: false, directories };
  }

  /** Child names of `relPath`, or `null` when it doesn't exist. */
  async _listWebdavDirectories(baseUrl, authHeader, relPath) {
    const res = await this._fetchWithRetry(`${baseUrl}/${relPath}/`, {
      method: "PROPFIND",
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`,
    });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
    }
    const hrefsEnv = JSON.parse(this.bridge.parseWebdavHrefs(await res.text()));
    if (!hrefsEnv.ok) throw new Error(hrefsEnv.error || "Failed to parse WebDAV PROPFIND XML");

    const names = [];
    const prefixSegment = `/${relPath}/`;
    for (const rawHref of hrefsEnv.data || []) {
      const idx = rawHref.indexOf(prefixSegment);
      if (idx === -1) continue;
      const remainder = rawHref.slice(idx + prefixSegment.length).replace(/^\/+|\/+$/g, "");
      if (!remainder || remainder.includes("/")) continue;
      names.push(decodeURIComponent(remainder));
    }
    return names;
  }

  /** Object keys under `prefix`, relative to it, or `null` when the bucket doesn't exist. */
  async _listS3Keys({ baseUrl, region, accessKey, secretKey, prefix }) {
    const baseParsed = new URL(baseUrl);
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
    // Bucket root is origin + first path segment when using path-style URLs (e.g. https://endpoint/bucket/prefix)
    const pathSegments = baseParsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    const bucketRootUrl = new URL(`${baseParsed.origin}/${pathSegments[0] || ""}`);
    const objectPrefix = `${[...pathSegments.slice(1), cleanPrefix].join("/")}/`;

    const keys = [];
    let continuationToken = null;
    const seenTokens = new Set();
    for (let page = 0; page < MAX_S3_LIST_PAGES; page++) {
      const queryPairs = [
        ["list-type", "2"],
        ["prefix", objectPrefix],
      ];
      if (continuationToken) {
        queryPairs.push(["continuation-token", continuationToken]);
      }
      const canonicalQuery = queryPairs
        .map(([k, v]) => `${encodeS3Component(k)}=${encodeS3Component(v)}`)
        .sort()
        .join("&");
      const listRes = await this._fetchWithRetry(`${bucketRootUrl.toString()}?${canonicalQuery}`, () => ({
        method: "GET",
        headers: this._signS3("GET", bucketRootUrl, region, accessKey, secretKey, "", canonicalQuery),
      }));
      if (listRes.status === 404 && page === 0) return null;
      if (!listRes.ok) {
        throw new Error(`S3 ListObjectsV2 failed: HTTP ${listRes.status}`);
      }

      const xml = await listRes.text();
      const keysEnv = JSON.parse(this.bridge.parseS3ListObjectsKeys(xml));
      if (!keysEnv.ok) throw new Error(keysEnv.error || "Failed to parse S3 ListObjectsV2 XML");
      for (const key of keysEnv.data || []) {
        const idx = key.indexOf(objectPrefix);
        if (idx !== -1) keys.push(key.slice(idx + objectPrefix.length));
      }

      const nextToken = parseS3ContinuationToken(xml);
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
    return keys;
  }

  /** `connection.accessKey` selects S3. Otherwise GL Drive when it has a token, else WebDAV. */
  async _requestFile(connection, method, relPath, bytes = null) {
    const { baseUrl, authHeader, glDriveApiUrl, glDriveBearerToken, region, accessKey, secretKey } = connection;
    const init = (headers) => ({
      method,
      headers: { ...headers, ...(bytes ? { "Content-Type": "application/octet-stream" } : {}) },
      ...(bytes ? { body: bytes } : {}),
    });
    const fileUrl = `${String(baseUrl || "").replace(/\/+$/, "")}/${relPath}`;
    if (accessKey) {
      const payload = bytes ? uint8ArrayToBase64(bytes) : "";
      return this._fetchWithRetry(fileUrl, () =>
        init(this._signS3(method, new URL(fileUrl), region, accessKey, secretKey, payload)),
      );
    }
    if (glDriveApiUrl && glDriveBearerToken) {
      const res = await this._fetchWithRetry(
        this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", relPath),
        init({ Authorization: `Bearer ${glDriveBearerToken}` }),
      );
      const unsupported = method === "PUT" && (res.status === 404 || res.status === 405);
      if (!unsupported) return res;
    }
    return this._fetchWithRetry(fileUrl, init(authHeader ? { Authorization: authHeader } : {}));
  }

  /**
   * Publishes a private profile's name and settings, encrypted with that profile's own passphrase, so another
   * device can find the profile with `findProfiles`. The Android app reads and writes the same file.
   */
  async publishProfileInfo(connection, passphrase, { profileId, displayName, isNsfwVault, isHidden }) {
    const info = { schemaVersion: 1, profileId, displayName, isNsfwVault, isHidden };
    const plain = uint8ArrayToBase64(new TextEncoder().encode(JSON.stringify(info)));
    const env = JSON.parse(this.bridge.encryptE2eMse2Base64(passphrase, plain));
    if (!env.ok) throw new Error(env.error || "Failed to encrypt profile info");
    const relPath = `profiles/${profileId}/${PROFILE_INFO_FILE}`;
    const res = await this._requestFile(connection, "PUT", relPath, base64ToUint8Array(env.data));
    if (!res.ok) throw new Error(`Profile info upload failed: HTTP ${res.status}`);
  }

  /** Private profiles in this storage that `passphrase` opens. Says nothing about the ones it doesn't open. */
  async findProfiles(connection, passphrase) {
    const found = [];
    const { profileIds, reachable } = await this._listProfileIds(connection);
    for (const profileId of profileIds) {
      const res = await this._requestFile(reachable, "GET", `profiles/${profileId}/${PROFILE_INFO_FILE}`);
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`Profile info download failed: HTTP ${res.status}`);
      const bytes = uint8ArrayToBase64(new Uint8Array(await res.arrayBuffer()));
      const env = JSON.parse(this.bridge.decryptE2ePayloadBase64(passphrase, "", bytes));
      if (!env.ok) continue;
      const info = JSON.parse(new TextDecoder().decode(base64ToUint8Array(env.data)));
      if (info?.profileId !== profileId || !String(info.displayName || "").trim()) continue;
      found.push({
        profileId,
        displayName: String(info.displayName).trim(),
        isNsfwVault: Boolean(info.isNsfwVault),
        isHidden: Boolean(info.isHidden),
      });
    }
    return found;
  }

  /** `reachable` is the connection to read those profiles with: without GL Drive's API if the server lacks it. */
  async _listProfileIds(connection) {
    const { baseUrl, authHeader, glDriveApiUrl, glDriveBearerToken, region, accessKey, secretKey } = connection;
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    let reachable = connection;
    let names = null;
    if (accessKey) {
      const keys = await this._listS3Keys({ baseUrl: cleanBase, region, accessKey, secretKey, prefix: "profiles" });
      names = (keys || []).filter((k) => k.endsWith(`/${PROFILE_INFO_FILE}`)).map((k) => k.split("/")[0]);
    } else {
      if (glDriveApiUrl && glDriveBearerToken) {
        const listing = await this._listGlDriveDirectories(glDriveApiUrl, `Bearer ${glDriveBearerToken}`, "profiles");
        names = listing.directories;
        if (listing.unsupported) reachable = { baseUrl, authHeader };
      } else {
        reachable = { baseUrl, authHeader };
      }
      if (!reachable.glDriveApiUrl) names = await this._listWebdavDirectories(cleanBase, authHeader, "profiles");
    }
    const profileIds = [...new Set(names || [])].filter((id) => /^[A-Za-z0-9_-]{3,64}$/.test(id));
    return { profileIds, reachable };
  }

  /**
   * Discovers peer devices via GL Drive App REST API (preferred for GLC Drive) or WebDAV PROPFIND,
   * checks peer head.json concurrently, downloads ONLY unseen delta opFiles (or snapshot if peer compacted
   * past lastSeenSeq), auto-decrypts `.mse2`/`.mse1`, and merges operations via `msync-core` LWW engine.
   */
  async pullAndMergeWebdavPeers({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    localDeviceId,
    initialState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} },
    e2eOptions = null,
    knownPeerHeads = null,
    nowMs = Date.now(),
  }) {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    const emptyResult = () => ({
      state: initialState,
      peersSynced: [],
      peerHeads: {},
      changedPeers: 0,
      totalApplied: 0,
      skippedStale: 0,
      skippedTombstoned: 0,
      ops: [],
      incompletePeers: [],
      portableRepos: {},
      portablePlugins: {},
      extensionStores: {},
      tracks: {},
      webProviderConfig: null,
    });

    let directories = null;
    if (useGlDriveApi) {
      const listing = await this._listGlDriveDirectories(glDriveApiUrl, glAuthHeader, cleanPrefix);
      if (listing.unsupported) useGlDriveApi = false;
      else directories = listing.directories;
    }
    if (!useGlDriveApi) {
      directories = await this._listWebdavDirectories(cleanBase, authHeader, cleanPrefix);
    }
    if (!directories) return emptyResult();
    const peerIds = new Set(directories.filter((dir) => dir !== localDeviceId));

    // Fetch all peer head.json descriptors concurrently (1 RTT instead of N sequential RTTs).
    const peerHeadEntries = (
      await Promise.all(
        Array.from(peerIds).map(async (peerId) => {
          const prevKnown = knownPeerHeads?.[peerId];
          const headUrl = useGlDriveApi
            ? this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${cleanPrefix}/${peerId}/head.json`)
            : this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId);
          const headers = useGlDriveApi
            ? { Authorization: glAuthHeader }
            : authHeader
              ? { Authorization: authHeader }
              : {};
          if (useGlDriveApi && prevKnown?.headEtag && !prevKnown.failedFiles?.length) {
            headers["If-None-Match"] = prevKnown.headEtag;
          }
          const headRes = useGlDriveApi
            ? await this._fetchWithRetry(headUrl, { method: "GET", headers })
            : await this.httpFetch(headUrl, { method: "GET", headers });
          if (headRes.status === 304 && prevKnown) {
            const responseEtag = headRes.headers?.get?.("ETag") || headRes.headers?.get?.("etag") || prevKnown.headEtag;
            return {
              peerId,
              notModified: true,
              headEtag: responseEtag || null,
              head: {
                deviceId: peerId,
                deviceName: prevKnown.deviceName || peerId,
                headSeq: Number(prevKnown.headSeq) || 0,
                snapshotSeq: Number(prevKnown.snapshotSeq) || 0,
                updatedAt: Number(prevKnown.updatedAt) || 0,
              },
            };
          }
          if (!headRes.ok) return null;
          const head = await headRes.json();
          const headEtag = headRes.headers?.get?.("ETag") || headRes.headers?.get?.("etag") || null;
          return { peerId, head, headEtag, notModified: false };
        }),
      )
    ).filter(Boolean);

    let currentState = initialState;
    const peersSynced = [];
    const peerHeads = {};
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    let changedPeers = 0;
    const incompletePeers = [];
    let latestWebProviderConfig = null;

    for (const { peerId, head, headEtag, notModified } of peerHeadEntries) {
      const headSeq = Number(head.headSeq) || 0;
      const snapshotSeq = Number(head.snapshotSeq) || 0;
      const updatedAt = Number(head.updatedAt) || 0;
      const deviceName = head.deviceName || peerId;
      peerHeads[peerId] = {
        headSeq,
        snapshotSeq,
        updatedAt,
        deviceName,
        ...(headEtag ? { headEtag } : {}),
      };
      if (
        head.webProviderConfig &&
        typeof head.webProviderConfig === "object" &&
        (!latestWebProviderConfig ||
          (Number(head.webProviderConfig.updatedAtMs) || 0) >=
            (Number(latestWebProviderConfig.updatedAtMs) || 0))
      ) {
        latestWebProviderConfig = head.webProviderConfig;
      }

      const prevKnown = knownPeerHeads?.[peerId];
      const unchanged = Boolean(
        notModified ||
          (prevKnown &&
            headSeq <= (Number(prevKnown.headSeq) || 0) &&
            updatedAt <= (Number(prevKnown.updatedAt) || 0)),
      );
      if (unchanged && !prevKnown?.failedFiles?.length) {
        peersSynced.push({ deviceId: peerId, deviceName, headSeq, unchanged: true });
        continue;
      }

      const { ops, failedFiles } = await this._pullPeerFiles({
        peerId,
        head,
        prevKnown,
        e2eOptions,
        nowMs,
        fetchFile: (fileName) => {
          const fileUrl = useGlDriveApi
            ? this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${cleanPrefix}/${peerId}/${fileName}`)
            : this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName);
          return this.httpFetch(fileUrl, {
            method: "GET",
            headers: useGlDriveApi
              ? { Authorization: glAuthHeader }
              : authHeader
                ? { Authorization: authHeader }
                : {},
          });
        },
      });
      for (const op of ops) collectedOps.push(op);
      if (failedFiles.length > 0) {
        peerHeads[peerId].failedFiles = failedFiles;
        incompletePeers.push({ deviceId: peerId, deviceName, failedFileCount: failedFiles.length });
      }
      if (!unchanged || ops.length > 0) changedPeers += 1;
      peersSynced.push({ deviceId: peerId, deviceName, headSeq, ...(unchanged ? { unchanged } : {}) });
    }

    if (collectedOps.length > 0) {
      const merged = await this._mergeBatchedOpsAsync(collectedOps, currentState);
      currentState = merged.state;
      totalApplied += merged.applied;
      skippedStale += merged.skippedStale;
      skippedTombstoned += merged.skippedTombstoned;
    }

    const { portableRepos, portablePlugins, extensionStores, tracks } =
      mergePortableReposAndStores(collectedOps);
    return {
      state: currentState,
      peersSynced,
      peerHeads,
      changedPeers,
      totalApplied,
      skippedStale,
      skippedTombstoned,
      ops: collectedOps,
      incompletePeers,
      portableRepos,
      portablePlugins,
      extensionStores,
      tracks,
      webProviderConfig: latestWebProviderConfig,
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

  async _deleteS3FileBestEffort(urlStr, region, accessKey, secretKey) {
    try {
      const urlObj = new URL(urlStr);
      const headers = this._signS3("DELETE", urlObj, region, accessKey, secretKey);
      await this.httpFetch(urlObj.toString(), { method: "DELETE", headers });
    } catch {
      // ignore cleanup failures
    }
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
    webProviderConfig = null,
    previousSnapshotFile = null,
    obsoleteOpFiles = [],
    nowMs = Date.now(),
  }) {
    const { bodyBytes, wireBase64, snapshotFile } = await this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const snapshotUrl = new URL(this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile));
    const snapRes = await this._fetchWithRetry(snapshotUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", snapshotUrl, region, accessKey, secretKey, wireBase64),
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    }));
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
      ...(webProviderConfig ? { webProviderConfig } : {}),
    };
    const headJson = JSON.stringify(head);
    const headBytes = new TextEncoder().encode(headJson);
    const headBytesBase64 = uint8ArrayToBase64(headBytes);
    const headUrl = new URL(this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId));
    const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", headUrl, region, accessKey, secretKey, headBytesBase64),
        "Content-Type": "application/json",
      },
      body: headBytes,
    }));
    if (!headRes.ok) {
      throw new Error(`S3 head.json upload failed: HTTP ${headRes.status}`);
    }

    const toDelete = [];
    const seenDelete = new Set();
    const queueDelete = (rel) => {
      const clean = String(rel || "").replace(/^\/+/, "");
      if (!clean || clean === snapshotFile || clean === "head.json" || seenDelete.has(clean)) return;
      seenDelete.add(clean);
      toDelete.push(clean);
    };
    if (previousSnapshotFile && previousSnapshotFile !== snapshotFile) {
      queueDelete(previousSnapshotFile);
    }
    for (const entry of obsoleteOpFiles || []) {
      const rel = typeof entry === "string" ? entry : entry?.file;
      if (rel) queueDelete(rel);
    }
    if (toDelete.length > 0) {
      await Promise.all(
        toDelete.map((rel) =>
          this._deleteS3FileBestEffort(
            this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, rel),
            region,
            accessKey,
            secretKey,
          ),
        ),
      );
    }

    return head;
  }

  async pushDeltaOpsS3({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    startSeq,
    endSeq,
    snapshotSeq,
    snapshotFile,
    existingOpFiles = [],
    e2eOptions = null,
    webProviderConfig = null,
    nowMs = Date.now(),
  }) {
    const startPad = String(startSeq).padStart(8, "0");
    const endPad = String(endSeq).padStart(8, "0");
    const { bodyBytes, wireBase64, fileName } = await this._encodePayloadFile(
      ops,
      `${startPad}-${endPad}`,
      e2eOptions,
    );
    const relPath = `ops/${fileName}`;
    const opUrl = new URL(this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, relPath));
    const opRes = await this._fetchWithRetry(opUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", opUrl, region, accessKey, secretKey, wireBase64),
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    }));
    if (!opRes.ok) {
      throw new Error(`S3 delta op upload failed: HTTP ${opRes.status}`);
    }

    const opFiles = [
      ...(Array.isArray(existingOpFiles) ? existingOpFiles : []),
      {
        file: relPath,
        startSeq,
        endSeq,
        count: ops.length,
      },
    ];
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq: endSeq,
      snapshotSeq,
      snapshotFile,
      opFiles,
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
    };
    const headBytes = new TextEncoder().encode(JSON.stringify(head));
    const headBytesBase64 = uint8ArrayToBase64(headBytes);
    const headUrl = new URL(this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId));
    const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", headUrl, region, accessKey, secretKey, headBytesBase64),
        "Content-Type": "application/json",
      },
      body: headBytes,
    }));
    if (!headRes.ok) {
      throw new Error(`S3 head.json upload failed: HTTP ${headRes.status}`);
    }
    return head;
  }

  /**
   * Discovers peer devices via S3 ListObjectsV2 (with ContinuationToken pagination & transient retries),
   * checks peer head.json concurrently, downloads ONLY unseen delta opFiles (or snapshot if peer compacted
   * past lastSeenSeq), auto-decrypts `.mse2`/`.mse1`, and merges via `msync-core`.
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
    knownPeerHeads = null,
    nowMs = Date.now(),
  }) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const keys = await this._listS3Keys({ baseUrl: cleanBase, region, accessKey, secretKey, prefix: devicesPrefix });
    if (!keys) {
      return {
        state: initialState,
        peersSynced: [],
        peerHeads: {},
        changedPeers: 0,
        totalApplied: 0,
        skippedStale: 0,
        skippedTombstoned: 0,
        ops: [],
        incompletePeers: [],
        portableRepos: {},
        portablePlugins: {},
        extensionStores: {},
        tracks: {},
        webProviderConfig: null,
      };
    }
    const peerIds = new Set();
    for (const key of keys) {
      const slash = key.indexOf("/");
      if (slash > 0 && key.slice(0, slash) !== localDeviceId) peerIds.add(key.slice(0, slash));
    }

    const peerHeadEntries = (
      await Promise.all(
        Array.from(peerIds).map(async (peerId) => {
          const headUrl = new URL(this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId));
          const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
            method: "GET",
            headers: this._signS3("GET", headUrl, region, accessKey, secretKey),
          }));
          if (!headRes.ok) return null;
          const head = await headRes.json();
          return { peerId, head };
        }),
      )
    ).filter(Boolean);

    let currentState = initialState;
    const peersSynced = [];
    const peerHeads = {};
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    let changedPeers = 0;
    const incompletePeers = [];
    let latestWebProviderConfig = null;

    for (const { peerId, head } of peerHeadEntries) {
      const headSeq = Number(head.headSeq) || 0;
      const snapshotSeq = Number(head.snapshotSeq) || 0;
      const updatedAt = Number(head.updatedAt) || 0;
      const deviceName = head.deviceName || peerId;
      peerHeads[peerId] = { headSeq, snapshotSeq, updatedAt, deviceName };
      if (
        head.webProviderConfig &&
        typeof head.webProviderConfig === "object" &&
        (!latestWebProviderConfig ||
          (Number(head.webProviderConfig.updatedAtMs) || 0) >=
            (Number(latestWebProviderConfig.updatedAtMs) || 0))
      ) {
        latestWebProviderConfig = head.webProviderConfig;
      }

      const prevKnown = knownPeerHeads?.[peerId];
      const unchanged = Boolean(
        prevKnown &&
          headSeq <= (Number(prevKnown.headSeq) || 0) &&
          updatedAt <= (Number(prevKnown.updatedAt) || 0),
      );
      if (unchanged && !prevKnown.failedFiles?.length) {
        peersSynced.push({ deviceId: peerId, deviceName, headSeq, unchanged });
        continue;
      }

      const { ops, failedFiles } = await this._pullPeerFiles({
        peerId,
        head,
        prevKnown,
        e2eOptions,
        nowMs,
        fetchFile: (fileName) => {
          const fileUrl = new URL(this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName));
          return this._fetchWithRetry(fileUrl.toString(), () => ({
            method: "GET",
            headers: this._signS3("GET", fileUrl, region, accessKey, secretKey),
          }));
        },
      });
      for (const op of ops) collectedOps.push(op);
      if (failedFiles.length > 0) {
        peerHeads[peerId].failedFiles = failedFiles;
        incompletePeers.push({ deviceId: peerId, deviceName, failedFileCount: failedFiles.length });
      }
      if (!unchanged || ops.length > 0) changedPeers += 1;
      peersSynced.push({ deviceId: peerId, deviceName, headSeq, ...(unchanged ? { unchanged } : {}) });
    }

    if (collectedOps.length > 0) {
      const merged = await this._mergeBatchedOpsAsync(collectedOps, currentState);
      currentState = merged.state;
      totalApplied += merged.applied;
      skippedStale += merged.skippedStale;
      skippedTombstoned += merged.skippedTombstoned;
    }

    const { portableRepos, portablePlugins, extensionStores, tracks } =
      mergePortableReposAndStores(collectedOps);
    return {
      state: currentState,
      peersSynced,
      peerHeads,
      changedPeers,
      totalApplied,
      skippedStale,
      skippedTombstoned,
      ops: collectedOps,
      incompletePeers,
      portableRepos,
      portablePlugins,
      extensionStores,
      tracks,
      webProviderConfig: latestWebProviderConfig,
    };
  }
}

export function mergePortableReposAndStores(ops) {
  const portableRepos = {};
  const portablePlugins = {};
  const extensionStores = {};
  const tracks = {};
  for (const op of ops || []) {
    if (!op || typeof op !== "object") continue;
    const ts = Number(op.timestamp) || 0;
    if (op.type === "PORTABLE_REPO_UPSERT" || op.type === "PORTABLE_REPO_DELETE") {
      const url = String(op.portableRepoUrl || "").trim();
      if (!url) continue;
      const prev = portableRepos[url];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "PORTABLE_REPO_DELETE") {
          portableRepos[url] = {
            indexUrl: url,
            name: prev?.name || "",
            signingKeyHex: prev?.signingKeyHex || null,
            updatedAtMs: ts,
            deleted: true,
          };
        } else {
          portableRepos[url] = {
            indexUrl: url,
            name: String(op.portableRepoName || prev?.name || "").trim(),
            signingKeyHex: op.portableRepoSigningKey ? String(op.portableRepoSigningKey).trim() : null,
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
      if (op.type === "PORTABLE_REPO_UPSERT" && Array.isArray(op.portableInstalledPlugins)) {
        for (const p of op.portableInstalledPlugins) {
          const pluginId = String(p?.pluginId || "").trim();
          if (!pluginId) continue;
          const pTs = Number(p.updatedAtMs ?? p.installedAtMs ?? ts) || 0;
          const prevP = portablePlugins[pluginId];
          if (!prevP || pTs >= prevP.updatedAtMs) {
            if (p.deleted) {
              portablePlugins[pluginId] = {
                pluginId,
                name: prevP?.name || String(p.name || "").trim(),
                repoIndexUrl: prevP?.repoIndexUrl || url,
                pluginUrl: prevP?.pluginUrl || null,
                sha256Hex: prevP?.sha256Hex || null,
                isNsfw: Boolean(prevP?.isNsfw || p.isNsfw),
                updatedAtMs: pTs,
                deleted: true,
              };
            } else {
              portablePlugins[pluginId] = {
                pluginId,
                name: String(p.name || prevP?.name || pluginId).trim(),
                repoIndexUrl: String(p.repoIndexUrl || url).trim(),
                pluginUrl: p.pluginUrl ? String(p.pluginUrl).trim() : prevP?.pluginUrl || null,
                sha256Hex: p.sha256Hex ? String(p.sha256Hex).trim().toLowerCase() : prevP?.sha256Hex || null,
                isNsfw: Boolean(p.isNsfw),
                updatedAtMs: pTs,
                deleted: false,
              };
            }
          }
        }
      }
    } else if (op.type === "EXTENSION_STORE_UPSERT" || op.type === "EXTENSION_STORE_DELETE") {
      const url = String(op.extensionStoreUrl || "").trim();
      if (!url) continue;
      const prev = extensionStores[url];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "EXTENSION_STORE_DELETE") {
          extensionStores[url] = {
            url,
            name: prev?.name || "",
            updatedAtMs: ts,
            deleted: true,
          };
        } else {
          extensionStores[url] = {
            url,
            name: String(op.extensionStoreName || prev?.name || "").trim(),
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
    } else if (op.type === "TRACK_UPSERT" || op.type === "TRACK_DELETE") {
      const mSource = Number(op.manga?.source) || 0;
      const mUrl = String(op.manga?.url || "").trim();
      const trackerId = Number(op.trackerId ?? op.track?.trackerId) || 0;
      if (!mUrl || !trackerId) continue;
      const tKey = `${mSource}|${mUrl}|${trackerId}`;
      const prev = tracks[tKey];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "TRACK_DELETE") {
          tracks[tKey] = {
            manga: { source: mSource, url: mUrl },
            trackerId,
            updatedAtMs: ts,
            deleted: true,
          };
        } else if (op.track && typeof op.track === "object") {
          tracks[tKey] = {
            manga: { source: mSource, url: mUrl },
            trackerId,
            remoteId: Number(op.track.remoteId) || 0,
            title: String(op.track.title || op.mangaMeta?.title || "").trim(),
            lastChapterRead: Number(op.track.lastChapterRead) || 0,
            totalChapters: Number(op.track.totalChapters) || 0,
            status: Number(op.track.status) || 0,
            score: Number(op.track.score) || 0,
            remoteUrl: String(op.track.remoteUrl || "").trim(),
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
    }
  }
  return { portableRepos, portablePlugins, extensionStores, tracks };
}

function parseRawSyncOpsJsonl(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    try {
      out.push(JSON.parse(clean));
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

async function gzipUtf8(text) {
  if (typeof CompressionStream !== "function") return null;
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function gunzipUtf8(bytes) {
  if (typeof DecompressionStream !== "function" || !bytes || bytes.length < 2) return null;
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  } catch {
    return null;
  }
}

function unescapeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

/**
 * Extracts `<NextContinuationToken>` from an S3 ListObjectsV2 XML response when `<IsTruncated>true</IsTruncated>`.
 */
export function parseS3ContinuationToken(xml) {
  const text = String(xml || "");
  if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text)) {
    return null;
  }
  const match = text.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i);
  if (!match) return null;
  const token = unescapeXmlEntities(match[1].trim());
  return token || null;
}

/**
 * Identifies remote peer devices whose last `updatedAt` timestamp exceeds `maxAgeMs` (default 90 days),
 * always excluding `localDeviceId` so the active device is never flagged for garbage collection.
 */
export function findStalePeerDevices({
  peerHeads = {},
  localDeviceId = "",
  maxAgeMs = DEFAULT_STALE_DEVICE_AGE_MS,
  nowMs = Date.now(),
} = {}) {
  const thresholdMs = Math.max(0, Number(maxAgeMs) || DEFAULT_STALE_DEVICE_AGE_MS);
  const stale = [];
  for (const [deviceId, head] of Object.entries(peerHeads || {})) {
    if (!deviceId || deviceId === localDeviceId) continue;
    const updatedAt = Number(head?.updatedAt ?? head?.updatedAtMs ?? 0);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue;
    const ageMs = nowMs - updatedAt;
    if (ageMs > thresholdMs) {
      stale.push({
        deviceId,
        deviceName: String(head?.deviceName || deviceId),
        updatedAt,
        ageMs,
      });
    }
  }
  return stale.sort((a, b) => a.updatedAt - b.updatedAt);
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
