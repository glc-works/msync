package id.glcode.msync.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * Bridge into the embedded Rust `msync-core` v0.3.0 native engine (`libmsync_uniffi.so`) via UniFFI.
 *
 * Powers Tier-3 `wasmi` sandboxed WASM plugins (zero JIT, zero host imports, fuel & memory capped)
 * on Android arm64-v8a & armeabi-v7a, as well as JVM unit tests when `libmsync_uniffi.so` is on
 * `jna.library.path`.
 */
object RustCoreBridge {

    const val CORE_VERSION = "0.3.0"

    val isAvailable: Boolean by lazy {
        runCatching {
            val res = uniffi.msync_uniffi.canonicalizeTag("Fantasy")
            res.contains("\"ok\":true")
        }.getOrDefault(false)
    }

    fun engineLabel(): String =
        if (isAvailable) "Rust msync-core v$CORE_VERSION (wasmi Tier-3 active)" else "Kotlin fallback (native lib unavailable)"

    @Serializable
    private data class RustVerifyBundleRequest(
        val bundleJson: String,
        val expectedSha256Hex: String? = null,
    )

    @Serializable
    private data class RustBuildRequestInput(
        val bundle: PluginBundle,
        val allowNsfw: Boolean = false,
        val action: JsonObject,
    )

    @Serializable
    private data class RustParseResponseInput(
        val bundle: PluginBundle,
        val action: JsonObject,
        val requestUrl: String,
        val status: Int,
        val body: String,
    )

    @Serializable
    private data class RustHttpSpecDto(
        val method: String = "GET",
        val url: String,
        val headers: Map<String, String> = emptyMap(),
        val body: String? = null,
    )

    private fun requireNative() {
        if (!isAvailable) {
            throw PluginException.InvalidManifest(
                "Tier-3 WASM sandbox plugin requires embedded Rust msync-core native library (libmsync_uniffi.so)",
            )
        }
    }

    private fun unwrapEnvelope(rawJson: String): JsonElement {
        val root = PluginEngine.json.parseToJsonElement(rawJson).jsonObject
        val ok = root["ok"]?.jsonPrimitive?.booleanOrNull == true
        if (!ok) {
            val err = root["error"]?.jsonPrimitive?.contentOrNull ?: "Rust msync-core operation failed"
            throw mapRustError(err)
        }
        return root["data"] ?: throw PluginException.InvalidManifest("Missing data field from Rust core")
    }

    private fun mapRustError(message: String): Exception {
        val lower = message.lowercase()
        return when {
            lower.contains("nsfw source") && lower.contains("blocked") -> PluginException.NsfwBlocked(message)
            lower.contains("webview verification required") -> PluginException.ChallengeRequired(message)
            lower.contains("private/loopback") -> PluginException.PrivateIpBlocked(message)
            lower.contains("not in plugin allowed_hosts") -> PluginException.HostNotAllowed(message)
            lower.contains("scheme must be https") -> PluginException.InsecureScheme(message)
            lower.contains("signature") || lower.contains("sha-256") -> PluginException.SignatureInvalid(message)
            else -> PluginException.InvalidManifest(message)
        }
    }

    fun validateWasmBundle(bundleJson: String, expectedSha256Hex: String? = null) {
        requireNative()
        val reqJson = PluginEngine.json.encodeToString(
            RustVerifyBundleRequest.serializer(),
            RustVerifyBundleRequest(bundleJson = bundleJson, expectedSha256Hex = expectedSha256Hex),
        )
        unwrapEnvelope(uniffi.msync_uniffi.verifySourcePluginBundle(reqJson))
    }

    fun buildRequest(bundle: PluginBundle, allowNsfw: Boolean, action: JsonObject): HttpSpec {
        requireNative()
        val reqJson = PluginEngine.json.encodeToString(
            RustBuildRequestInput.serializer(),
            RustBuildRequestInput(bundle = bundle, allowNsfw = allowNsfw, action = action),
        )
        val data = unwrapEnvelope(uniffi.msync_uniffi.buildSourcePluginRequest(reqJson))
        val dto = PluginEngine.json.decodeFromString(RustHttpSpecDto.serializer(), data.toString())
        return HttpSpec(
            url = dto.url,
            headers = dto.headers,
            method = dto.method,
            body = dto.body,
        )
    }

    fun parseSearchResponse(
        bundle: PluginBundle,
        action: JsonObject,
        requestUrl: String,
        status: Int,
        body: String,
    ): SearchPage {
        val data = invokeParse(bundle, action, requestUrl, status, body).jsonObject
        val pageElem = data["page"] ?: error("Rust core missing 'page' field")
        return PluginEngine.json.decodeFromString(SearchPage.serializer(), pageElem.toString())
    }

    fun parseChaptersResponse(
        bundle: PluginBundle,
        action: JsonObject,
        requestUrl: String,
        status: Int,
        body: String,
    ): List<ChapterItem> {
        val data = invokeParse(bundle, action, requestUrl, status, body).jsonObject
        val chElem = data["chapters"] ?: error("Rust core missing 'chapters' field")
        return PluginEngine.json.decodeFromString(
            kotlinx.serialization.builtins.ListSerializer(ChapterItem.serializer()),
            chElem.toString(),
        )
    }

    fun parsePagesResponse(
        bundle: PluginBundle,
        action: JsonObject,
        requestUrl: String,
        status: Int,
        body: String,
    ): PageList {
        val data = invokeParse(bundle, action, requestUrl, status, body).jsonObject
        val pagesElem = data["pages"] ?: error("Rust core missing 'pages' field")
        return PluginEngine.json.decodeFromString(PageList.serializer(), pagesElem.toString())
    }

    private fun invokeParse(
        bundle: PluginBundle,
        action: JsonObject,
        requestUrl: String,
        status: Int,
        body: String,
    ): JsonElement {
        requireNative()
        val reqJson = PluginEngine.json.encodeToString(
            RustParseResponseInput.serializer(),
            RustParseResponseInput(
                bundle = bundle,
                action = action,
                requestUrl = requestUrl,
                status = status,
                body = body,
            ),
        )
        return unwrapEnvelope(uniffi.msync_uniffi.parseSourcePluginResponse(reqJson))
    }
}
