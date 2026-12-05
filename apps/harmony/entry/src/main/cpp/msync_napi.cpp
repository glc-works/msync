#include "napi/native_api.h"
#include <string>

// Symbols provided by `libmsync_ffi.so` compiled from `glc-works/msync-core` for `aarch64-unknown-linux-ohos`.
extern "C" {
char* msync_canonicalize_tag(const char* raw);
char* msync_recommend_tags(const char* request_json);
char* msync_apply_sync_batch(const char* request_json);
char* msync_encode_sync_ops_gzip_base64(const char* ops_json);
char* msync_decode_sync_ops_gzip_base64(const char* gzip_base64);
char* msync_parse_webdav_hrefs(const char* xml);
char* msync_parse_s3_list_objects_keys(const char* xml);
char* msync_import_tachibk_base64(const char* tachibk_base64, const char* device_id, int64_t now_ms);
char* msync_export_tachibk_base64(const char* works_json, int64_t now_ms);
char* msync_inspect_cbz_base64(const char* cbz_base64);
char* msync_read_cbz_entry_base64(const char* cbz_base64, const char* entry_name);
char* msync_add_profile(const char* request_json);
char* msync_unlock_profile_by_pin(const char* request_json);
char* msync_sign_s3_request(const char* request_json);
char* msync_encrypt_e2e_mse2_base64(const char* secret, const char* plaintext_base64);
char* msync_encrypt_e2e_payload_base64(const char* secret, const char* salt_hex, const char* plaintext_base64);
char* msync_decrypt_e2e_payload_base64(const char* secret, const char* salt_hex, const char* envelope_base64);
char* msync_parse_chapter_number(const char* name, int32_t has_explicit, double explicit_number);
char* msync_match_canonical_work(const char* request_json);
char* msync_enrich_works_from_catalog(const char* request_json);
char* msync_pair_downloads(const char* request_json);
void msync_free_string(char* ptr);
}

static std::string GetUtf8Arg(napi_env env, napi_value val) {
    size_t len = 0;
    napi_get_value_string_utf8(env, val, nullptr, 0, &len);
    std::string out(len, '\0');
    napi_get_value_string_utf8(env, val, out.data(), len + 1, &len);
    return out;
}

static napi_value WrapRustJson(napi_env env, char* rust_ptr) {
    napi_value result;
    if (rust_ptr == nullptr) {
        napi_create_string_utf8(env, "{\"ok\":false,\"error\":\"null pointer\"}", NAPI_AUTO_LENGTH, &result);
        return result;
    }
    napi_create_string_utf8(env, rust_ptr, NAPI_AUTO_LENGTH, &result);
    msync_free_string(rust_ptr);
    return result;
}

static napi_value CallSingleStringFn(napi_env env, napi_callback_info info, char* (*fn)(const char*)) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 1) {
        return WrapRustJson(env, nullptr);
    }
    std::string input = GetUtf8Arg(env, args[0]);
    return WrapRustJson(env, fn(input.c_str()));
}

static napi_value CallTwoStringFn(napi_env env, napi_callback_info info, char* (*fn)(const char*, const char*)) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) {
        return WrapRustJson(env, nullptr);
    }
    std::string a = GetUtf8Arg(env, args[0]);
    std::string b = GetUtf8Arg(env, args[1]);
    return WrapRustJson(env, fn(a.c_str(), b.c_str()));
}

static napi_value CallThreeStringFn(
    napi_env env,
    napi_callback_info info,
    char* (*fn)(const char*, const char*, const char*)
) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 3) {
        return WrapRustJson(env, nullptr);
    }
    std::string a = GetUtf8Arg(env, args[0]);
    std::string b = GetUtf8Arg(env, args[1]);
    std::string c = GetUtf8Arg(env, args[2]);
    return WrapRustJson(env, fn(a.c_str(), b.c_str(), c.c_str()));
}

