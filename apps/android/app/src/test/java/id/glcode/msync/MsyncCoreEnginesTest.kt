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
    fun `VaultCrypto hashes PINs and round-trips MSE2 AES-256-GCM envelopes with tamper rejection`() {
        val hash = VaultCrypto.hashPin("2580")
        VaultCrypto.verifyPin("2580", hash).shouldBeTrue()
        VaultCrypto.verifyPin("0000", hash).shouldBeFalse()

        val plain = "hello-msync-v1-sync".toByteArray(Charsets.UTF_8)
        val env = VaultCrypto.encryptMse2("vault-secret", plain)
        env.copyOfRange(0, 4).toString(Charsets.US_ASCII) shouldBe "MSE2"
        VaultCrypto.decryptMse2("vault-secret", env) shouldBe plain

        val tampered = env.copyOf().apply { this[lastIndex] = (this[lastIndex].toInt() xor 0xFF).toByte() }
        shouldThrow<Exception> {
            VaultCrypto.decryptMse2("vault-secret", tampered)
        }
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
