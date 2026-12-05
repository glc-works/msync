package id.glcode.msync.core

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Credentials
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Arrays
import java.util.Base64
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Multi-Profile PIN hashing (PBKDF2-HMAC-SHA256) and cross-platform MSE2 (AES-256-GCM, 120k PBKDF2)
 * wire-compatible with `msync-core`, `mihon-sync`, and `MSync Web`.
 */
object VaultCrypto {
    private val secureRandom = SecureRandom()
    private val MSE2_MAGIC = byteArrayOf('M'.code.toByte(), 'S'.code.toByte(), 'E'.code.toByte(), '2'.code.toByte())
    private const val PIN_ITERATIONS = 120_000
    private const val MSE2_ITERATIONS = 120_000
    private const val LEGACY_MSE2_ITERATIONS = 100_000
    private const val MAX_GUNZIP_BYTES = 64 * 1024 * 1024

    fun hashPin(pin: String): String {
        val clean = pin.trim()
        require(clean.length in 4..12 && clean.all { it.isDigit() }) { "PIN must be 4–12 digits" }
        val salt = ByteArray(16).also { secureRandom.nextBytes(it) }
        val key = pbkdf2(clean, salt, PIN_ITERATIONS, 32)
        return try {
            val b64 = Base64.getEncoder()
            "pbkdf2_v1\$${PIN_ITERATIONS}\$${b64.encodeToString(salt)}\$${b64.encodeToString(key)}"
        } finally {
            Arrays.fill(key, 0.toByte())
        }
    }

    fun verifyPin(pin: String, storedHash: String): Boolean {
        val parts = storedHash.split('$')
        if (parts.size != 4 || parts[0] != "pbkdf2_v1") return false
        val iterations = parts[1].toIntOrNull() ?: return false
        val b64 = Base64.getDecoder()
        val salt = runCatching { b64.decode(parts[2]) }.getOrNull() ?: return false
        val expected = runCatching { b64.decode(parts[3]) }.getOrNull() ?: return false
        val actual = pbkdf2(pin.trim(), salt, iterations, expected.size)
        return try {
            MessageDigest.isEqual(actual, expected)
        } finally {
            Arrays.fill(actual, 0.toByte())
        }
    }

    /**
     * Encrypts plaintext into the cross-platform `MSE2` envelope (`"MSE2" || salt[16] || nonce[12] || ct+tag`)
     * using PBKDF2-HMAC-SHA256 (120,000 iterations) + AES-256-GCM.
     */
    fun encryptMse2(passphrase: String, plaintext: ByteArray, iterations: Int = MSE2_ITERATIONS): ByteArray {
        require(passphrase.isNotEmpty()) { "E2E passphrase cannot be empty" }
        val salt = ByteArray(16).also { secureRandom.nextBytes(it) }
        val nonce = ByteArray(12).also { secureRandom.nextBytes(it) }
        val rawKey = pbkdf2(passphrase, salt, iterations, 32)
        return try {
            val key = SecretKeySpec(rawKey, "AES")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
            val ciphertext = cipher.doFinal(plaintext)
            MSE2_MAGIC + salt + nonce + ciphertext
        } finally {
            Arrays.fill(rawKey, 0.toByte())
        }
    }

    /**
     * Decrypts a cross-platform `MSE2` envelope (120k PBKDF2 iterations, with automatic fallback to
     * 100k iterations for legacy v0.1.x Android snapshots).
     */
    fun decryptMse2(passphrase: String, envelope: ByteArray): ByteArray {
        require(envelope.size > 4 + 16 + 12 + 16) { "Truncated MSE2 envelope" }
        require(envelope.copyOfRange(0, 4).contentEquals(MSE2_MAGIC)) { "Invalid MSE2 magic header" }
        val salt = envelope.copyOfRange(4, 20)
        val nonce = envelope.copyOfRange(20, 32)
        val ciphertext = envelope.copyOfRange(32, envelope.size)

        return try {
            decryptWithIterations(passphrase, salt, nonce, ciphertext, MSE2_ITERATIONS)
        } catch (primaryError: Exception) {
            runCatching {
                decryptWithIterations(passphrase, salt, nonce, ciphertext, LEGACY_MSE2_ITERATIONS)
            }.getOrElse { throw primaryError }
        }
    }