static napi_value CanonicalizeTag(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_canonicalize_tag);
}
static napi_value RecommendTags(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_recommend_tags);
}
static napi_value MatchCanonicalWork(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_match_canonical_work);
}
static napi_value EnrichWorksFromCatalog(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_enrich_works_from_catalog);
}
static napi_value ApplySyncBatch(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_apply_sync_batch);
}
static napi_value EncodeSyncOpsGzipBase64(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_encode_sync_ops_gzip_base64);
}
static napi_value DecodeSyncOpsGzipBase64(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_decode_sync_ops_gzip_base64);
}
static napi_value ParseWebdavHrefs(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_parse_webdav_hrefs);
}
static napi_value ParseS3ListObjectsKeys(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_parse_s3_list_objects_keys);
}
static napi_value InspectCbzBase64(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_inspect_cbz_base64);
}
static napi_value ReadCbzEntryBase64(napi_env env, napi_callback_info info) {
    return CallTwoStringFn(env, info, msync_read_cbz_entry_base64);
}
static napi_value PairDownloads(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_pair_downloads);
}
static napi_value AddProfile(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_add_profile);
}
static napi_value UnlockProfileByPin(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_unlock_profile_by_pin);
}
static napi_value SignS3Request(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_sign_s3_request);
}
static napi_value EncryptE2eMse2Base64(napi_env env, napi_callback_info info) {
    return CallTwoStringFn(env, info, msync_encrypt_e2e_mse2_base64);
}
static napi_value EncryptE2ePayloadBase64(napi_env env, napi_callback_info info) {
    return CallThreeStringFn(env, info, msync_encrypt_e2e_payload_base64);
}
static napi_value DecryptE2ePayloadBase64(napi_env env, napi_callback_info info) {
    return CallThreeStringFn(env, info, msync_decrypt_e2e_payload_base64);
}

static napi_value ImportTachibkBase64(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 3) {
        return WrapRustJson(env, nullptr);
    }
    std::string b64 = GetUtf8Arg(env, args[0]);
    std::string dev = GetUtf8Arg(env, args[1]);
    int64_t now_ms = 0;
    napi_get_value_int64(env, args[2], &now_ms);
    return WrapRustJson(env, msync_import_tachibk_base64(b64.c_str(), dev.c_str(), now_ms));
}

static napi_value ExportTachibkBase64(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) {
        return WrapRustJson(env, nullptr);
    }
    std::string works_json = GetUtf8Arg(env, args[0]);
    int64_t now_ms = 0;
    napi_get_value_int64(env, args[1], &now_ms);
    return WrapRustJson(env, msync_export_tachibk_base64(works_json.c_str(), now_ms));
}

static napi_value ParseChapterNumber(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 1) {
        return WrapRustJson(env, nullptr);
    }
    std::string name = GetUtf8Arg(env, args[0]);
    int32_t has_explicit = 0;
    double explicit_num = 0.0;
    if (argc >= 2) {
        napi_valuetype val_type;
        napi_typeof(env, args[1], &val_type);
        if (val_type == napi_number) {
            has_explicit = 1;
            napi_get_value_double(env, args[1], &explicit_num);
        }
    }
    return WrapRustJson(env, msync_parse_chapter_number(name.c_str(), has_explicit, explicit_num));
}

EXTERN_C_START
static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"canonicalizeTag", nullptr, CanonicalizeTag, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"recommendTags", nullptr, RecommendTags, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"parseChapterNumber", nullptr, ParseChapterNumber, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"matchCanonicalWork", nullptr, MatchCanonicalWork, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"enrichWorksFromCatalog", nullptr, EnrichWorksFromCatalog, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"applySyncBatch", nullptr, ApplySyncBatch, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"encodeSyncOpsGzipBase64", nullptr, EncodeSyncOpsGzipBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"decodeSyncOpsGzipBase64", nullptr, DecodeSyncOpsGzipBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"parseWebdavHrefs", nullptr, ParseWebdavHrefs, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"parseS3ListObjectsKeys", nullptr, ParseS3ListObjectsKeys, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"importTachibkBase64", nullptr, ImportTachibkBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"exportTachibkBase64", nullptr, ExportTachibkBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"inspectCbzBase64", nullptr, InspectCbzBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"readCbzEntryBase64", nullptr, ReadCbzEntryBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"pairDownloads", nullptr, PairDownloads, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"addProfile", nullptr, AddProfile, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"unlockProfileByPin", nullptr, UnlockProfileByPin, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"signS3Request", nullptr, SignS3Request, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"encryptE2eMse2Base64", nullptr, EncryptE2eMse2Base64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"encryptE2ePayloadBase64", nullptr, EncryptE2ePayloadBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"decryptE2ePayloadBase64", nullptr, DecryptE2ePayloadBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}
EXTERN_C_END

static napi_module msyncModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "msync_napi",
    .nm_priv = ((void*)0),
    .reserved = {0},
};

extern "C" __attribute__((constructor)) void RegisterMsyncNapiModule(void) {
    napi_module_register(&msyncModule);
}
