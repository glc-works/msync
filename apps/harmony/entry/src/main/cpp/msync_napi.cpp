#include "napi/native_api.h"
#include <string>

// Symbols provided by `libmsync_ffi.so` compiled from `glc-works/msync-core` for `aarch64-unknown-linux-ohos`.
extern "C" {
char* msync_canonicalize_tag(const char* raw);
char* msync_recommend_tags(const char* request_json);
char* msync_apply_sync_batch(const char* request_json);
char* msync_import_tachibk_base64(const char* tachibk_base64, const char* device_id, int64_t now_ms);
char* msync_add_profile(const char* request_json);
char* msync_unlock_profile_by_pin(const char* request_json);
char* msync_sign_s3_request(const char* request_json);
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

static napi_value CanonicalizeTag(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_canonicalize_tag);
}
static napi_value RecommendTags(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_recommend_tags);
}
static napi_value ApplySyncBatch(napi_env env, napi_callback_info info) {
    return CallSingleStringFn(env, info, msync_apply_sync_batch);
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

EXTERN_C_START
static napi_value Init(napi_env env, napi_value exports) {
    napi_property_descriptor desc[] = {
        {"canonicalizeTag", nullptr, CanonicalizeTag, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"recommendTags", nullptr, RecommendTags, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"applySyncBatch", nullptr, ApplySyncBatch, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"importTachibkBase64", nullptr, ImportTachibkBase64, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"addProfile", nullptr, AddProfile, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"unlockProfileByPin", nullptr, UnlockProfileByPin, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"signS3Request", nullptr, SignS3Request, nullptr, nullptr, nullptr, napi_default, nullptr},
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
