package id.glcode.msync.core

import kotlinx.serialization.Serializable
import okhttp3.Credentials
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

/**
 * Multi-Profile PIN hashing (PBKDF2-HMAC-SHA256) and cross-platform MSE2 (AES-256-GCM) E2E Sync v1
 * wire-compatible with `msync-core`, `mihon-sync`, and `MSync Web`.
 */
object VaultCrypto {
    private val secureRandom = SecureRandom()
    private val MSE2_MAGIC = byteArrayOf('M'.code.toByte(), 'S'.code.toByte(), 'E'.code.toByte(), '2'.code.toByte())
    private const val PIN_ITERATIONS = 100_000
    private const val MSE2_ITERATIONS = 100_000

    fun hashPin(pin: String): String {
        val clean = pin.trim()
        require(clean.length in 4..12 && clean.all { it.isDigit() }) { "PIN must be 4–12 digits" }
        val salt = ByteArray(16).also { secureRandom.nextBytes(it) }
        val key = pbkdf2(clean, salt, PIN_ITERATIONS, 32)
        val b64 = Base64.getEncoder()
        return "pbkdf2_v1\$${PIN_ITERATIONS}\$${b64.encodeToString(salt)}\$${b64.encodeToString(key)}"
    }

    fun verifyPin(pin: String, storedHash: String): Boolean {
        val parts = storedHash.split('$')
        if (parts.size != 4 || parts[0] != "pbkdf2_v1") return false
        val iterations = parts[1].toIntOrNull() ?: return false
        val b64 = Base64.getDecoder()
        val salt = runCatching { b64.decode(parts[2]) }.getOrNull() ?: return false
        val expected = runCatching { b64.decode(parts[3]) }.getOrNull() ?: return false
        val actual = pbkdf2(pin.trim(), salt, iterations, expected.size)
        return MessageDigest.isEqual(actual, expected)
    }

    /**
     * Encrypts plaintext into the cross-platform `MSE2` envelope (`"MSE2" || salt[16] || nonce[12] || ct+tag`).
     */
    fun encryptMse2(passphrase: String, plaintext: ByteArray): ByteArray {
        require(passphrase.isNotEmpty()) { "E2E passphrase cannot be empty" }
        val salt = ByteArray(16).also { secureRandom.nextBytes(it) }
        val nonce = ByteArray(12).also { secureRandom.nextBytes(it) }
        val key = SecretKeySpec(pbkdf2(passphrase, salt, MSE2_ITERATIONS, 32), "AES")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
        val ciphertext = cipher.doFinal(plaintext)
        return MSE2_MAGIC + salt + nonce + ciphertext
    }

    fun decryptMse2(passphrase: String, envelope: ByteArray): ByteArray {
        require(envelope.size > 4 + 16 + 12 + 16) { "Truncated MSE2 envelope" }
        require(envelope.copyOfRange(0, 4).contentEquals(MSE2_MAGIC)) { "Invalid MSE2 magic header" }
        val salt = envelope.copyOfRange(4, 20)
        val nonce = envelope.copyOfRange(20, 32)
        val ciphertext = envelope.copyOfRange(32, envelope.size)
        val key = SecretKeySpec(pbkdf2(passphrase, salt, MSE2_ITERATIONS, 32), "AES")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, nonce))
        return cipher.doFinal(ciphertext)
    }

    fun gzip(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(bytes) }
        return out.toByteArray()
    }

    fun gunzip(bytes: ByteArray): ByteArray {
        return GZIPInputStream(ByteArrayInputStream(bytes)).use { it.readBytes() }
    }

    private fun pbkdf2(secret: String, salt: ByteArray, iterations: Int, keyBytes: Int): ByteArray {
        val spec = PBEKeySpec(secret.toCharArray(), salt, iterations, keyBytes * 8)
        return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
    }
}

@Serializable
data class SyncV1Head(
    val deviceId: String,
    val seq: Long,
    val updatedAtMs: Long,
    val encrypted: Boolean = false,
    val opsFile: String,
)

