package id.glcode.msync.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

sealed class PluginException(message: String) : Exception(message) {
    class UnsupportedAbi(version: Int) : PluginException("Unsupported plugin ABI/schema version $version")
    class InvalidManifest(reason: String) : PluginException("Invalid plugin manifest: $reason")
    class SignatureInvalid(reason: String) : PluginException("Signature or hash verification failed: $reason")
    class NsfwBlocked(pluginId: String) : PluginException("NSFW source '$pluginId' blocked by active profile")
    class InsecureScheme(url: String) : PluginException("URL must use https://: $url")
    class PrivateIpBlocked(host: String) : PluginException("Blocked private/loopback host: $host")
    class HostNotAllowed(host: String) : PluginException("Host '$host' is not in allowedHosts")
    class ChallengeRequired(val host: String) :
        PluginException("Interactive verification required for '$host' (no anti-bot bypass)")
}

data class VerifiedBundle(
    val manifest: SourcePluginManifest,
    val kind: SourcePluginKind,
    val sha256Hex: String,
    val bundle: PluginBundle,
)

data class HttpSpec(
    val url: String,
    val headers: Map<String, String> = emptyMap(),
    val method: String = "GET",
    val body: String? = null,
)

object PluginEngine {

    val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    val defaultHttpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .callTimeout(30, TimeUnit.SECONDS)
            .followRedirects(true)
            .build()
    }

    private val CHAPTER_NUM_RE = Regex("""(?i)(?:ch(?:apter|\.)?|bab|ep(?:isode|\.)?|#)\s*(\d+(?:\.\d+)?)""")
    private val FALLBACK_NUM_RE = Regex("""(\d+(?:\.\d+)?)""")

    fun sha256Hex(bytes: ByteArray): String = bytesToHex(MessageDigest.getInstance("SHA-256").digest(bytes))

    fun verifyBundleHash(bytes: ByteArray, expectedSha256Hex: String) {
        val actual = sha256Hex(bytes)
        val expected = expectedSha256Hex.trim().lowercase()
        if (!MessageDigest.isEqual(actual.toByteArray(), expected.toByteArray())) {
            throw PluginException.SignatureInvalid("SHA-256 mismatch (expected $expected, got $actual)")
        }
    }

    fun validateSandboxedUrl(url: String, allowedHosts: List<String>): String {
        val trimmed = url.trim()
        if (trimmed.any { it.isISOControl() } || trimmed.contains('\\')) {
            throw PluginException.HostNotAllowed(trimmed)
        }
        if (!trimmed.startsWith("https://")) {
            throw PluginException.InsecureScheme(trimmed)
        }
        val authority = trimmed.removePrefix("https://")
            .substringBefore('/')
            .substringBefore('?')
            .substringBefore('#')
        if (authority.isEmpty() || authority.contains('@')) {
            throw PluginException.HostNotAllowed(authority)
        }
        val hostRaw = if (authority.startsWith("[")) {
            val end = authority.indexOf(']')
            if (end <= 1) throw PluginException.HostNotAllowed(authority)
            authority.substring(1, end)
        } else {
            authority.substringBefore(':')
        }
        val host = hostRaw.trimEnd('.').lowercase()
        if (host.isEmpty()) throw PluginException.HostNotAllowed(host)

        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
            throw PluginException.PrivateIpBlocked(host)
        }
        if (host.contains(':') || host.all { it in '0'..'9' || it == '.' }) {
            val addr = runCatching { InetAddress.getByName(host) }.getOrNull()
                ?: throw PluginException.PrivateIpBlocked(host)
            if (isPrivateOrSpecial(addr)) {
                throw PluginException.PrivateIpBlocked(host)
            }
        }
        val allowed = allowedHosts.any { pattern ->
            val p = pattern.trim().trimEnd('.').lowercase()
            p.isNotEmpty() && (host == p || host.endsWith(".$p"))
        }
        if (!allowed) throw PluginException.HostNotAllowed(host)
        return host
    }

    fun extractHttpsHost(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("https://")) throw PluginException.InsecureScheme(trimmed)
        val host = runCatching { URI(trimmed).host }.getOrNull()?.trimEnd('.')?.lowercase().orEmpty()
        if (host.isEmpty()) throw PluginException.InvalidManifest("Missing host: $trimmed")
        validateSandboxedUrl(trimmed, listOf(host))
        return host
    }

    fun detectChallengeResponse(url: String, status: Int, body: String) {
        if (status == 403 || status == 503) {
            val lower = body.lowercase()
            if (lower.contains("cf-challenge") ||
                lower.contains("just a moment") ||
                lower.contains("turnstile") ||
                lower.contains("attention required")
            ) {
                val host = url.trim().removePrefix("https://").substringBefore('/').lowercase()
                throw PluginException.ChallengeRequired(host)
            }
        }
    }

    fun verifySignedRepoIndex(
        signed: SignedPluginRepoIndex,
        expectedSigningKeyHex: String?,
        repoAllowedHosts: List<String>,
        allowNsfw: Boolean,
    ): VerifiedPluginRepo {
        val index = try {
            json.decodeFromString<PluginRepoIndex>(signed.payloadJson)
        } catch (e: Exception) {
            throw PluginException.InvalidManifest("Invalid repo payload JSON: ${e.message}")
        }
        if (index.schemaVersion != REPO_SCHEMA_VERSION) {
            throw PluginException.UnsupportedAbi(index.schemaVersion)
        }
        if (index.repoId.isBlank() || index.name.isBlank()) {
            throw PluginException.InvalidManifest("repoId and name must be non-empty")
        }
        val pinned = expectedSigningKeyHex?.trim().orEmpty()
        if (pinned.isNotEmpty() && !index.signingKeyHex.trim().equals(pinned, ignoreCase = true)) {
            throw PluginException.SignatureInvalid("Repository signing key does not match pinned key")
        }
        val pubBytes = hexToBytes(index.signingKeyHex)
            ?: throw PluginException.SignatureInvalid("Invalid signingKeyHex")
        val sigBytes = hexToBytes(signed.signatureHex)
            ?: throw PluginException.SignatureInvalid("Invalid signatureHex")
        if (pubBytes.size != 32 || sigBytes.size != 64) {
            throw PluginException.SignatureInvalid("Invalid Ed25519 key or signature length")
        }
        if (!Ed25519Verifier.verify(pubBytes, signed.payloadJson.toByteArray(Charsets.UTF_8), sigBytes)) {
            throw PluginException.SignatureInvalid("Ed25519 signature verification failed")
        }

        val plugins = buildList {
            for (entry in index.plugins) {
                if (entry.manifest.abiVersion != PLUGIN_ABI_VERSION) continue
                if (entry.manifest.pluginId.isBlank() || entry.manifest.allowedHosts.isEmpty()) {
                    throw PluginException.InvalidManifest("Invalid plugin entry '${entry.manifest.pluginId}'")
                }
                if (entry.sha256Hex.length != 64 || hexToBytes(entry.sha256Hex) == null) {
                    throw PluginException.InvalidManifest("Invalid sha256Hex for '${entry.manifest.pluginId}'")
                }
                validateSandboxedUrl(entry.pluginUrl, repoAllowedHosts)
                if (entry.manifest.isNsfw && !allowNsfw) continue
                add(entry)
            }
        }
        return VerifiedPluginRepo(
            repoId = index.repoId,
            name = index.name,
            website = index.website,
            signingKeyHex = index.signingKeyHex.trim().lowercase(),
            updatedAtMs = index.updatedAtMs,
            plugins = plugins,
        )
    }

    fun verifyPluginBundleJson(bundleJson: String, expectedSha256Hex: String? = null): VerifiedBundle {
        val rawBytes = bundleJson.toByteArray(Charsets.UTF_8)
        if (!expectedSha256Hex.isNullOrBlank()) {
            verifyBundleHash(rawBytes, expectedSha256Hex)
        }
        val bundle = try {
            json.decodeFromString<PluginBundle>(bundleJson)
        } catch (e: Exception) {
            throw PluginException.InvalidManifest("Malformed plugin bundle JSON: ${e.message}")
        }
        if (bundle is PluginBundle.WasmSandbox) {
            RustCoreBridge.validateWasmBundle(bundleJson, expectedSha256Hex)
        } else {
            validateBundle(bundle)
        }
        val kind = when (bundle) {
            is PluginBundle.DeclarativeJson -> SourcePluginKind.DECLARATIVE_JSON
            is PluginBundle.DeclarativeHtml -> SourcePluginKind.DECLARATIVE_HTML
            is PluginBundle.WasmSandbox -> SourcePluginKind.WASM_SANDBOX
        }
        return VerifiedBundle(
            manifest = bundle.manifest,
            kind = kind,
            sha256Hex = sha256Hex(rawBytes),
            bundle = bundle,
        )
    }

    fun validateBundle(bundle: PluginBundle) {
        val m = bundle.manifest
        if (m.abiVersion != PLUGIN_ABI_VERSION) throw PluginException.UnsupportedAbi(m.abiVersion)
        if (m.pluginId.isBlank() || m.name.isBlank() || m.allowedHosts.isEmpty()) {
            throw PluginException.InvalidManifest("pluginId, name, and allowedHosts must be non-empty")
        }
        if (bundle is PluginBundle.WasmSandbox) {
            val encoded = json.encodeToString(PluginBundle.serializer(), bundle)
            RustCoreBridge.validateWasmBundle(encoded, null)
            return
        }
        if (bundle is PluginBundle.DeclarativeHtml) {
            validateSandboxedUrl(bundle.baseUrl, m.allowedHosts)
            if (bundle.search.item.isBlank() || bundle.search.title.isBlank() || bundle.search.url.isBlank()) {
                throw PluginException.InvalidManifest("Missing search CSS selectors")
            }
            if (bundle.chapters.item.isBlank() || bundle.chapters.name.isBlank() || bundle.chapters.url.isBlank()) {
                throw PluginException.InvalidManifest("Missing chapters CSS selectors")
            }
            if (bundle.pages.image.isBlank()) {
                throw PluginException.InvalidManifest("Missing pages.image CSS selector")
            }
        }
        buildSearchSpec(bundle, "test", 1)
        buildChaptersSpec(bundle, "test")
        buildPagesSpec(bundle, "test")
    }

    fun buildSearchSpec(bundle: PluginBundle, query: String, page: Int, allowNsfw: Boolean = true): HttpSpec {
        val p = page.coerceAtLeast(1)
        return when (bundle) {
            is PluginBundle.DeclarativeJson -> {
                val url = bundle.searchUrlTemplate
                    .replace("{query}", urlEncode(query))
                    .replace("{page}", p.toString())
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "application/json"))
            }
            is PluginBundle.DeclarativeHtml -> {
                val url = bundle.searchUrlTemplate
                    .replace("{query}", urlEncode(query))
                    .replace("{page}", p.toString())
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "text/html,application/xhtml+xml") + bundle.headers)
            }
            is PluginBundle.WasmSandbox -> {
                val action = buildJsonObject {
                    put("action", "search")
                    put("query", query)
                    put("page", p)
                }
                RustCoreBridge.buildRequest(bundle, allowNsfw, action)
            }
        }
    }

    fun buildChaptersSpec(bundle: PluginBundle, mangaIdOrUrl: String, allowNsfw: Boolean = true): HttpSpec {
        return when (bundle) {
            is PluginBundle.DeclarativeJson -> {
                val url = bundle.chaptersUrlTemplate.replace("{mangaId}", urlEncode(mangaIdOrUrl))
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "application/json"))
            }
            is PluginBundle.DeclarativeHtml -> {
                val url = when {
                    mangaIdOrUrl.startsWith("https://") -> mangaIdOrUrl
                    !bundle.chaptersUrlTemplate.isNullOrBlank() ->
                        bundle.chaptersUrlTemplate.replace("{mangaId}", urlEncode(mangaIdOrUrl))
                    else -> resolveRelativeUrl(bundle.baseUrl, mangaIdOrUrl)
                }
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "text/html,application/xhtml+xml") + bundle.headers)
            }
            is PluginBundle.WasmSandbox -> {
                val action = buildJsonObject {
                    put("action", "chapters")
                    put("mangaId", mangaIdOrUrl)
                }
                RustCoreBridge.buildRequest(bundle, allowNsfw, action)
            }
        }
    }

    fun buildPagesSpec(bundle: PluginBundle, chapterIdOrUrl: String, allowNsfw: Boolean = true): HttpSpec {
        return when (bundle) {
            is PluginBundle.DeclarativeJson -> {
                val url = bundle.pagesUrlTemplate.replace("{chapterId}", urlEncode(chapterIdOrUrl))
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "application/json"))
            }
            is PluginBundle.DeclarativeHtml -> {
                val url = when {
                    chapterIdOrUrl.startsWith("https://") -> chapterIdOrUrl
                    !bundle.pagesUrlTemplate.isNullOrBlank() ->
                        bundle.pagesUrlTemplate.replace("{chapterId}", urlEncode(chapterIdOrUrl))
                    else -> resolveRelativeUrl(bundle.baseUrl, chapterIdOrUrl)
                }
                validateSandboxedUrl(url, bundle.manifest.allowedHosts)
                HttpSpec(url, mapOf("Accept" to "text/html,application/xhtml+xml") + bundle.headers)
            }
            is PluginBundle.WasmSandbox -> {
                val action = buildJsonObject {
                    put("action", "pages")
                    put("chapterId", chapterIdOrUrl)
                }
                RustCoreBridge.buildRequest(bundle, allowNsfw, action)
            }
        }
    }

    fun fetchAndVerifyRepo(
        indexUrl: String,
        expectedSigningKeyHex: String?,
        allowNsfw: Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): SavedRepo {
        val cleanUrl = indexUrl.trim()
        val host = extractHttpsHost(cleanUrl)
        val body = executeHttp(client, HttpSpec(cleanUrl, mapOf("Accept" to "application/json")))
        val signed = json.decodeFromString<SignedPluginRepoIndex>(body)
        val verified = verifySignedRepoIndex(signed, expectedSigningKeyHex, listOf(host), allowNsfw)
        return SavedRepo(
            indexUrl = cleanUrl,
            repoId = verified.repoId,
            name = verified.name,
            website = verified.website,
            signingKeyHex = verified.signingKeyHex,
            updatedAtMs = verified.updatedAtMs,
            plugins = verified.plugins,
        )
    }

    fun fetchAndVerifyBundle(
        entry: PluginRepoEntry,
        allowNsfw: Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): InstalledPlugin {
        extractHttpsHost(entry.pluginUrl)
        val raw = executeHttp(client, HttpSpec(entry.pluginUrl, mapOf("Accept" to "application/json")))
        val verified = verifyPluginBundleJson(raw, entry.sha256Hex)
        if (verified.manifest.isNsfw && !allowNsfw) {
            throw PluginException.NsfwBlocked(verified.manifest.pluginId)
        }
        return InstalledPlugin(
            manifest = verified.manifest,
            kind = verified.kind,
            sha256Hex = verified.sha256Hex,
            bundle = verified.bundle,
            installedAtMs = System.currentTimeMillis(),
        )
    }

    fun search(
        bundle: PluginBundle,
        query: String,
        page: Int,
        allowNsfw: Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): SearchPage {
        if (bundle.manifest.isNsfw && !allowNsfw) throw PluginException.NsfwBlocked(bundle.manifest.pluginId)
        val spec = buildSearchSpec(bundle, query, page, allowNsfw)
        val body = executeHttp(client, spec)
        if (bundle is PluginBundle.WasmSandbox) {
            val action = buildJsonObject {
                put("action", "search")
                put("query", query)
                put("page", page.coerceAtLeast(1))
            }
            return RustCoreBridge.parseSearchResponse(bundle, action, spec.url, 200, body)
        }
        return parseSearch(bundle, body)
    }

    fun chapters(
        bundle: PluginBundle,
        mangaIdOrUrl: String,
        allowNsfw: Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): List<ChapterItem> {
        if (bundle.manifest.isNsfw && !allowNsfw) throw PluginException.NsfwBlocked(bundle.manifest.pluginId)
        val spec = buildChaptersSpec(bundle, mangaIdOrUrl, allowNsfw)
        val body = executeHttp(client, spec)
        if (bundle is PluginBundle.WasmSandbox) {
            val action = buildJsonObject {
                put("action", "chapters")
                put("mangaId", mangaIdOrUrl)
            }
            return RustCoreBridge.parseChaptersResponse(bundle, action, spec.url, 200, body)
        }
        return parseChapters(bundle, body)
    }

    fun pages(
        bundle: PluginBundle,
        chapterIdOrUrl: String,
        allowNsfw: Boolean,
        client: OkHttpClient = defaultHttpClient,
    ): PageList {
        if (bundle.manifest.isNsfw && !allowNsfw) throw PluginException.NsfwBlocked(bundle.manifest.pluginId)
        val spec = buildPagesSpec(bundle, chapterIdOrUrl, allowNsfw)
        val body = executeHttp(client, spec)
        if (bundle is PluginBundle.WasmSandbox) {
            val action = buildJsonObject {
                put("action", "pages")
                put("chapterId", chapterIdOrUrl)
            }
            return RustCoreBridge.parsePagesResponse(bundle, action, spec.url, 200, body)
        }
        return parsePages(bundle, chapterIdOrUrl, body)
    }

    fun parseSearch(bundle: PluginBundle, body: String): SearchPage = when (bundle) {
        is PluginBundle.DeclarativeJson -> json.decodeFromString<SearchPage>(body)
        is PluginBundle.DeclarativeHtml -> {
            val doc = Jsoup.parse(body, bundle.baseUrl)
            val hasNext = !bundle.search.nextPage.isNullOrBlank() && doc.selectFirst(bundle.search.nextPage) != null
            val items = buildList {
                for (card in doc.select(bundle.search.item)) {
                    val title = card.selectFirst(bundle.search.title)?.text()?.trim().orEmpty()
                    val href = card.selectFirst(bundle.search.url)?.attr("href")?.trim().orEmpty()
                    if (title.isEmpty() || href.isEmpty()) continue
                    val resolved = resolveRelativeUrl(bundle.baseUrl, href)
                    if (runCatching { validateSandboxedUrl(resolved, bundle.manifest.allowedHosts) }.isFailure) continue
                    val author = bundle.search.author?.takeIf { it.isNotBlank() }
                        ?.let { card.selectFirst(it)?.text()?.trim()?.takeIf(String::isNotEmpty) }
                    val cover = bundle.search.cover?.takeIf { it.isNotBlank() }
                        ?.let { card.selectFirst(it) }
                        ?.let { extractImgAttr(it, bundle.search.coverAttr) }
                        ?.let { resolveRelativeUrl(bundle.baseUrl, it) }
                        ?.takeIf { u -> runCatching { validateSandboxedUrl(u, bundle.manifest.allowedHosts) }.isSuccess }
                    val tags = bundle.search.tags?.takeIf { it.isNotBlank() }
                        ?.let { sel -> card.select(sel).mapNotNull { it.text().trim().takeIf(String::isNotEmpty) } }
                        .orEmpty()
                    add(SearchItem(resolved, resolved, title, author, cover, tags))
                }
            }
            SearchPage(hasNextPage = hasNext, items = items)
        }
        is PluginBundle.WasmSandbox -> error("Use RustCoreBridge.parseSearchResponse for WasmSandbox bundles")
    }

    fun parseChapters(bundle: PluginBundle, body: String): List<ChapterItem> = when (bundle) {
        is PluginBundle.DeclarativeJson -> json.decodeFromString<List<ChapterItem>>(body)
        is PluginBundle.DeclarativeHtml -> {
            val doc = Jsoup.parse(body, bundle.baseUrl)
            buildList {
                for (row in doc.select(bundle.chapters.item)) {
                    val name = row.selectFirst(bundle.chapters.name)?.text()?.trim().orEmpty()
                    val href = row.selectFirst(bundle.chapters.url)?.attr("href")?.trim().orEmpty()
                    if (name.isEmpty() || href.isEmpty()) continue
                    val resolved = resolveRelativeUrl(bundle.baseUrl, href)
                    if (runCatching { validateSandboxedUrl(resolved, bundle.manifest.allowedHosts) }.isFailure) continue
                    val scanlator = bundle.chapters.scanlator?.takeIf { it.isNotBlank() }
                        ?.let { row.selectFirst(it)?.text()?.trim()?.takeIf(String::isNotEmpty) }
                    add(ChapterItem(resolved, resolved, name, extractChapterNumber(name), scanlator))
                }
            }
        }
        is PluginBundle.WasmSandbox -> error("Use RustCoreBridge.parseChaptersResponse for WasmSandbox bundles")
    }

    fun parsePages(bundle: PluginBundle, chapterId: String, body: String): PageList = when (bundle) {
        is PluginBundle.DeclarativeJson -> {
            val parsed = json.decodeFromString<PageList>(body)
            parsed.pageUrls.forEach { validateSandboxedUrl(it, bundle.manifest.allowedHosts) }
            parsed
        }
        is PluginBundle.DeclarativeHtml -> {
            val doc = Jsoup.parse(body, bundle.baseUrl)
            val urls = buildList {
                for (img in doc.select(bundle.pages.image)) {
                    val raw = extractImgAttr(img, bundle.pages.imageAttr) ?: continue
                    val resolved = resolveRelativeUrl(bundle.baseUrl, raw)
                    validateSandboxedUrl(resolved, bundle.manifest.allowedHosts)
                    add(resolved)
                }
            }
            PageList(chapterId = chapterId, pageUrls = urls)
        }
        is PluginBundle.WasmSandbox -> error("Use RustCoreBridge.parsePagesResponse for WasmSandbox bundles")
    }

    private fun executeHttp(client: OkHttpClient, spec: HttpSpec): String {
        val builder = Request.Builder().url(spec.url).apply {
            spec.headers.forEach { (k, v) -> header(k, v) }
        }
        val req = if (spec.method.equals("POST", ignoreCase = true)) {
            val ct = spec.headers.entries
                .firstOrNull { it.key.equals("Content-Type", ignoreCase = true) }
                ?.value ?: "application/json; charset=utf-8"
            builder.post((spec.body ?: "").toRequestBody(ct.toMediaType())).build()
        } else {
            builder.get().build()
        }
        client.newCall(req).execute().use { resp ->
            val body = resp.body.string()
            detectChallengeResponse(spec.url, resp.code, body)
            if (!resp.isSuccessful) {
                throw IllegalStateException("Upstream returned HTTP ${resp.code}")
            }
            return body
        }
    }

    private fun extractImgAttr(el: Element, preferred: String?): String? {
        val attrs = listOfNotNull(preferred?.takeIf { it.isNotBlank() }, "data-src", "data-lazy-src", "data-original", "src")
        for (a in attrs) {
            val v = el.attr(a).trim()
            if (v.isNotEmpty() && !v.startsWith("data:")) return v
        }
        return null
    }

    fun resolveRelativeUrl(baseUrl: String, candidate: String): String {
        val t = candidate.trim()
        if (t.isEmpty()) return ""
        if (t.startsWith("https://") || t.startsWith("http://")) return t
        if (t.startsWith("//")) return "https:$t"
        return runCatching { URI(baseUrl).resolve(t).toString() }.getOrDefault(t)
    }

    private fun extractChapterNumber(name: String): Double? {
        val m = CHAPTER_NUM_RE.find(name) ?: FALLBACK_NUM_RE.find(name) ?: return null
        return m.groupValues.getOrNull(1)?.toDoubleOrNull()
    }

    private fun urlEncode(v: String): String = URLEncoder.encode(v, Charsets.UTF_8.name()).replace("+", "%20")

    private fun isPrivateOrSpecial(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress || addr.isSiteLocalAddress || addr.isLinkLocalAddress ||
            addr.isAnyLocalAddress || addr.isMulticastAddress
        ) {
            return true
        }
        val b = addr.address
        if (addr is Inet4Address && b.size == 4) return isPrivateIpv4(b, 0)
        if (addr is Inet6Address && b.size == 16) {
            if (((b[0].toInt() and 0xFF) and 0xFE) == 0xFC) return true
            val prefixZero = (0..9).all { b[it].toInt() == 0 }
            val mapped = prefixZero && b[10] == 0xFF.toByte() && b[11] == 0xFF.toByte()
            val compat = prefixZero && b[10].toInt() == 0 && b[11].toInt() == 0
            if (mapped || compat) return isPrivateIpv4(b, 12)
        }
        return false
    }

    private fun isPrivateIpv4(b: ByteArray, o: Int): Boolean {
        val b0 = b[o].toInt() and 0xFF
        val b1 = b[o + 1].toInt() and 0xFF
        return b0 == 127 || b0 == 10 || b0 == 0 ||
            (b0 == 172 && b1 in 16..31) ||
            (b0 == 192 && b1 == 168) ||
            (b0 == 169 && b1 == 254) ||
            (b0 == 100 && (b1 and 0xC0) == 64)
    }

    fun hexToBytes(hex: String): ByteArray? {
        val c = hex.trim()
        if (c.length % 2 != 0) return null
        val out = ByteArray(c.length / 2)
        for (i in out.indices) {
            val hi = Character.digit(c[i * 2], 16)
            val lo = Character.digit(c[i * 2 + 1], 16)
            if (hi == -1 || lo == -1) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    private fun bytesToHex(bytes: ByteArray): String {
        val digits = "0123456789abcdef"
        val out = CharArray(bytes.size * 2)
        for (i in bytes.indices) {
            val v = bytes[i].toInt() and 0xFF
            out[i * 2] = digits[v ushr 4]
            out[i * 2 + 1] = digits[v and 0x0F]
        }
        return String(out)
    }
}