    private fun decryptWithIterations(
        passphrase: String,
        salt: ByteArray,
        nonce: ByteArray,
        ciphertext: ByteArray,
        iterations: Int,
    ): ByteArray {
        val rawKey = pbkdf2(passphrase, salt, iterations, 32)
        return try {
            val key = SecretKeySpec(rawKey, "AES")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, nonce))
            cipher.doFinal(ciphertext)
        } finally {
            Arrays.fill(rawKey, 0.toByte())
        }
    }

    fun isMse2(bytes: ByteArray): Boolean =
        bytes.size >= 4 && bytes.copyOfRange(0, 4).contentEquals(MSE2_MAGIC)

    fun gzip(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(bytes) }
        return out.toByteArray()
    }

    fun gunzip(bytes: ByteArray, maxBytes: Int = MAX_GUNZIP_BYTES): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(8192)
        var total = 0
        GZIPInputStream(ByteArrayInputStream(bytes)).use { gis ->
            while (true) {
                val n = gis.read(buf)
                if (n < 0) break
                total += n
                if (total > maxBytes) {
                    throw IllegalStateException("Decompressed payload exceeds safe limit ($maxBytes bytes)")
                }
                out.write(buf, 0, n)
            }
        }
        return out.toByteArray()
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun pbkdf2(secret: String, salt: ByteArray, iterations: Int, keyBytes: Int): ByteArray {
        val chars = secret.toCharArray()
        val spec = PBEKeySpec(chars, salt, iterations, keyBytes * 8)
        return try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally {
            Arrays.fill(chars, '\u0000')
            spec.clearPassword()
        }
    }
}

/**
 * Pure-Kotlin AWS Signature Version 4 signer for S3-compatible object storage
 * (Cloudflare R2, Backblaze B2, MinIO, AWS S3).
 */
object S3SigV4Signer {
    private val AMZ_DATE_FMT = DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'").withZone(ZoneOffset.UTC)

    fun formatAmzDate(instant: Instant = Instant.now()): String = AMZ_DATE_FMT.format(instant)

    fun encodeRfc3986(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())
            .replace("+", "%20")
            .replace("*", "%2A")
            .replace("%7E", "~")

    fun encodeCanonicalPath(rawPath: String): String {
        val clean = if (rawPath.isEmpty()) "/" else rawPath
        return clean.split('/').joinToString("/") { segment ->
            if (segment.isEmpty()) "" else encodeRfc3986(segment)
        }.ifEmpty { "/" }
    }

    fun signHeaders(
        method: String,
        host: String,
        canonicalUri: String,
        canonicalQuery: String = "",
        region: String = "auto",
        accessKey: String,
        secretKey: String,
        payloadBytes: ByteArray = ByteArray(0),
        amzDate: String = formatAmzDate(),
    ): Map<String, String> {
        require(accessKey.isNotBlank() && secretKey.isNotBlank()) {
            "S3 Access Key ID and Secret Access Key are required"
        }
        val cleanRegion = region.trim().ifEmpty { "auto" }
        val dateStamp = amzDate.substring(0, 8)
        val payloadHash = VaultCrypto.sha256Hex(payloadBytes)
        val encodedUri = encodeCanonicalPath(canonicalUri)

        val canonicalHeaders =
            "host:${host.lowercase()}\n" +
                "x-amz-content-sha256:$payloadHash\n" +
                "x-amz-date:$amzDate\n"
        val signedHeaders = "host;x-amz-content-sha256;x-amz-date"

        val canonicalRequest = listOf(
            method.uppercase(),
            encodedUri,
            canonicalQuery,
            canonicalHeaders,
            signedHeaders,
            payloadHash,
        ).joinToString("\n")

        val credentialScope = "$dateStamp/$cleanRegion/s3/aws4_request"
        val stringToSign = listOf(
            "AWS4-HMAC-SHA256",
            amzDate,
            credentialScope,
            VaultCrypto.sha256Hex(canonicalRequest.toByteArray(Charsets.UTF_8)),
        ).joinToString("\n")

        val kDate = VaultCrypto.hmacSha256("AWS4$secretKey".toByteArray(Charsets.UTF_8), dateStamp.toByteArray(Charsets.UTF_8))
        val kRegion = VaultCrypto.hmacSha256(kDate, cleanRegion.toByteArray(Charsets.UTF_8))
        val kService = VaultCrypto.hmacSha256(kRegion, "s3".toByteArray(Charsets.UTF_8))
        val kSigning = VaultCrypto.hmacSha256(kService, "aws4_request".toByteArray(Charsets.UTF_8))
        val signature = VaultCrypto.hmacSha256(kSigning, stringToSign.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

        val authorization =
            "AWS4-HMAC-SHA256 Credential=$accessKey/$credentialScope, SignedHeaders=$signedHeaders, Signature=$signature"

        return linkedMapOf(
            "Host" to host,
            "x-amz-date" to amzDate,
            "x-amz-content-sha256" to payloadHash,
            "Authorization" to authorization,
        )
    }
}

@Serializable
data class SyncV1Head(
    val schemaVersion: Int = 1,
    val deviceId: String,
    val deviceName: String = "MSync Android",
    val headSeq: Long = 0L,
    val snapshotSeq: Long = 0L,
    val snapshotFile: String? = null,
    val opFiles: List<String> = emptyList(),
    val updatedAt: Long = 0L,
    // Legacy v0.1.x compat fields (read-only fallback)
    val seq: Long = 0L,
    val updatedAtMs: Long = 0L,
    val encrypted: Boolean = false,
    val opsFile: String? = null,
) {
    val effectiveSeq: Long
        get() = if (headSeq > 0L) headSeq else seq
}

@Serializable
data class SyncV1MangaRef(
    val source: Long = 0L,
    val url: String = "",
)

@Serializable
data class SyncV1MangaMeta(
    val title: String = "",
    val author: String? = null,
    val thumbnailUrl: String? = null,
    val workId: String? = null,
    val canonicalTags: List<String> = emptyList(),
)

@Serializable
data class SyncV1ChapterMeta(
    val url: String = "",
    val name: String = "",
    val chapterNumber: Double? = null,
    val scanlator: String? = null,
    val sourceOrder: Long? = null,
)

@Serializable
data class SyncV1Operation(
    val opId: String = "",
    val deviceId: String = "",
    val seq: Long = 0L,
    val timestamp: Long = 0L,
    val type: String = "MANGA_FAVORITE",
    val manga: SyncV1MangaRef? = null,
    val mangaMeta: SyncV1MangaMeta? = null,
    val chapter: SyncV1ChapterMeta? = null,
    val read: Boolean? = null,
    val bookmark: Boolean? = null,
    val lastPageRead: Int? = null,
    val readAtMs: Long? = null,
    val favorite: Boolean? = null,
    val favoriteAtMs: Long? = null,
)

data class SyncPullMergeResult(
    val mergedSnapshot: ProfileDataSnapshot,
    val peersSynced: Int,
    val operationsApplied: Int,
    val skippedStale: Int,
)

/**
 * Pure protocol helpers for Sync v1 JSONL serialization, XML discovery parsing, and LWW merging.
 */
object SyncV1Protocol {
    private val HREF_REGEX = Regex("""<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([^<]+)</(?:[a-zA-Z0-9_-]+:)?href>""", RegexOption.IGNORE_CASE)
    private val S3_KEY_REGEX = Regex("""<Key>([^<]+)</Key>""")

