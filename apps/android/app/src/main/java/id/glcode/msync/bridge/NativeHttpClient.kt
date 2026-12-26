package id.glcode.msync.bridge

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.util.Base64
import java.util.concurrent.TimeUnit

@Serializable
data class NativeFetchRequest(
    val url: String,
    val method: String = "GET",
    val headers: Map<String, String> = emptyMap(),
    val bodyBase64: String? = null,
)

@Serializable
data class NativeFetchResponse(
    val status: Int,
    val contentType: String,
    val bodyBase64: String,
    val headers: Map<String, String> = emptyMap(),
)

/**
 * CORS-free native OkHttp bridge matching MSync Desktop's `msync_native_fetch`
 * with explicit URL/header validation, redirect SSRF protection, and bounded payloads.
 */
class NativeHttpClient(
    private val dnsResolver: (String) -> List<InetAddress> = { host ->
        InetAddress.getAllByName(host).toList()
    },
    private val maxResponseBytes: Int = MAX_RESPONSE_BODY_BYTES,
    private val cookieProvider: ((String) -> String?)? = null,
    private val cookieSaver: ((String, List<String>) -> Unit)? = null,
) {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val baseClient: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(45, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .build()

    suspend fun executeJson(reqJson: String): String {
        val req = json.decodeFromString(NativeFetchRequest.serializer(), reqJson)
        val resp = execute(req)
        return json.encodeToString(NativeFetchResponse.serializer(), resp)
    }

    suspend fun execute(req: NativeFetchRequest): NativeFetchResponse = withContext(Dispatchers.IO) {
        try {
            val initialUrl = validateHttpUrl(req.url)
            val initialHost = normalizeHost(initialUrl.host)
            var currentMethod = req.method.trim().uppercase().ifEmpty { "GET" }
            if (currentMethod.any { it.isISOControl() || it.isWhitespace() }) {
                throw IllegalArgumentException("Invalid HTTP method: $currentMethod")
            }

            val sanitizedHeaders = LinkedHashMap<String, String>()
            for ((k, v) in req.headers) {
                validateHeader(k, v)
                sanitizedHeaders[k] = v
            }

            val rawBody = req.bodyBase64?.trim()?.takeIf { it.isNotEmpty() }?.let { b64 ->
                val decoded = Base64.getDecoder().decode(b64)
                if (decoded.size > MAX_REQUEST_BODY_BYTES) {
                    throw IllegalArgumentException(
                        "Request body exceeds limit (${decoded.size} bytes > $MAX_REQUEST_BODY_BYTES bytes)",
                    )
                }
                decoded
            }

            val pinnedPublicDns = if (isPrivateHost(initialHost)) {
                null
            } else {
                val addrs = dnsResolver(initialHost)
                if (addrs.isNotEmpty() && addrs.none { isPrivateAddress(it) }) {
                    PublicOnlyDns(
                        pinnedInitialHost = initialHost,
                        pinnedInitialAddrs = addrs,
                        delegate = dnsResolver,
                    )
                } else {
                    null
                }
            }
            val initialWasPublic = pinnedPublicDns != null

            val client = if (pinnedPublicDns != null) {
                baseClient.newBuilder().dns(pinnedPublicDns).build()
            } else {
                baseClient
            }

            var currentUrl = initialUrl
            var currentHeaders: Map<String, String> = sanitizedHeaders
            var currentBody: ByteArray? = rawBody

            for (hop in 0..MAX_REDIRECTS) {
                val contentTypeHeader = currentHeaders.entries
                    .firstOrNull { it.key.equals("Content-Type", ignoreCase = true) }
                    ?.value
                    ?.toMediaTypeOrNull()

                val requestBody = when {
                    currentBody != null -> currentBody.toRequestBody(contentTypeHeader)
                    requiresEmptyBody(currentMethod) -> ByteArray(0).toRequestBody(contentTypeHeader)
                    else -> null
                }

                val builder = Request.Builder()
                    .url(currentUrl)
                    .method(currentMethod, requestBody)
                var hasExplicitCookie = false
                for ((k, v) in currentHeaders) {
                    if (k.equals("Cookie", ignoreCase = true)) hasExplicitCookie = true
                    builder.header(k, v)
                }
                if (!hasExplicitCookie && cookieProvider != null) {
                    val sharedCookie = runCatching { cookieProvider.invoke(currentUrl.toString()) }.getOrNull()
                    if (!sharedCookie.isNullOrBlank()) {
                        builder.header("Cookie", sharedCookie)
                    }
                }

                client.newCall(builder.build()).execute().use { response ->
                    val setCookies = response.headers("Set-Cookie")
                    if (setCookies.isNotEmpty() && cookieSaver != null) {
                        runCatching { cookieSaver.invoke(currentUrl.toString(), setCookies) }
                    }
                    val status = response.code
                    val location = response.header("Location")
                    if (status in REDIRECT_STATUSES && !location.isNullOrBlank()) {
                        if (hop >= MAX_REDIRECTS) {
                            throw IOException("Too many redirects")
                        }
                        val nextUrl = currentUrl.resolve(location)
                            ?: throw IOException("Invalid redirect target: $location")
                        if (nextUrl.scheme != "http" && nextUrl.scheme != "https") {
                            throw IOException("Blocked redirect to non-HTTP(S) scheme")
                        }
                        if (currentUrl.scheme == "https" && nextUrl.scheme != "https") {
                            throw IOException("Blocked HTTPS-to-HTTP redirect downgrade")
                        }
                        val nextHost = normalizeHost(nextUrl.host)
                        if (initialWasPublic && isPrivateHost(nextHost)) {
                            throw IOException("Blocked redirect from public host to private/loopback address")
                        }
                        val sameOrigin = currentUrl.scheme == nextUrl.scheme &&
                            currentUrl.host.equals(nextUrl.host, ignoreCase = true) &&
                            currentUrl.port == nextUrl.port
                        if (!sameOrigin) {
                            currentHeaders = currentHeaders.filterKeys { key ->
                                !key.equals("Authorization", ignoreCase = true) &&
                                    !key.equals("Cookie", ignoreCase = true)
                            }
                        }
                        if (status == 303 || ((status == 301 || status == 302) && currentMethod == "POST")) {
                            currentMethod = "GET"
                            currentBody = null
                        }
                        currentUrl = nextUrl
                        return@use
                    }

                    val respContentType = response.header("Content-Type") ?: "application/octet-stream"
                    val body = response.body
                    val declaredLen = body.contentLength()
                    if (declaredLen > maxResponseBytes) {
                        throw IOException("Response exceeds limit ($declaredLen bytes > $maxResponseBytes bytes)")
                    }
                    val out = ByteArrayOutputStream()
                    body.byteStream().use { bodyStream ->
                        val buf = ByteArray(16 * 1024)
                        var total = 0
                        while (true) {
                            val read = bodyStream.read(buf)
                            if (read <= 0) break
                            total += read
                            if (total > maxResponseBytes) {
                                throw IOException("Response stream exceeded limit ($maxResponseBytes bytes)")
                            }
                            out.write(buf, 0, read)
                        }
                    }
                    val safeHeaders = linkedMapOf<String, String>()
                    for (name in listOf("content-type", "retry-after", "etag", "cache-control", "location", "content-length", "last-modified")) {
                        val value = response.header(name)
                        if (!value.isNullOrBlank()) {
                            safeHeaders[name] = value
                        }
                    }
                    safeHeaders.putIfAbsent("content-type", respContentType)
                    return@withContext NativeFetchResponse(
                        status = status,
                        contentType = respContentType,
                        bodyBase64 = Base64.getEncoder().encodeToString(out.toByteArray()),
                        headers = safeHeaders,
                    )
                }
            }
            throw IOException("Too many redirects")
        } catch (e: CancellationException) {
            throw e
        }
    }

    private class PublicOnlyDns(
        private val pinnedInitialHost: String,
        private val pinnedInitialAddrs: List<InetAddress>,
        private val delegate: (String) -> List<InetAddress>,
    ) : Dns {
        override fun lookup(hostname: String): List<InetAddress> {
            val normalized = normalizeHost(hostname)
            if (normalized == pinnedInitialHost) {
                return pinnedInitialAddrs
            }
            if (isPrivateHost(normalized)) {
                throw IOException("Blocked redirect to private host: $normalized")
            }
            val resolved = delegate(normalized)
            if (resolved.isEmpty()) {
                throw IOException("DNS resolution returned no addresses for $normalized")
            }
            if (resolved.any { isPrivateAddress(it) }) {
                throw IOException("Blocked redirect to DNS alias resolving to private/loopback address")
            }
            return resolved
        }
    }

    companion object {
        const val MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024
        const val MAX_RESPONSE_BODY_BYTES = 64 * 1024 * 1024
        const val MAX_REDIRECTS = 5
        private val REDIRECT_STATUSES = setOf(301, 302, 303, 307, 308)

        fun normalizeHost(host: String): String =
            host.trim()
                .trimStart('[')
                .trimEnd(']')
                .trimEnd('.')
                .lowercase()

        fun validateHttpUrl(rawUrl: String): HttpUrl {
            val trimmed = rawUrl.trim()
            if (trimmed.any { it.isISOControl() }) {
                throw IllegalArgumentException("URL must not contain control characters")
            }
            val parsed = trimmed.toHttpUrlOrNull()
                ?: throw IllegalArgumentException("Invalid URL: $rawUrl")
            if (parsed.scheme != "http" && parsed.scheme != "https") {
                throw IllegalArgumentException("Only http:// and https:// URLs are permitted")
            }
            return parsed
        }

        fun validateHeader(name: String, value: String) {
            if (name.trim().isEmpty() || name.any { it.isISOControl() || it == ':' || it.isWhitespace() }) {
                throw IllegalArgumentException("Invalid HTTP header name: $name")
            }
            if (value.any { it == '\r' || it == '\n' || it == '\u0000' }) {
                throw IllegalArgumentException("Invalid HTTP header value for $name")
            }
        }

        fun isPrivateHost(host: String): Boolean {
            val lower = normalizeHost(host)
            if (lower.isEmpty() ||
                lower == "localhost" ||
                lower.endsWith(".localhost") ||
                lower.endsWith(".local") ||
                lower.endsWith(".internal") ||
                lower.endsWith(".home.arpa")
            ) {
                return true
            }
            // Parse literal IPv4/IPv6 addresses without triggering DNS lookups
            if (looksLikeIpLiteral(lower)) {
                val parsed = runCatching { InetAddress.getByName(lower) }.getOrNull()
                if (parsed != null) return isPrivateAddress(parsed)
            }
            return false
        }

        private fun looksLikeIpLiteral(host: String): Boolean =
            host.contains(':') || host.all { it.isDigit() || it == '.' }

        fun isPrivateAddress(address: InetAddress): Boolean {
            return when (address) {
                is Inet4Address -> isPrivateIpv4Bytes(address.address)
                is Inet6Address -> {
                    val bytes = address.address
                    // IPv4-mapped IPv6 ::ffff:a.b.c.d
                    if (bytes.size == 16 &&
                        (0..9).all { bytes[it] == 0.toByte() } &&
                        bytes[10] == 0xff.toByte() &&
                        bytes[11] == 0xff.toByte()
                    ) {
                        return isPrivateIpv4Bytes(bytes.copyOfRange(12, 16))
                    }
                    val first = bytes[0].toInt() and 0xFF
                    val second = bytes[1].toInt() and 0xFF
                    address.isLoopbackAddress ||
                        address.isAnyLocalAddress ||
                        address.isMulticastAddress ||
                        address.isLinkLocalAddress ||
                        address.isSiteLocalAddress ||
                        (first and 0xFE) == 0xFC || // fc00::/7 ULA
                        (first == 0xFE && (second and 0xC0) == 0x80) // fe80::/10
                }
                else -> true
            }
        }

        private fun isPrivateIpv4Bytes(octets: ByteArray): Boolean {
            if (octets.size != 4) return true
            val a = octets[0].toInt() and 0xFF
            val b = octets[1].toInt() and 0xFF
            return a == 0 ||
                a == 10 ||
                a == 127 ||
                (a == 100 && b in 64..127) || // CGNAT 100.64.0.0/10
                (a == 169 && b == 254) || // Link-local
                (a == 172 && b in 16..31) || // RFC1918
                (a == 192 && b == 168) || // RFC1918
                (a == 198 && (b == 18 || b == 19)) || // Benchmarking
                a >= 224 // Multicast / reserved / broadcast
        }

        private fun requiresEmptyBody(method: String): Boolean =
            method == "POST" || method == "PUT" || method == "PATCH" || method == "PROPFIND"
    }
}