@Serializable
data class SyncV1MangaRef(
    val source: Long,
    val url: String,
)

@Serializable
data class SyncV1MangaMeta(
    val title: String,
    val author: String? = null,
    val thumbnailUrl: String? = null,
    val workId: String? = null,
    val canonicalTags: List<String> = emptyList(),
)

@Serializable
data class SyncV1Operation(
    val opId: String,
    val deviceId: String,
    val seq: Long,
    val timestamp: Long,
    val type: String = "MANGA_FAVORITE",
    val manga: SyncV1MangaRef,
    val mangaMeta: SyncV1MangaMeta,
    val favorite: Boolean = true,
    val favoriteAtMs: Long,
)

/**
 * Minimal WebDAV Sync v1 client compatible with `mihon-sync` and `MSync Web` snapshot layouts.
 */
object WebDavSyncV1Client {
    private val OCTET_STREAM = "application/octet-stream".toMediaType()
    private val JSON_MEDIA = "application/json".toMediaType()

    fun pushSnapshot(
        profile: ProfileConfig,
        syncConfig: SyncConfig,
        deviceId: String,
        works: List<LibraryWork>,
        client: OkHttpClient = PluginEngine.defaultHttpClient,
    ): SyncV1Head {
        val baseUrl = syncConfig.webDavBaseUrl.trim().trimEnd('/')
        require(baseUrl.startsWith("https://")) { "Sync WebDAV URL must use https://" }
        val auth = if (syncConfig.username.isNotBlank() || syncConfig.password.isNotBlank()) {
            Credentials.basic(syncConfig.username, syncConfig.password)
        } else {
            null
        }
        val nextSeq = syncConfig.headSeq + 1
        val now = System.currentTimeMillis()
        val ops = works.mapIndexed { idx, w ->
            SyncV1Operation(
                opId = "${deviceId}_${nextSeq}_$idx",
                deviceId = deviceId,
                seq = nextSeq,
                timestamp = w.updatedAtMs.takeIf { it > 0L } ?: now,
                manga = SyncV1MangaRef(source = 0L, url = w.mangaId ?: w.workId),
                mangaMeta = SyncV1MangaMeta(
                    title = w.title,
                    author = w.author,
                    thumbnailUrl = w.coverUrl,
                    workId = w.workId,
                    canonicalTags = w.tags,
                ),
                favorite = true,
                favoriteAtMs = w.updatedAtMs.takeIf { it > 0L } ?: now,
            )
        }
        val gzBytes = VaultCrypto.gzip(PluginEngine.json.encodeToString(ops).toByteArray(Charsets.UTF_8))
        val encrypted = profile.e2eEncryptedSync || syncConfig.e2ePassphrase.isNotBlank()
        val payloadBytes = if (encrypted) {
            require(syncConfig.e2ePassphrase.isNotBlank()) { "E2E passphrase required for encrypted profile" }
            VaultCrypto.encryptMse2(syncConfig.e2ePassphrase, gzBytes)
        } else {
            gzBytes
        }
        val opsFile = if (encrypted) "ops.mse2" else "ops.json.gz"
        val devicePrefix = "${profile.syncDevicesPrefix()}/$deviceId"
        val head = SyncV1Head(
            deviceId = deviceId,
            seq = nextSeq,
            updatedAtMs = now,
            encrypted = encrypted,
            opsFile = opsFile,
        )

        ensureWebDavCollections(client, baseUrl, devicePrefix, auth)
        putBytes(client, "$baseUrl/$devicePrefix/$opsFile", payloadBytes, OCTET_STREAM, auth)
        putBytes(
            client,
            "$baseUrl/$devicePrefix/head.json",
            PluginEngine.json.encodeToString(SyncV1Head.serializer(), head).toByteArray(Charsets.UTF_8),
            JSON_MEDIA,
            auth,
        )
        return head
    }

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
}
