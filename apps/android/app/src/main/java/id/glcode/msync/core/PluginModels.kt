package id.glcode.msync.core

import androidx.compose.runtime.Immutable
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonClassDiscriminator

const val PLUGIN_ABI_VERSION = 1
const val REPO_SCHEMA_VERSION = 1
const val DEFAULT_PROFILE_ID = "default"

@Immutable
@Serializable
data class SourcePluginManifest(
    val pluginId: String,
    val name: String,
    val lang: String,
    val version: String,
    val abiVersion: Int = PLUGIN_ABI_VERSION,
    val isNsfw: Boolean = false,
    val allowedHosts: List<String>,
    val maxRequestsPerMinute: Int = 30,
)

@Immutable
@Serializable
enum class SourcePluginKind {
    @SerialName("declarative_json")
    DECLARATIVE_JSON,

    @SerialName("declarative_html")
    DECLARATIVE_HTML,

    @SerialName("wasm_sandbox")
    WASM_SANDBOX,
}

@Immutable
@Serializable
data class PluginRepoEntry(
    val manifest: SourcePluginManifest,
    val kind: SourcePluginKind,
    val pluginUrl: String,
    val sha256Hex: String,
)

@Immutable
@Serializable
data class PluginRepoIndex(
    val schemaVersion: Int = REPO_SCHEMA_VERSION,
    val repoId: String,
    val name: String,
    val website: String? = null,
    val signingKeyHex: String,
    val updatedAtMs: Long,
    val plugins: List<PluginRepoEntry> = emptyList(),
)

@Immutable
@Serializable
data class SignedPluginRepoIndex(
    val payloadJson: String,
    val signatureHex: String,
)

@Immutable
@Serializable
data class VerifiedPluginRepo(
    val repoId: String,
    val name: String,
    val website: String? = null,
    val signingKeyHex: String,
    val updatedAtMs: Long,
    val plugins: List<PluginRepoEntry>,
)

@Immutable
@Serializable
data class HtmlSearchSelectors(
    val item: String,
    val title: String,
    val url: String,
    val author: String? = null,
    val cover: String? = null,
    val coverAttr: String? = null,
    val tags: String? = null,
    val nextPage: String? = null,
)

@Immutable
@Serializable
data class HtmlChapterSelectors(
    val item: String,
    val name: String,
    val url: String,
    val scanlator: String? = null,
)

@Immutable
@Serializable
data class HtmlPageSelectors(
    val image: String,
    val imageAttr: String? = null,
)

@Immutable
@Serializable
@JsonClassDiscriminator("kind")
sealed interface PluginBundle {
    val manifest: SourcePluginManifest

    @Immutable
    @Serializable
    @SerialName("declarative_json")
    data class DeclarativeJson(
        override val manifest: SourcePluginManifest,
        val searchUrlTemplate: String,
        val chaptersUrlTemplate: String,
        val pagesUrlTemplate: String,
    ) : PluginBundle

    @Immutable
    @Serializable
    @SerialName("declarative_html")
    data class DeclarativeHtml(
        override val manifest: SourcePluginManifest,
        val baseUrl: String,
        val searchUrlTemplate: String,
        val chaptersUrlTemplate: String? = null,
        val pagesUrlTemplate: String? = null,
        val search: HtmlSearchSelectors,
        val chapters: HtmlChapterSelectors,
        val pages: HtmlPageSelectors,
        val headers: Map<String, String> = emptyMap(),
    ) : PluginBundle

    @Immutable
    @Serializable
    @SerialName("wasm_sandbox")
    data class WasmSandbox(
        override val manifest: SourcePluginManifest,
        val wasmBase64: String,
        val maxFuel: Long = 5_000_000L,
        val maxMemoryPages: Int = 64,
    ) : PluginBundle
}

@Immutable
@Serializable
data class SearchItem(
    val id: String,
    val url: String,
    val title: String,
    val author: String? = null,
    val thumbnailUrl: String? = null,
    val canonicalTags: List<String> = emptyList(),
)

@Immutable
@Serializable
data class SearchPage(
    val hasNextPage: Boolean = false,
    val items: List<SearchItem> = emptyList(),
)

@Immutable
@Serializable
data class ChapterItem(
    val id: String,
    val url: String,
    val name: String,
    val chapterNumber: Double? = null,
    val scanlator: String? = null,
)

@Immutable
@Serializable
data class PageList(
    val chapterId: String,
    val pageUrls: List<String> = emptyList(),
)

@Immutable
@Serializable
data class SavedRepo(
    val indexUrl: String,
    val repoId: String,
    val name: String,
    val website: String? = null,
    val signingKeyHex: String,
    val updatedAtMs: Long,
    val plugins: List<PluginRepoEntry> = emptyList(),
)

@Immutable
@Serializable
data class InstalledPlugin(
    val manifest: SourcePluginManifest,
    val kind: SourcePluginKind,
    val sha256Hex: String,
    val bundle: PluginBundle,
    val installedAtMs: Long,
)

@Immutable
@Serializable
data class LibraryWork(
    val workId: String,
    val title: String,
    val author: String? = null,
    val coverUrl: String? = null,
    val tags: List<String> = emptyList(),
    val pluginId: String? = null,
    val mangaId: String? = null,
    val updatedAtMs: Long = 0L,
)

@Immutable
@Serializable
data class ProfileConfig(
    val profileId: String,
    val displayName: String,
    val isHidden: Boolean = false,
    val allowNsfw: Boolean = false,
    val flagSecure: Boolean = false,
    val e2eEncryptedSync: Boolean = false,
    val pinHash: String? = null,
) {
    fun syncDevicesPrefix(): String =
        if (profileId == DEFAULT_PROFILE_ID) "devices" else "profiles/$profileId/devices"
}

@Immutable
@Serializable
data class ProfileRegistry(
    val profiles: List<ProfileConfig> = listOf(
        ProfileConfig(profileId = DEFAULT_PROFILE_ID, displayName = "Main"),
    ),
)

@Immutable
@Serializable
enum class SyncBackend {
    WEBDAV,
    S3,
}

@Immutable
@Serializable
data class ChapterProgressState(
    val chapterKey: String,
    val workId: String,
    val chapterUrl: String = "",
    val chapterName: String = "",
    val chapterNumber: Double? = null,
    val lastPageRead: Int = 0,
    val totalPages: Int = 0,
    val read: Boolean = false,
    val updatedAtMs: Long = 0L,
)

@Immutable
@Serializable
data class SyncConfig(
    val backend: SyncBackend = SyncBackend.WEBDAV,
    val webDavBaseUrl: String = "",
    val s3Region: String = "auto",
    val username: String = "",
    val password: String = "",
    val e2ePassphrase: String = "",
    val headSeq: Long = 0L,
)

@Immutable
@Serializable
data class ProfileDataSnapshot(
    val library: List<LibraryWork> = emptyList(),
    val repos: List<SavedRepo> = emptyList(),
    val installedPlugins: List<InstalledPlugin> = emptyList(),
    val syncConfig: SyncConfig = SyncConfig(),
    val chapterProgress: Map<String, ChapterProgressState> = emptyMap(),
)
