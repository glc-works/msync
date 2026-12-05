/* tslint:disable */
/* eslint-disable */

export function add_profile(request_json: string): string;

export function apply_sync_batch(request_json: string): string;

export function build_source_plugin_request(request_json: string): string;

export function canonicalize_tag(raw: string): string;

export function compact_sync_ops(ops_json: string): string;

export function decode_sync_ops_gzip_base64(gzip_base64: string): string;

export function decrypt_e2e_payload_base64(secret: string, salt_hex: string, envelope_base64: string): string;

export function encode_sync_ops_gzip_base64(ops_json: string): string;

export function encrypt_e2e_mse2_base64(secret: string, plaintext_base64: string): string;

export function encrypt_e2e_payload_base64(secret: string, salt_hex: string, plaintext_base64: string): string;

export function enrich_works_from_catalog(request_json: string): string;

export function export_tachibk_bytes(works_json: string, now_ms: number): Uint8Array;

export function import_tachibk_base64(tachibk_base64: string, device_id: string, now_ms: bigint): string;

export function import_tachibk_bytes(bytes: Uint8Array | number[], device_id: string, now_ms: number): string;

export function inspect_cbz_bytes(bytes: Uint8Array | number[]): string;

export function match_canonical_work(request_json: string): string;

export function pack_cbz_bytes(pages_json: string, meta_json: string): Uint8Array;

export function pair_downloads(request_json: string): string;

export function parse_chapter_number(name: string, explicit_number?: number | null): string;

export function parse_s3_list_objects_keys(xml: string): string;

export function parse_source_plugin_response(request_json: string): string;

export function parse_webdav_hrefs(xml: string): string;

export function read_cbz_entry_bytes(bytes: Uint8Array | number[], entry_name: string): Uint8Array;

export function recommend_tags(request_json: string): string;

export function sign_s3_request(request_json: string): string;

export function unlock_profile_by_pin(request_json: string): string;

export function verify_source_plugin_bundle(request_json: string): string;

export function verify_source_repo_index(request_json: string): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly add_profile: (a: number, b: number) => [number, number];
    readonly apply_sync_batch: (a: number, b: number) => [number, number];
    readonly build_source_plugin_request: (a: number, b: number) => [number, number];
    readonly canonicalize_tag: (a: number, b: number) => [number, number];
    readonly compact_sync_ops: (a: number, b: number) => [number, number];
    readonly decode_sync_ops_gzip_base64: (a: number, b: number) => [number, number];
    readonly decrypt_e2e_payload_base64: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly encode_sync_ops_gzip_base64: (a: number, b: number) => [number, number];
    readonly encrypt_e2e_mse2_base64: (a: number, b: number, c: number, d: number) => [number, number];
    readonly encrypt_e2e_payload_base64: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly enrich_works_from_catalog: (a: number, b: number) => [number, number];
    readonly export_tachibk_bytes: (a: number, b: number, c: number) => [number, number, number, number];
    readonly import_tachibk_base64: (a: number, b: number, c: number, d: number, e: bigint) => [number, number];
    readonly import_tachibk_bytes: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly inspect_cbz_bytes: (a: number, b: number) => [number, number];
    readonly match_canonical_work: (a: number, b: number) => [number, number];
    readonly pack_cbz_bytes: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly pair_downloads: (a: number, b: number) => [number, number];
    readonly parse_chapter_number: (a: number, b: number, c: number, d: number) => [number, number];
    readonly parse_s3_list_objects_keys: (a: number, b: number) => [number, number];
    readonly parse_source_plugin_response: (a: number, b: number) => [number, number];
    readonly parse_webdav_hrefs: (a: number, b: number) => [number, number];
    readonly read_cbz_entry_bytes: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly recommend_tags: (a: number, b: number) => [number, number];
    readonly sign_s3_request: (a: number, b: number) => [number, number];
    readonly unlock_profile_by_pin: (a: number, b: number) => [number, number];
    readonly verify_source_plugin_bundle: (a: number, b: number) => [number, number];
    readonly verify_source_repo_index: (a: number, b: number) => [number, number];
    readonly msync_add_profile: (a: number) => number;
    readonly msync_apply_sync_batch: (a: number) => number;
    readonly msync_build_source_plugin_request: (a: number) => number;
    readonly msync_canonicalize_tag: (a: number) => number;
    readonly msync_decode_sync_ops_gzip_base64: (a: number) => number;
    readonly msync_decrypt_e2e_payload_base64: (a: number, b: number, c: number) => number;
    readonly msync_encode_sync_ops_gzip_base64: (a: number) => number;
    readonly msync_encrypt_e2e_mse2_base64: (a: number, b: number) => number;
    readonly msync_encrypt_e2e_payload_base64: (a: number, b: number, c: number) => number;
    readonly msync_enrich_works_from_catalog: (a: number) => number;
    readonly msync_export_tachibk_base64: (a: number, b: bigint) => number;
    readonly msync_free_string: (a: number) => void;
    readonly msync_import_tachibk_base64: (a: number, b: number, c: bigint) => number;
    readonly msync_inspect_cbz_base64: (a: number) => number;
    readonly msync_match_canonical_work: (a: number) => number;
    readonly msync_pair_downloads: (a: number) => number;
    readonly msync_parse_chapter_number: (a: number, b: number, c: number) => number;
    readonly msync_parse_s3_list_objects_keys: (a: number) => number;
    readonly msync_parse_source_plugin_response: (a: number) => number;
    readonly msync_parse_webdav_hrefs: (a: number) => number;
    readonly msync_read_cbz_entry_base64: (a: number, b: number) => number;
    readonly msync_recommend_tags: (a: number) => number;
    readonly msync_sign_s3_request: (a: number) => number;
    readonly msync_unlock_profile_by_pin: (a: number) => number;
    readonly msync_verify_source_plugin_bundle: (a: number) => number;
    readonly msync_verify_source_repo_index: (a: number) => number;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
