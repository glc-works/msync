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
