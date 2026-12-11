/**
 * Browser WebAssembly bridge wrapping `msync-wasm` (`../wasm/msync_wasm.js`).
 * Implements the `MsyncCoreBridge` interface shared with `packages/core-ts`.
 */
import initWasm, * as wasm from "../wasm/msync_wasm.js";

let initPromise = null;

export async function loadMsyncWasm() {
  if (!initPromise) {
    initPromise = initWasm().then(() => createWasmBridge(wasm));
  }
  return initPromise;
}

export function createWasmBridge(mod) {
  return {
    coreInfo() {
      return typeof mod.core_info === "function"
        ? mod.core_info()
        : JSON.stringify({
            ok: true,
            data: { version: "0.3.0", schemaVersion: 1, pluginAbiVersion: 1, capabilities: [] },
          });
    },
    canonicalizeTag(raw) {
      return mod.canonicalize_tag(raw);
    },
    recommendTags(reqJson) {
      return mod.recommend_tags(reqJson);
    },
    parseChapterNumber(name, explicitNumber = null) {
      return mod.parse_chapter_number(
        name,
        explicitNumber === null || explicitNumber === undefined ? undefined : Number(explicitNumber),
      );
    },
    matchCanonicalWork(reqJson) {
      return mod.match_canonical_work(reqJson);
    },
    enrichWorksFromCatalog(reqJson) {
      return mod.enrich_works_from_catalog(reqJson);
    },
    encodeSyncOpsGzipBase64(opsJson) {
      return mod.encode_sync_ops_gzip_base64(opsJson);
    },
    decodeSyncOpsGzipBase64(gzipBase64) {
      return mod.decode_sync_ops_gzip_base64(gzipBase64);
    },
    applySyncBatch(reqJson) {
      return mod.apply_sync_batch(reqJson);
    },
    compactSyncOps(opsJson) {
      return mod.compact_sync_ops(opsJson);
    },
    signS3Request(reqJson) {
      return mod.sign_s3_request(reqJson);
    },
    parseWebdavHrefs(xml) {
      return mod.parse_webdav_hrefs(xml);
    },
    parseS3ListObjectsKeys(xml) {
      return mod.parse_s3_list_objects_keys(xml);
    },
    importTachibkBytes(uint8Array, deviceId, nowMs = Date.now()) {
      return mod.import_tachibk_bytes(uint8Array, deviceId, nowMs);
    },
    exportTachibkBytes(worksJson, nowMs = Date.now()) {
      return mod.export_tachibk_bytes(worksJson, nowMs);
    },
    inspectCbzBytes(uint8Array) {
      return mod.inspect_cbz_bytes(uint8Array);
    },
    readCbzEntryBytes(uint8Array, entryName) {
      return mod.read_cbz_entry_bytes(uint8Array, entryName);
    },
    packCbzBytes(pagesJson, metaJson) {
      return mod.pack_cbz_bytes(pagesJson, metaJson);
    },
    pairDownloads(reqJson) {
      return mod.pair_downloads(reqJson);
    },
    addProfile(reqJson) {
      return mod.add_profile(reqJson);
    },
    unlockProfileByPin(reqJson) {
      return mod.unlock_profile_by_pin(reqJson);
    },
    encryptE2ePayloadBase64(secret, saltHex, plaintextBase64) {
      return mod.encrypt_e2e_payload_base64(secret, saltHex, plaintextBase64);
    },
    encryptE2eMse2Base64(secret, plaintextBase64) {
      return mod.encrypt_e2e_mse2_base64(secret, plaintextBase64);
    },
    decryptE2ePayloadBase64(secret, saltHex, envelopeBase64) {
      return mod.decrypt_e2e_payload_base64(secret, saltHex, envelopeBase64);
    },
    verifySourceRepoIndex(reqJson) {
      return mod.verify_source_repo_index(reqJson);
    },
    verifySourcePluginBundle(reqJson) {
      return mod.verify_source_plugin_bundle(reqJson);
    },
    buildSourcePluginRequest(reqJson) {
      return mod.build_source_plugin_request(reqJson);
    },
    parseSourcePluginResponse(reqJson) {
      return mod.parse_source_plugin_response(reqJson);
    },
  };
}

export function unwrapEnvelope(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!parsed.ok) {
    const err = new Error(parsed.error || "MSync core operation failed");
    if (parsed.errorCode) err.code = parsed.errorCode;
    throw err;
  }
  return parsed.data;
}