    fun encodeOpsJsonlGzip(ops: List<SyncV1Operation>): ByteArray {
        val jsonl = ops.joinToString("\n") { PluginEngine.json.encodeToString(SyncV1Operation.serializer(), it) }
        return VaultCrypto.gzip(jsonl.toByteArray(Charsets.UTF_8))
    }

    fun decodeOpsGzip(rawBytes: ByteArray): List<SyncV1Operation> {
        val plain = if (rawBytes.size >= 2 && rawBytes[0] == 0x1f.toByte() && rawBytes[1] == 0x8b.toByte()) {
            VaultCrypto.gunzip(rawBytes)
        } else {
            rawBytes
        }
        val text = plain.toString(Charsets.UTF_8).trim()
        if (text.isEmpty()) return emptyList()
        if (text.startsWith("[")) {
            return PluginEngine.json.decodeFromString<List<SyncV1Operation>>(text)
        }
        return text.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .mapNotNull { line ->
                runCatching { PluginEngine.json.decodeFromString(SyncV1Operation.serializer(), line) }.getOrNull()
            }
            .toList()
    }

    /**
     * Extracts snapshot + incremental op filenames from any Sync v1 `head.json`, supporting
     * `snapshotFile`, `opFiles` (both plain strings and Android `OpFileEntry` objects), and v0.1.x `opsFile`.
     */
    fun extractHeadFiles(headJson: String): Pair<SyncV1Head, List<String>> {
        val obj = PluginEngine.json.parseToJsonElement(headJson).jsonObject
        val files = linkedSetOf<String>()
        obj["snapshotFile"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let { files.add(it) }
        obj["opsFile"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let { files.add(it) }
        val opFilesArr = obj["opFiles"] as? JsonArray
        opFilesArr?.forEach { elem ->
            when (elem) {
                is JsonPrimitive -> elem.contentOrNull?.takeIf { it.isNotBlank() }?.let { files.add(it) }
                is JsonObject -> elem["file"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let { files.add(it) }
                else -> Unit
            }
        }
        val head = SyncV1Head(
            schemaVersion = obj["schemaVersion"]?.jsonPrimitive?.contentOrNull?.toIntOrNull() ?: 1,
            deviceId = obj["deviceId"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            deviceName = obj["deviceName"]?.jsonPrimitive?.contentOrNull ?: "Peer",
            headSeq = obj["headSeq"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                ?: obj["seq"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                ?: 0L,
            snapshotSeq = obj["snapshotSeq"]?.jsonPrimitive?.contentOrNull?.toLongOrNull() ?: 0L,
            snapshotFile = obj["snapshotFile"]?.jsonPrimitive?.contentOrNull,
            updatedAt = obj["updatedAt"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                ?: obj["updatedAtMs"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                ?: 0L,
        )
        return head to files.toList()
    }

    fun parseWebdavPeerIds(xml: String, devicesPrefix: String, localDeviceId: String): List<String> {
        val cleanPrefix = "/${devicesPrefix.trim('/')}/"
        val peers = linkedSetOf<String>()
        for (match in HREF_REGEX.findAll(xml)) {
            val rawHref = match.groupValues[1].trim()
            val idx = rawHref.indexOf(cleanPrefix)
            if (idx < 0) continue
            val remainder = rawHref.substring(idx + cleanPrefix.length).trim('/')
            if (remainder.isEmpty() || remainder.contains('/')) continue
            val decoded = runCatching { URLDecoder.decode(remainder, Charsets.UTF_8.name()) }.getOrDefault(remainder)
            if (decoded != localDeviceId) peers.add(decoded)
        }
        return peers.toList()
    }

    fun parseS3PeerIds(xml: String, objectPrefix: String, localDeviceId: String): List<String> {
        val peers = linkedSetOf<String>()
        for (match in S3_KEY_REGEX.findAll(xml)) {
            val key = match.groupValues[1].trim()
            val idx = key.indexOf(objectPrefix)
            if (idx < 0) continue
            val rest = key.substring(idx + objectPrefix.length)
            val slash = rest.indexOf('/')
            if (slash <= 0) continue
            val peerId = rest.substring(0, slash)
            if (peerId.isNotEmpty() && peerId != localDeviceId) {
                peers.add(peerId)
            }
        }
        return peers.toList()
    }

    fun buildOperationsFromProfile(
        deviceId: String,
        seq: Long,
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState>,
        nowMs: Long = System.currentTimeMillis(),
    ): List<SyncV1Operation> {
        val ops = mutableListOf<SyncV1Operation>()
        val worksById = works.associateBy { it.workId }
        works.forEachIndexed { idx, w ->
            val ts = w.updatedAtMs.takeIf { it > 0L } ?: nowMs
            ops.add(
                SyncV1Operation(
                    opId = "${deviceId}_${seq}_m$idx",
                    deviceId = deviceId,
                    seq = seq,
                    timestamp = ts,
                    type = "MANGA_FAVORITE",
                    manga = SyncV1MangaRef(source = 0L, url = w.mangaId ?: w.workId),
                    mangaMeta = SyncV1MangaMeta(
                        title = w.title,
                        author = w.author,
                        thumbnailUrl = w.coverUrl,
                        workId = w.workId,
                        canonicalTags = w.tags,
                    ),
                    favorite = true,
                    favoriteAtMs = ts,
                ),
            )
        }
        chapterProgress.values.forEachIndexed { idx, progress ->
            val work = worksById[progress.workId]
            val ts = progress.updatedAtMs.takeIf { it > 0L } ?: nowMs
            ops.add(
                SyncV1Operation(
                    opId = "${deviceId}_${seq}_c$idx",
                    deviceId = deviceId,
                    seq = seq,
                    timestamp = ts,
                    type = "CHAPTER_PROGRESS",
                    manga = SyncV1MangaRef(
                        source = 0L,
                        url = work?.mangaId ?: progress.workId,
                    ),
                    mangaMeta = work?.let {
                        SyncV1MangaMeta(
                            title = it.title,
                            author = it.author,
                            thumbnailUrl = it.coverUrl,
                            workId = it.workId,
                            canonicalTags = it.tags,
                        )
                    },
                    chapter = SyncV1ChapterMeta(
                        url = progress.chapterUrl.ifBlank { progress.chapterKey },
                        name = progress.chapterName.ifBlank { progress.chapterKey },
                        chapterNumber = progress.chapterNumber,
                    ),
                    read = progress.read,
                    lastPageRead = progress.lastPageRead,
                    readAtMs = ts,
                ),
            )
        }
        return ops
    }

    /**
     * Deterministic Last-Write-Wins (LWW) merge of peer Sync v1 operations into local [ProfileDataSnapshot].
     */
    fun mergeOperations(
        local: ProfileDataSnapshot,
        ops: List<SyncV1Operation>,
    ): Triple<ProfileDataSnapshot, Int, Int> {
        val workMap = local.library.associateBy { it.workId }.toMutableMap()
        val progressMap = local.chapterProgress.toMutableMap()
        var applied = 0
        var skippedStale = 0

        for (op in ops.sortedBy { it.timestamp }) {
            val resolvedWorkId = resolveWorkId(op, workMap)
            when (op.type) {
                "MANGA_FAVORITE" -> {
                    val ts = op.favoriteAtMs ?: op.timestamp
                    val existing = workMap[resolvedWorkId]
                    if (existing != null && existing.updatedAtMs > ts) {
                        skippedStale++
                        continue
                    }
                    if (op.favorite == false) {
                        if (existing != null) {
                            workMap.remove(resolvedWorkId)
                            applied++
                        } else {
                            skippedStale++
                        }
                    } else {
                        val title = op.mangaMeta?.title?.takeIf { it.isNotBlank() }
                            ?: existing?.title
                            ?: op.manga?.url?.takeIf { it.isNotBlank() }
                            ?: resolvedWorkId
                        workMap[resolvedWorkId] = LibraryWork(
                            workId = resolvedWorkId,
                            title = title,
                            author = op.mangaMeta?.author ?: existing?.author,
                            coverUrl = op.mangaMeta?.thumbnailUrl ?: existing?.coverUrl,
                            tags = (op.mangaMeta?.canonicalTags.orEmpty() + existing?.tags.orEmpty()).distinct(),
                            pluginId = existing?.pluginId,
                            mangaId = op.manga?.url?.takeIf { it.isNotBlank() } ?: existing?.mangaId,
                            updatedAtMs = ts,
                        )
                        applied++
                    }
                }
                "CHAPTER_PROGRESS", "HISTORY_UPSERT" -> {
                    val chapterUrl = op.chapter?.url?.takeIf { it.isNotBlank() } ?: continue
                    val chapterKey = "$resolvedWorkId|$chapterUrl"
                    val ts = op.readAtMs ?: op.timestamp
                    val existing = progressMap[chapterKey]
                    if (existing != null && existing.updatedAtMs > ts) {
                        skippedStale++
                        continue
                    }
                    // Ensure work metadata exists if peer sent CHAPTER_PROGRESS with mangaMeta
                    if (!workMap.containsKey(resolvedWorkId) && !op.mangaMeta?.title.isNullOrBlank()) {
                        workMap[resolvedWorkId] = LibraryWork(
                            workId = resolvedWorkId,
                            title = op.mangaMeta!!.title,
                            author = op.mangaMeta.author,
                            coverUrl = op.mangaMeta.thumbnailUrl,
                            tags = op.mangaMeta.canonicalTags,
                            mangaId = op.manga?.url?.takeIf { it.isNotBlank() },
                            updatedAtMs = ts,
                        )
                    }
                    progressMap[chapterKey] = ChapterProgressState(
                        chapterKey = chapterKey,
                        workId = resolvedWorkId,
                        chapterUrl = chapterUrl,
                        chapterName = op.chapter.name.ifBlank { existing?.chapterName ?: chapterUrl },
                        chapterNumber = op.chapter.chapterNumber ?: existing?.chapterNumber,
                        lastPageRead = op.lastPageRead ?: existing?.lastPageRead ?: 0,
                        totalPages = existing?.totalPages ?: 0,
                        read = op.read ?: existing?.read ?: false,
                        updatedAtMs = ts,
                    )
                    applied++
                }
            }
        }

        val merged = local.copy(
            library = workMap.values.sortedByDescending { it.updatedAtMs },
            chapterProgress = progressMap,
        )
        return Triple(merged, applied, skippedStale)
    }

    private fun resolveWorkId(op: SyncV1Operation, existing: Map<String, LibraryWork>): String {
        op.mangaMeta?.workId?.takeIf { it.isNotBlank() }?.let { return it }
        val url = op.manga?.url?.takeIf { it.isNotBlank() }
        if (url != null) {
            existing.values.firstOrNull { it.mangaId == url || it.workId == url }?.let { return it.workId }
        }
        val title = op.mangaMeta?.title?.trim().orEmpty()
        if (title.isNotEmpty()) {
            val norm = normalizeTitleKey(title)
            existing.values.firstOrNull { normalizeTitleKey(it.title) == norm }?.let { return it.workId }
            return "work_${VaultCrypto.sha256Hex(norm.toByteArray(Charsets.UTF_8)).take(12)}"
        }
        val seed = "${op.manga?.source ?: 0L}|${url.orEmpty()}"
        return "work_${VaultCrypto.sha256Hex(seed.toByteArray(Charsets.UTF_8)).take(12)}"
    }

    fun normalizeTitleKey(title: String): String =
        title.lowercase().replace(Regex("[^a-z0-9]+"), " ").trim()
}

/**
 * 2-way Sync v1 client supporting WebDAV (Nextcloud / GLC Drive) AND S3-compatible storage
 * (Cloudflare R2 / Backblaze B2 / MinIO / AWS S3), interoperable with `mihon-sync` and `MSync Web`.
 */
object WebDavSyncV1Client {
    private val OCTET_STREAM = "application/octet-stream".toMediaType()
    private val JSON_MEDIA = "application/json".toMediaType()
    private val XML_MEDIA = "application/xml; charset=utf-8".toMediaType()
    private const val PROPFIND_BODY =
        """<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"""

    fun push(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState> = emptyMap(),
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncV1Head = when (syncConfig.backend) {
        SyncBackend.WEBDAV -> pushSnapshot(profile, syncConfig, deviceId, works, chapterProgress, client)
        SyncBackend.S3 -> pushSnapshotS3(profile, syncConfig, deviceId, works, chapterProgress, client)
    }

    fun pullAndMerge(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        localSnapshot: ProfileDataSnapshot,
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncPullMergeResult = when (syncConfig.backend) {
        SyncBackend.WEBDAV -> pullAndMergePeers(profile, syncConfig, deviceId, localSnapshot, client)
        SyncBackend.S3 -> pullAndMergeS3Peers(profile, syncConfig, deviceId, localSnapshot, client)
    }

    fun pushSnapshot(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState> = emptyMap(),
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncV1Head {
        val baseUrl = syncConfig.webDavBaseUrl.trim().trimEnd('/')
        require(baseUrl.startsWith("https://")) { "Sync WebDAV URL must use https://" }
        val auth = basicAuthHeader(syncConfig)
        val (head, snapshotFile, payloadBytes) = buildPushPayload(profile, syncConfig, deviceId, works, chapterProgress)
        val devicePrefix = "${profile.syncDevicesPrefix()}/$deviceId"

        ensureWebDavCollections(client, baseUrl, devicePrefix, auth)
        putBytes(client, "$baseUrl/$devicePrefix/$snapshotFile", payloadBytes, OCTET_STREAM, auth)
        putBytes(
            client,
            "$baseUrl/$devicePrefix/head.json",
            PluginEngine.json.encodeToString(SyncV1Head.serializer(), head).toByteArray(Charsets.UTF_8),
            JSON_MEDIA,
            auth,
        )
        return head
    }

    fun pullAndMergePeers(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        localSnapshot: ProfileDataSnapshot,
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncPullMergeResult {
        val baseUrl = syncConfig.webDavBaseUrl.trim().trimEnd('/')
        require(baseUrl.startsWith("https://")) { "Sync WebDAV URL must use https://" }
        val auth = basicAuthHeader(syncConfig)
        val devicesPrefix = profile.syncDevicesPrefix()
        val propReq = Request.Builder()
            .url("$baseUrl/$devicesPrefix/")
            .method("PROPFIND", PROPFIND_BODY.toRequestBody(XML_MEDIA))
            .header("Depth", "1")
            .apply { if (auth != null) header("Authorization", auth) }
            .build()

        val xml = client.newCall(propReq).execute().use { resp ->
            if (resp.code == 404) {
                return SyncPullMergeResult(localSnapshot, peersSynced = 0, operationsApplied = 0, skippedStale = 0)
            }
            if (!resp.isSuccessful && resp.code != 207) {
                throw IllegalStateException("WebDAV PROPFIND failed: HTTP ${resp.code}")
            }
            resp.body?.string().orEmpty()
        }

        val peerIds = SyncV1Protocol.parseWebdavPeerIds(xml, devicesPrefix, deviceId)
        val collectedOps = mutableListOf<SyncV1Operation>()
        var peersSynced = 0

        for (peerId in peerIds) {
            val headJson = getBytesOrNull(client, "$baseUrl/$devicesPrefix/$peerId/head.json", auth)
                ?.toString(Charsets.UTF_8) ?: continue
            val (_, files) = SyncV1Protocol.extractHeadFiles(headJson)
            for (fileName in files) {
                val raw = getBytesOrNull(client, "$baseUrl/$devicesPrefix/$peerId/$fileName", auth) ?: continue
                collectedOps.addAll(decodeRemotePayload(raw, fileName, peerId, syncConfig.e2ePassphrase))
            }
            peersSynced++
        }

        val (merged, applied, skipped) = SyncV1Protocol.mergeOperations(localSnapshot, collectedOps)
        return SyncPullMergeResult(
            mergedSnapshot = merged,
            peersSynced = peersSynced,
            operationsApplied = applied,
            skippedStale = skipped,
        )
    }

    fun pushSnapshotS3(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState> = emptyMap(),
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncV1Head {
        val baseUrl = syncConfig.webDavBaseUrl.trim().trimEnd('/')
        require(baseUrl.startsWith("https://")) { "S3 endpoint URL must use https://" }
        val (head, snapshotFile, payloadBytes) = buildPushPayload(profile, syncConfig, deviceId, works, chapterProgress)
        val devicePrefix = "${profile.syncDevicesPrefix()}/$deviceId"

        s3Put(
            client = client,
            url = "$baseUrl/$devicePrefix/$snapshotFile",
            bytes = payloadBytes,
            mediaType = OCTET_STREAM,
            syncConfig = syncConfig,
        )
        s3Put(
            client = client,
            url = "$baseUrl/$devicePrefix/head.json",
            bytes = PluginEngine.json.encodeToString(SyncV1Head.serializer(), head).toByteArray(Charsets.UTF_8),
            mediaType = JSON_MEDIA,
            syncConfig = syncConfig,
        )
        return head
    }

    fun pullAndMergeS3Peers(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        localSnapshot: ProfileDataSnapshot,
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncPullMergeResult {
        val baseUrl = syncConfig.webDavBaseUrl.trim().trimEnd('/')
        require(baseUrl.startsWith("https://")) { "S3 endpoint URL must use https://" }
        val parsed = baseUrl.toHttpUrl()
        val segments = parsed.pathSegments.filter { it.isNotBlank() }
        val devicesPrefix = profile.syncDevicesPrefix().trim('/')
        val bucketRootUrl: String
        val objectPrefix: String
        if (segments.isNotEmpty()) {
            bucketRootUrl = "${parsed.scheme}://${parsed.host}${if (parsed.port != 443) ":${parsed.port}" else ""}/${segments[0]}"
            val sub = segments.drop(1).joinToString("/")
            objectPrefix = listOf(sub, devicesPrefix).filter { it.isNotBlank() }.joinToString("/") + "/"
        } else {
            bucketRootUrl = "${parsed.scheme}://${parsed.host}${if (parsed.port != 443) ":${parsed.port}" else ""}/"
            objectPrefix = "$devicesPrefix/"
        }

        val canonicalQuery = "list-type=2&prefix=${S3SigV4Signer.encodeRfc3986(objectPrefix)}"
        val listTarget = bucketRootUrl.toHttpUrl()
        val listHeaders = S3SigV4Signer.signHeaders(
            method = "GET",
            host = hostHeader(listTarget),
            canonicalUri = listTarget.encodedPath,
            canonicalQuery = canonicalQuery,
            region = syncConfig.s3Region,
            accessKey = syncConfig.username,
            secretKey = syncConfig.password,
        )
        val listReq = Request.Builder().url("$bucketRootUrl?$canonicalQuery").get().apply {
            listHeaders.forEach { (k, v) -> if (!k.equals("Host", ignoreCase = true)) header(k, v) }
        }.build()

        val xml = client.newCall(listReq).execute().use { resp ->
            if (resp.code == 404) {
                return SyncPullMergeResult(localSnapshot, peersSynced = 0, operationsApplied = 0, skippedStale = 0)
            }
            if (!resp.isSuccessful) {
                throw IllegalStateException("S3 ListObjectsV2 failed: HTTP ${resp.code}")
            }
            resp.body?.string().orEmpty()
        }

        val peerIds = SyncV1Protocol.parseS3PeerIds(xml, objectPrefix, deviceId)
        val collectedOps = mutableListOf<SyncV1Operation>()
        var peersSynced = 0

        for (peerId in peerIds) {
            val headBytes = s3GetOrNull(client, "$baseUrl/$devicesPrefix/$peerId/head.json", syncConfig) ?: continue
            val (_, files) = SyncV1Protocol.extractHeadFiles(headBytes.toString(Charsets.UTF_8))
            for (fileName in files) {
                val raw = s3GetOrNull(client, "$baseUrl/$devicesPrefix/$peerId/$fileName", syncConfig) ?: continue
                collectedOps.addAll(decodeRemotePayload(raw, fileName, peerId, syncConfig.e2ePassphrase))
            }
            peersSynced++
        }

        val (merged, applied, skipped) = SyncV1Protocol.mergeOperations(localSnapshot, collectedOps)
        return SyncPullMergeResult(
            mergedSnapshot = merged,
            peersSynced = peersSynced,
            operationsApplied = applied,
            skippedStale = skipped,
        )
    }

    private fun buildPushPayload(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        works: List<LibraryWork>,
        chapterProgress: Map<String, ChapterProgressState>,
    ): Triple<SyncV1Head, String, ByteArray> {
        val nextSeq = syncConfig.headSeq + 1
        val now = System.currentTimeMillis()
        val ops = SyncV1Protocol.buildOperationsFromProfile(deviceId, nextSeq, works, chapterProgress, now)
        val gzBytes = SyncV1Protocol.encodeOpsJsonlGzip(ops)
        val encrypted = profile.e2eEncryptedSync || syncConfig.e2ePassphrase.isNotBlank()
        val payloadBytes = if (encrypted) {
            require(syncConfig.e2ePassphrase.isNotBlank()) { "E2E passphrase required for encrypted profile" }
            VaultCrypto.encryptMse2(syncConfig.e2ePassphrase, gzBytes)
        } else {
            gzBytes
        }
        val seqPadded = nextSeq.toString().padStart(8, '0')
        val snapshotFile = if (encrypted) "snapshot-$seqPadded.jsonl.gz.mse2" else "snapshot-$seqPadded.jsonl.gz"
        val head = SyncV1Head(
            schemaVersion = 1,
            deviceId = deviceId,
            deviceName = "MSync Android",
            headSeq = nextSeq,
            snapshotSeq = nextSeq,
            snapshotFile = snapshotFile,
            opFiles = emptyList(),
            updatedAt = now,
            seq = nextSeq,
            updatedAtMs = now,
            encrypted = encrypted,
            opsFile = snapshotFile,
        )
        return Triple(head, snapshotFile, payloadBytes)
    }

    private fun decodeRemotePayload(
        rawBytes: ByteArray,
        fileName: String,
        peerId: String,
        passphrase: String,
    ): List<SyncV1Operation> {
        val plainGzip = if (fileName.endsWith(".mse2") || VaultCrypto.isMse2(rawBytes)) {
            require(passphrase.isNotBlank()) {
                "Peer $peerId uses MSE2 E2E encryption; enter your passphrase to decrypt"
            }
            VaultCrypto.decryptMse2(passphrase, rawBytes)
        } else {
            rawBytes
        }
        return SyncV1Protocol.decodeOpsGzip(plainGzip)
    }

    private fun basicAuthHeader(syncConfig: SyncConfig): String? =
        if (syncConfig.username.isNotBlank() || syncConfig.password.isNotBlank()) {
            Credentials.basic(syncConfig.username, syncConfig.password)
        } else {
            null
        }

    private fun hostHeader(url: okhttp3.HttpUrl): String =
        if (url.port != 443 && url.port != 80) "${url.host}:${url.port}" else url.host

    private fun ensureWebDavCollections(
        client: OkHttpClient,
        baseUrl: String,
        relPath: String,
        auth: String?,
    ) {
        var acc = baseUrl
        for (segment in relPath.split('/').filter { it.isNotBlank() }) {
            acc = "$acc/$segment"
            val req = Request.Builder().url(acc).method("MKCOL", null).apply {
                if (auth != null) header("Authorization", auth)
            }.build()
            runCatching { client.newCall(req).execute().close() }
        }
    }

    private fun putBytes(
        client: OkHttpClient,
        url: String,
        bytes: ByteArray,
        mediaType: okhttp3.MediaType,
        auth: String?,
    ) {
        val req = Request.Builder().url(url).put(bytes.toRequestBody(mediaType)).apply {
            if (auth != null) header("Authorization", auth)
        }.build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IllegalStateException("WebDAV PUT failed: HTTP ${resp.code}")
            }
        }
    }

    private fun getBytesOrNull(client: OkHttpClient, url: String, auth: String?): ByteArray? {
        val req = Request.Builder().url(url).get().apply {
            if (auth != null) header("Authorization", auth)
        }.build()
        return client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) null else resp.body?.bytes()
        }
    }

    private fun s3Put(
        client: OkHttpClient,
        url: String,
        bytes: ByteArray,
        mediaType: okhttp3.MediaType,
        syncConfig: SyncConfig,
    ) {
        val parsed = url.toHttpUrl()
        val headers = S3SigV4Signer.signHeaders(
            method = "PUT",
            host = hostHeader(parsed),
            canonicalUri = parsed.encodedPath,
            region = syncConfig.s3Region,
            accessKey = syncConfig.username,
            secretKey = syncConfig.password,
            payloadBytes = bytes,
        )
        val req = Request.Builder().url(url).put(bytes.toRequestBody(mediaType)).apply {
            headers.forEach { (k, v) -> if (!k.equals("Host", ignoreCase = true)) header(k, v) }
        }.build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IllegalStateException("S3 PUT failed: HTTP ${resp.code}")
            }
        }
    }

    private fun s3GetOrNull(client: OkHttpClient, url: String, syncConfig: SyncConfig): ByteArray? {
        val parsed = url.toHttpUrl()
        val headers = S3SigV4Signer.signHeaders(
            method = "GET",
            host = hostHeader(parsed),
            canonicalUri = parsed.encodedPath,
            region = syncConfig.s3Region,
            accessKey = syncConfig.username,
            secretKey = syncConfig.password,
        )
        val req = Request.Builder().url(url).get().apply {
            headers.forEach { (k, v) -> if (!k.equals("Host", ignoreCase = true)) header(k, v) }
        }.build()
        return client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) null else resp.body?.bytes()
        }
    }
}
