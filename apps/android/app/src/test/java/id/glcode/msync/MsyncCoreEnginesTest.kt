package id.glcode.msync

import id.glcode.msync.core.CbzReaderEngine
import id.glcode.msync.core.Ed25519Verifier
import id.glcode.msync.core.HtmlChapterSelectors
import id.glcode.msync.core.HtmlPageSelectors
import id.glcode.msync.core.HtmlSearchSelectors
import id.glcode.msync.core.PluginBundle
import id.glcode.msync.core.PluginEngine
import id.glcode.msync.core.PluginException
import id.glcode.msync.core.PluginRepoEntry
import id.glcode.msync.core.PluginRepoIndex
import id.glcode.msync.core.SignedPluginRepoIndex
import id.glcode.msync.core.SourcePluginKind
import id.glcode.msync.core.SourcePluginManifest
import id.glcode.msync.core.VaultCrypto
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.booleans.shouldBeFalse
import io.kotest.matchers.booleans.shouldBeTrue
import io.kotest.matchers.collections.shouldContainExactly
import io.kotest.matchers.collections.shouldHaveSize
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.KeyPairGenerator
import java.security.Signature
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class MsyncCoreEnginesTest {

    @Test
    fun `Ed25519Verifier passes RFC 8032 test vector and signed BYOR repo verification`() {
        val rfcPub = PluginEngine.hexToBytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")!!
        val rfcSig = PluginEngine.hexToBytes(
            "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
                "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
        )!!
        Ed25519Verifier.verify(rfcPub, ByteArray(0), rfcSig).shouldBeTrue()
        Ed25519Verifier.verify(rfcPub, byteArrayOf(1), rfcSig).shouldBeFalse()

        val kp = KeyPairGenerator.getInstance("Ed25519").generateKeyPair()
        val spki = kp.public.encoded
        val pubHex = spki.copyOfRange(spki.size - 32, spki.size).joinToString("") { "%02x".format(it) }

        val sfw = sampleHtmlBundle("demo-sfw", isNsfw = false)
        val nsfw = sampleHtmlBundle("demo-nsfw", isNsfw = true)
        val sfwJson = PluginEngine.json.encodeToString(PluginBundle.serializer(), sfw)
        val nsfwJson = PluginEngine.json.encodeToString(PluginBundle.serializer(), nsfw)
        val sfwSha = PluginEngine.sha256Hex(sfwJson.toByteArray(Charsets.UTF_8))
        val nsfwSha = PluginEngine.sha256Hex(nsfwJson.toByteArray(Charsets.UTF_8))

        val index = PluginRepoIndex(
            repoId = "community-repo",
            name = "Community Repo",
            signingKeyHex = pubHex,
            updatedAtMs = 1_733_400_000_000L,
            plugins = listOf(
                PluginRepoEntry(sfw.manifest, SourcePluginKind.DECLARATIVE_HTML, "https://repo.example.org/sfw.json", sfwSha),
                PluginRepoEntry(nsfw.manifest, SourcePluginKind.DECLARATIVE_HTML, "https://repo.example.org/nsfw.json", nsfwSha),
            ),
        )
        val payloadJson = PluginEngine.json.encodeToString(PluginRepoIndex.serializer(), index)
        val sigHex = Signature.getInstance("Ed25519").run {
            initSign(kp.private)
            update(payloadJson.toByteArray(Charsets.UTF_8))
            sign()
        }.joinToString("") { "%02x".format(it) }

        val signed = SignedPluginRepoIndex(payloadJson, sigHex)
        val sfwRepo = PluginEngine.verifySignedRepoIndex(signed, pubHex, listOf("repo.example.org"), allowNsfw = false)
        sfwRepo.plugins shouldHaveSize 1
        sfwRepo.plugins.first().manifest.pluginId shouldBe "demo-sfw"

        val vaultRepo = PluginEngine.verifySignedRepoIndex(signed, pubHex, listOf("repo.example.org"), allowNsfw = true)
        vaultRepo.plugins shouldHaveSize 2

        PluginEngine.verifyPluginBundleJson(sfwJson, sfwSha).sha256Hex shouldBe sfwSha
        shouldThrow<PluginException.SignatureInvalid> {
            PluginEngine.verifyPluginBundleJson("$sfwJson ", sfwSha)
        }
    }

    @Test
    fun `PluginEngine enforces SSRF guard, HTML selector parsing, and Cloudflare challenge detection`() {
        val allow = listOf("reader.example.org", "127.0.0.1", "::ffff:127.0.0.1", "localhost")
        shouldThrow<PluginException.InsecureScheme> {
            PluginEngine.validateSandboxedUrl("http://reader.example.org/x", allow)
        }
        shouldThrow<PluginException.PrivateIpBlocked> {
            PluginEngine.validateSandboxedUrl("https://127.0.0.1/x", allow)
        }
        shouldThrow<PluginException.PrivateIpBlocked> {
            PluginEngine.validateSandboxedUrl("https://[::ffff:127.0.0.1]/x", allow)
        }
        shouldThrow<PluginException.HostNotAllowed> {
            PluginEngine.validateSandboxedUrl("https://evil.org/x", allow)
        }

        val bundle = sampleHtmlBundle("demo-html", isNsfw = false)
        val html = """
            <article class="card">
              <a class="link" href="/series/frieren"><h3 class="title">Frieren</h3></a>
              <img class="cover" data-src="https://cdn.reader.example.org/f.webp" />
            </article>
        """.trimIndent()
        val page = PluginEngine.parseSearch(bundle, html)
        page.items shouldHaveSize 1
        page.items.first().title shouldBe "Frieren"
        page.items.first().thumbnailUrl shouldBe "https://cdn.reader.example.org/f.webp"

        shouldThrow<PluginException.ChallengeRequired> {
            PluginEngine.detectChallengeResponse(
                "https://reader.example.org/search",
                403,
                "<html><title>Just a moment...</title><div class='cf-challenge'></div></html>",
            )
        }
    }

    @Test
    fun `CbzReaderEngine sorts pages naturally, reads ComicInfo, and rejects Zip-Slip`() {
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            zos.putNextEntry(ZipEntry("ComicInfo.xml"))
            zos.write("<ComicInfo><Series>Frieren</Series></ComicInfo>".toByteArray())
            zos.closeEntry()
            for (name in listOf("10.jpg", "2.jpg", "1.jpg")) {
                zos.putNextEntry(ZipEntry(name))
                zos.write("bytes-$name".toByteArray())
                zos.closeEntry()
            }
        }
        val loaded = CbzReaderEngine.readCbz(ByteArrayInputStream(baos.toByteArray()), "fallback")
        loaded.title shouldBe "Frieren"
        loaded.pages.map { it.name } shouldContainExactly listOf("1.jpg", "2.jpg", "10.jpg")

        val evil = ByteArrayOutputStream()
        ZipOutputStream(evil).use { zos ->
            zos.putNextEntry(ZipEntry("../evil.jpg"))
            zos.write(byteArrayOf(1, 2, 3))
            zos.closeEntry()
        }
        shouldThrow<SecurityException> {
            CbzReaderEngine.readCbz(ByteArrayInputStream(evil.toByteArray()), "bad")
        }
    }

    @Test
    fun `VaultCrypto hashes PINs and round-trips MSE2 AES-256-GCM envelopes with 120k and 100k legacy compat`() {
        val hash = VaultCrypto.hashPin("2580")
        VaultCrypto.verifyPin("2580", hash).shouldBeTrue()
        VaultCrypto.verifyPin("0000", hash).shouldBeFalse()

        val plain = "hello-msync-v1-sync".toByteArray(Charsets.UTF_8)
        val env120k = VaultCrypto.encryptMse2("vault-secret", plain)
        env120k.copyOfRange(0, 4).toString(Charsets.US_ASCII) shouldBe "MSE2"
        VaultCrypto.decryptMse2("vault-secret", env120k) shouldBe plain

        // Legacy v0.1.x 100k PBKDF2 envelope still decrypts seamlessly
        val env100k = VaultCrypto.encryptMse2("vault-secret", plain, iterations = 100_000)
        VaultCrypto.decryptMse2("vault-secret", env100k) shouldBe plain

        val tampered = env120k.copyOf().apply { this[lastIndex] = (this[lastIndex].toInt() xor 0xFF).toByte() }
        shouldThrow<Exception> {
            VaultCrypto.decryptMse2("vault-secret", tampered)
        }
    }

    @Test
    fun `SyncV1Protocol parses WebDAV PROPFIND, S3 ListObjectsV2, Android OpFileEntry heads, and merges LWW chapter progress`() {
        val davXml = """
            <d:multistatus xmlns:d="DAV:">
              <d:response><d:href>/remote.php/dav/files/u/msync/devices/</d:href></d:response>
              <d:response><d:href>/remote.php/dav/files/u/msync/devices/and-local/</d:href></d:response>
              <d:response><d:href>/remote.php/dav/files/u/msync/devices/mihon-peer-1/</d:href></d:response>
              <d:response><d:href>/remote.php/dav/files/u/msync/devices/web-peer-2/</d:href></d:response>
            </d:multistatus>
        """.trimIndent()
        id.glcode.msync.core.SyncV1Protocol.parseWebdavPeerIds(davXml, "devices", "and-local") shouldContainExactly
            listOf("mihon-peer-1", "web-peer-2")

        val s3Xml = """
            <ListBucketResult>
              <Contents><Key>msync/devices/and-local/head.json</Key></Contents>
              <Contents><Key>msync/devices/r2-peer-1/head.json</Key></Contents>
              <Contents><Key>msync/devices/r2-peer-1/snapshot-00000001.jsonl.gz.mse2</Key></Contents>
            </ListBucketResult>
        """.trimIndent()
        id.glcode.msync.core.SyncV1Protocol.parseS3PeerIds(s3Xml, "msync/devices/", "and-local") shouldContainExactly
            listOf("r2-peer-1")

        // Head JSON containing both snapshotFile and Android OpFileEntry object entries
        val headJson = """
            {
              "schemaVersion": 1,
              "deviceId": "mihon-peer-1",
              "deviceName": "Mihon Sync",
              "headSeq": 5,
              "snapshotFile": "snapshot-00000003.jsonl.gz.mse2",
              "opFiles": [
                {"file": "ops-00000004.jsonl.gz.mse2", "fromSeq": 4, "toSeq": 4},
                "ops-00000005.jsonl.gz.mse2"
              ]
            }
        """.trimIndent()
        val (head, files) = id.glcode.msync.core.SyncV1Protocol.extractHeadFiles(headJson)
        head.effectiveSeq shouldBe 5L
        files shouldContainExactly listOf(
            "snapshot-00000003.jsonl.gz.mse2",
            "ops-00000004.jsonl.gz.mse2",
            "ops-00000005.jsonl.gz.mse2",
        )

        val localWork = id.glcode.msync.core.LibraryWork(
            workId = "work_frieren",
            title = "Frieren",
            author = "Kanehito Yamada",
            tags = listOf("Fantasy"),
            updatedAtMs = 1_000L,
        )
        val local = id.glcode.msync.core.ProfileDataSnapshot(
            library = listOf(localWork),
            chapterProgress = mapOf(
                "work_frieren|/ch/1" to id.glcode.msync.core.ChapterProgressState(
                    chapterKey = "work_frieren|/ch/1",
                    workId = "work_frieren",
                    chapterUrl = "/ch/1",
                    chapterName = "Ch. 1",
                    lastPageRead = 5,
                    read = false,
                    updatedAtMs = 2_000L,
                ),
            ),
        )
        val peerOps = listOf(
            // Newer chapter progress should win LWW
            id.glcode.msync.core.SyncV1Operation(
                opId = "p1",
                deviceId = "mihon-peer-1",
                seq = 1,
                timestamp = 3_000L,
                type = "CHAPTER_PROGRESS",
                manga = id.glcode.msync.core.SyncV1MangaRef(source = 42L, url = "/manga/frieren"),
                mangaMeta = id.glcode.msync.core.SyncV1MangaMeta(title = "Frieren", workId = "work_frieren"),
                chapter = id.glcode.msync.core.SyncV1ChapterMeta(url = "/ch/1", name = "Ch. 1", chapterNumber = 1.0),
                read = true,
                lastPageRead = 24,
                readAtMs = 3_000L,
            ),
            // Stale chapter progress should be ignored
            id.glcode.msync.core.SyncV1Operation(
                opId = "p2",
                deviceId = "old-peer",
                seq = 1,
                timestamp = 1_500L,
                type = "CHAPTER_PROGRESS",
                manga = id.glcode.msync.core.SyncV1MangaRef(source = 42L, url = "/manga/frieren"),
                mangaMeta = id.glcode.msync.core.SyncV1MangaMeta(title = "Frieren", workId = "work_frieren"),
                chapter = id.glcode.msync.core.SyncV1ChapterMeta(url = "/ch/1", name = "Ch. 1", chapterNumber = 1.0),
                read = false,
                lastPageRead = 2,
                readAtMs = 1_500L,
            ),
        )
        val gz = id.glcode.msync.core.SyncV1Protocol.encodeOpsJsonlGzip(peerOps)
        val decoded = id.glcode.msync.core.SyncV1Protocol.decodeOpsGzip(gz)
        decoded shouldHaveSize 2

        val (merged, applied, skipped) = id.glcode.msync.core.SyncV1Protocol.mergeOperations(local, decoded)
        applied shouldBe 1
        skipped shouldBe 1
        merged.chapterProgress["work_frieren|/ch/1"]?.lastPageRead shouldBe 24
        merged.chapterProgress["work_frieren|/ch/1"]?.read shouldBe true
    }

    @Test
    fun `S3SigV4Signer generates valid AWS4-HMAC-SHA256 authorization headers`() {
        val headers = id.glcode.msync.core.S3SigV4Signer.signHeaders(
            method = "GET",
            host = "example.r2.cloudflarestorage.com",
            canonicalUri = "/msync-bucket",
            canonicalQuery = "list-type=2&prefix=devices%2F",
            region = "auto",
            accessKey = "AKIAIOSFODNN7EXAMPLE",
            secretKey = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            amzDate = "20261205T160000Z",
        )
        headers["x-amz-date"] shouldBe "20261205T160000Z"
        headers["x-amz-content-sha256"] shouldBe "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        headers["Authorization"]!!.startsWith(
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261205/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=",
        ).shouldBeTrue()
    }

    @Test
    fun `TachibkEngine round-trips favorites, tags, and chapter reading progress via Gzip Protobuf`() {
        val works = listOf(
            id.glcode.msync.core.LibraryWork(
                workId = "work_1",
                title = "Witch Hat Atelier",
                author = "Kamome Shirahama",
                coverUrl = "https://cdn.example.org/wha.jpg",
                tags = listOf("Fantasy", "Seinen"),
                mangaId = "/series/wha",
                updatedAtMs = 1_733_400_000_000L,
            ),
        )
        val progress = mapOf(
            "work_1|/ch/12" to id.glcode.msync.core.ChapterProgressState(
                chapterKey = "work_1|/ch/12",
                workId = "work_1",
                chapterUrl = "/ch/12",
                chapterName = "Chapter 12",
                chapterNumber = 12.0,
                lastPageRead = 19,
                read = true,
                updatedAtMs = 1_733_400_100_000L,
            ),
        )

        val exported = id.glcode.msync.core.TachibkEngine.exportTachibk(works, progress)
        // Must be Gzip-compressed (.tachibk)
        exported[0] shouldBe 0x1f.toByte()
        exported[1] shouldBe 0x8b.toByte()

        val imported = id.glcode.msync.core.TachibkEngine.importTachibk(exported)
        imported.importedWorksCount shouldBe 1
        imported.importedChaptersCount shouldBe 1
        val w = imported.works.first()
        w.title shouldBe "Witch Hat Atelier"
        w.author shouldBe "Kamome Shirahama"
        w.tags shouldContainExactly listOf("Fantasy", "Seinen")
        val cp = imported.chapterProgress.values.first()
        cp.chapterName shouldBe "Chapter 12"
        cp.lastPageRead shouldBe 19
        cp.read shouldBe true
        cp.chapterNumber shouldBe 12.0
    }

    @Test
    fun `CbzReaderEngine packCbz round-trips ComicInfo and naturally ordered pages`() {
        val pages = listOf(
            id.glcode.msync.core.CbzPageEntry("p1.jpg", "img-1".toByteArray()),
            id.glcode.msync.core.CbzPageEntry("p2.webp", "img-2".toByteArray()),
        )
        val baos = ByteArrayOutputStream()
        CbzReaderEngine.packCbz("Solo Leveling", "Ch. 1", pages, baos)
        val loaded = CbzReaderEngine.readCbz(ByteArrayInputStream(baos.toByteArray()), "fallback")
        loaded.title shouldBe "Solo Leveling"
        loaded.pages.map { it.name } shouldContainExactly listOf("0001.jpg", "0002.webp")
    }

    @Test
    fun `RustCoreBridge executes Tier-3 wasmi WASM GraphQL POST plugin through real UniFFI when host lib is loaded`() {
        val wasmBundleJson = """
            {
              "kind": "wasm_sandbox",
              "manifest": {
                "pluginId": "example-wasm-graphql",
                "name": "Example WASM GraphQL",
                "lang": "en",
                "version": "1.0.0",
                "abiVersion": 1,
                "isNsfw": false,
                "allowedHosts": ["api.example.org", "cdn.example.org"],
                "maxRequestsPerMinute": 30
              },
              "wasmBase64": "AGFzbQEAAAABDAJgAX8Bf2ACf38BfgMEAwABAQUDAQABB0UEBm1lbW9yeQIAC21zeW5jX2FsbG9jAAATbXN5bmNfYnVpbGRfcmVxdWVzdAABFG1zeW5jX3BhcnNlX3Jlc3BvbnNlAAIKHgMGAEGAgAELCgBCmYGAgICAAQsKAEKLgoCAgIAECwuzAwIAQYAIC5kBeyJtZXRob2QiOiJQT1NUIiwidXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5vcmcvZ3JhcGhxbCIsImhlYWRlcnMiOnsiY29udGVudC10eXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LCJib2R5Ijoie1wicXVlcnlcIjpcInsgY2F0YWxvZyB7IGlkIHRpdGxlIH0gfVwifSJ9AEGAIAuLAnsia2luZCI6InNlYXJjaCIsInBhZ2UiOnsiaGFzTmV4dFBhZ2UiOmZhbHNlLCJpdGVtcyI6W3siaWQiOiJkZW1vLTEiLCJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLm9yZy9zZXJpZXMvZGVtby0xIiwidGl0bGUiOiJFeGFtcGxlIFdBU00gU2VyaWVzIiwiYXV0aG9yIjoiVGVtcGxhdGUgQXV0aG9yIiwidGh1bWJuYWlsVXJsIjoiaHR0cHM6Ly9jZG4uZXhhbXBsZS5vcmcvY292ZXIud2VicCIsImNhbm9uaWNhbFRhZ3MiOlsiRmFudGFzeSIsIkFkdmVudHVyZSJdfV19fQ==",
              "maxFuel": 5000000,
              "maxMemoryPages": 64
            }
        """.trimIndent()

        if (!id.glcode.msync.core.RustCoreBridge.isAvailable) {
            // Without host libmsync_uniffi.so on jna.library.path (e.g. plain CI JVM), cleanly reports native lib requirement
            shouldThrow<PluginException.InvalidManifest> {
                PluginEngine.verifyPluginBundleJson(wasmBundleJson, null)
            }
            return
        }

        val verified = PluginEngine.verifyPluginBundleJson(wasmBundleJson, null)
        verified.kind shouldBe SourcePluginKind.WASM_SANDBOX
        val spec = PluginEngine.buildSearchSpec(verified.bundle, "demo", 1, allowNsfw = false)
        spec.method shouldBe "POST"
        spec.url shouldBe "https://api.example.org/graphql"
        spec.body!!.contains("catalog").shouldBeTrue()

        val action = kotlinx.serialization.json.buildJsonObject {
            put("action", kotlinx.serialization.json.JsonPrimitive("search"))
            put("query", kotlinx.serialization.json.JsonPrimitive("demo"))
            put("page", kotlinx.serialization.json.JsonPrimitive(1))
        }
        val page = id.glcode.msync.core.RustCoreBridge.parseSearchResponse(
            bundle = verified.bundle,
            action = action,
            requestUrl = spec.url,
            status = 200,
            body = "{}",
        )
        page.items shouldHaveSize 1
        page.items.first().title shouldBe "Example WASM Series"
        page.items.first().canonicalTags shouldContainExactly listOf("fantasy", "adventure")
    }

    private fun sampleHtmlBundle(id: String, isNsfw: Boolean): PluginBundle.DeclarativeHtml =
        PluginBundle.DeclarativeHtml(
            manifest = SourcePluginManifest(
                pluginId = id,
                name = "Demo HTML",
                lang = "id",
                version = "1.0.0",
                isNsfw = isNsfw,
                allowedHosts = listOf("reader.example.org", "cdn.reader.example.org"),
            ),
            baseUrl = "https://reader.example.org",
            searchUrlTemplate = "https://reader.example.org/search?q={query}&page={page}",
            chaptersUrlTemplate = "https://reader.example.org/series/{mangaId}",
            pagesUrlTemplate = "https://reader.example.org/read/{chapterId}",
            search = HtmlSearchSelectors("article.card", "h3.title", "a.link", cover = "img.cover"),
            chapters = HtmlChapterSelectors("li.ch", "a", "a"),
            pages = HtmlPageSelectors("#reader img"),
        )
}
