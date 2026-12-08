package id.glcode.msync

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import id.glcode.msync.core.CbzPageEntry
import id.glcode.msync.core.CbzReaderEngine
import id.glcode.msync.core.ChapterItem
import id.glcode.msync.core.ChapterProgressState
import id.glcode.msync.core.DEFAULT_PROFILE_ID
import id.glcode.msync.core.InstalledPlugin
import id.glcode.msync.core.LibraryWork
import id.glcode.msync.core.PluginBundle
import id.glcode.msync.core.PluginEngine
import id.glcode.msync.core.ProfileConfig
import id.glcode.msync.core.ProfileDataSnapshot
import id.glcode.msync.core.ProfileRegistry
import id.glcode.msync.core.SearchItem
import id.glcode.msync.core.SourcePluginKind
import id.glcode.msync.core.SyncBackend
import id.glcode.msync.core.SyncConfig
import id.glcode.msync.core.TachibkEngine
import id.glcode.msync.core.VaultCrypto
import id.glcode.msync.core.WebDavSyncV1Client
import id.glcode.msync.data.MsyncAppStore
import id.glcode.msync.ui.MsyncTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.Request
import java.util.UUID

private enum class MainTab { LIBRARY, READER, SOURCES, VAULT }

@Immutable
private sealed interface ReaderSource {
    data object Empty : ReaderSource
    data class LocalCbz(
        val chapterKey: String,
        val workId: String,
        val title: String,
        val pages: List<CbzPageEntry>,
    ) : ReaderSource
    data class OnlineChapter(
        val chapterKey: String,
        val workId: String,
        val seriesTitle: String,
        val chapterName: String,
        val chapterUrl: String,
        val chapterNumber: Double?,
        val title: String,
        val pageUrls: List<String>,
        val headers: Map<String, String>,
    ) : ReaderSource
}

class MainActivity : ComponentActivity() {

    private var onBackgroundLock: (() -> Unit)? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = MsyncAppStore(applicationContext)
        setContent {
            MsyncTheme {
                MsyncAppRoot(
                    store = store,
                    onFlagSecureChanged = { secure ->
                        if (secure) {
                            window.setFlags(
                                WindowManager.LayoutParams.FLAG_SECURE,
                                WindowManager.LayoutParams.FLAG_SECURE,
                            )
                        } else {
                            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                        }
                    },
                    registerBackgroundLock = { callback -> onBackgroundLock = callback },
                )
            }
        }
    }

    override fun onStop() {
        super.onStop()
        onBackgroundLock?.invoke()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MsyncAppRoot(
    store: MsyncAppStore,
    onFlagSecureChanged: (Boolean) -> Unit,
    registerBackgroundLock: (() -> Unit) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val deviceId = remember { store.getOrCreateDeviceId() }

    var activeTab by remember { mutableStateOf(MainTab.LIBRARY) }
    var registry by remember { mutableStateOf(store.loadRegistry()) }
    var activeProfileId by remember { mutableStateOf(DEFAULT_PROFILE_ID) }
    var profileData by remember { mutableStateOf(store.loadProfileData(DEFAULT_PROFILE_ID)) }
    var readerSource by remember { mutableStateOf<ReaderSource>(ReaderSource.Empty) }
    var statusMessage by remember { mutableStateOf<String?>(null) }

    val activeProfile = remember(registry, activeProfileId) {
        registry.profiles.firstOrNull { it.profileId == activeProfileId }
            ?: registry.profiles.first()
    }

    fun switchProfile(targetId: String) {
        activeProfileId = targetId
        profileData = store.loadProfileData(targetId)
        readerSource = ReaderSource.Empty
    }

    fun updateProfileData(transform: (ProfileDataSnapshot) -> ProfileDataSnapshot) {
        val next = transform(profileData)
        profileData = next
        store.saveProfileData(activeProfile.profileId, next)
    }

    LaunchedEffect(activeProfile.flagSecure) {
        onFlagSecureChanged(activeProfile.flagSecure)
    }

    LaunchedEffect(activeProfile.profileId, activeProfile.pinHash, activeProfile.isHidden) {
        registerBackgroundLock {
            if (activeProfile.profileId != DEFAULT_PROFILE_ID &&
                (activeProfile.pinHash != null || activeProfile.isHidden)
            ) {
                switchProfile(DEFAULT_PROFILE_ID)
            }
        }
    }

    var chaptersModalWork by remember { mutableStateOf<LibraryWork?>(null) }
    var chaptersModalItems by remember { mutableStateOf<List<ChapterItem>>(emptyList()) }
    var chaptersLoading by remember { mutableStateOf(false) }

    fun openChaptersForWork(work: LibraryWork) {
        val pluginId = work.pluginId ?: return
        val plugin = profileData.installedPlugins.firstOrNull {
            it.manifest.pluginId == pluginId && (activeProfile.allowNsfw || !it.manifest.isNsfw)
        }
        if (plugin == null) {
            Toast.makeText(context, "Plugin '$pluginId' is not installed in this profile.", Toast.LENGTH_SHORT).show()
            return
        }
        chaptersModalWork = work
        chaptersModalItems = emptyList()
        chaptersLoading = true
        scope.launch {
            try {
                val list = withContext(Dispatchers.IO) {
                    withTimeout(30_000L) {
                        PluginEngine.chapters(
                            bundle = plugin.bundle,
                            mangaIdOrUrl = work.mangaId ?: work.workId,
                            allowNsfw = activeProfile.allowNsfw,
                        )
                    }
                }
                chaptersModalItems = list
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                statusMessage = e.message ?: e::class.simpleName
                Toast.makeText(context, "Chapters error: ${e.message}", Toast.LENGTH_LONG).show()
            } finally {
                chaptersLoading = false
            }
        }
    }

    fun streamPluginChapter(work: LibraryWork, chapter: ChapterItem) {
        val pluginId = work.pluginId ?: return
        val plugin = profileData.installedPlugins.firstOrNull {
            it.manifest.pluginId == pluginId && (activeProfile.allowNsfw || !it.manifest.isNsfw)
        } ?: return
        chaptersModalWork = null
        scope.launch {
            try {
                val pages = withContext(Dispatchers.IO) {
                    withTimeout(30_000L) {
                        PluginEngine.pages(
                            bundle = plugin.bundle,
                            chapterIdOrUrl = chapter.id,
                            allowNsfw = activeProfile.allowNsfw,
                        )
                    }
                }
                val headers = (plugin.bundle as? PluginBundle.DeclarativeHtml)?.headers.orEmpty()
                val chapterUrl = chapter.url.ifBlank { chapter.id }
                readerSource = ReaderSource.OnlineChapter(
                    chapterKey = "${work.workId}|$chapterUrl",
                    workId = work.workId,
                    seriesTitle = work.title,
                    chapterName = chapter.name,
                    chapterUrl = chapterUrl,
                    chapterNumber = chapter.chapterNumber,
                    title = "${work.title} — ${chapter.name}",
                    pageUrls = pages.pageUrls,
                    headers = headers,
                )
                activeTab = MainTab.READER
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Toast.makeText(context, "Pages error: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(stringResource(R.string.app_name))
                        Text(
                            text = "${activeProfile.displayName} · ${activeProfile.syncDevicesPrefix()}/",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                actions = {
                    if (activeProfile.profileId != DEFAULT_PROFILE_ID) {
                        TextButton(onClick = { switchProfile(DEFAULT_PROFILE_ID) }) {
                            Text(stringResource(R.string.vault_lock_now))
                        }
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = activeTab == MainTab.LIBRARY,
                    onClick = { activeTab = MainTab.LIBRARY },
                    icon = { Text("📚") },
                    label = { Text(stringResource(R.string.tab_library)) },
                )
                NavigationBarItem(
                    selected = activeTab == MainTab.READER,
                    onClick = { activeTab = MainTab.READER },
                    icon = { Text("📖") },
                    label = { Text(stringResource(R.string.tab_reader)) },
                )
                NavigationBarItem(
                    selected = activeTab == MainTab.SOURCES,
                    onClick = { activeTab = MainTab.SOURCES },
                    icon = { Text("🌐") },
                    label = { Text(stringResource(R.string.tab_sources)) },
                )
                NavigationBarItem(
                    selected = activeTab == MainTab.VAULT,
                    onClick = { activeTab = MainTab.VAULT },
                    icon = { Text("🔒") },
                    label = { Text(stringResource(R.string.tab_vault)) },
                )
            }
        },
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            when (activeTab) {
                MainTab.LIBRARY -> LibraryScreen(
                    works = profileData.library,
                    onOpenChapters = ::openChaptersForWork,
                    onRemoveWork = { workId ->
                        updateProfileData { it.copy(library = it.library.filterNot { w -> w.workId == workId }) }
                    },
                )
                MainTab.READER -> ReaderScreen(
                    readerSource = readerSource,
                    chapterProgress = profileData.chapterProgress,
                    onOpenLocalCbz = { loaded ->
                        readerSource = loaded
                    },
                    onSaveProgress = { progress ->
                        updateProfileData { snap ->
                            snap.copy(
                                chapterProgress = snap.chapterProgress + (progress.chapterKey to progress),
                            )
                        }
                    },
                )
                MainTab.SOURCES -> SourcesScreen(
                    activeProfile = activeProfile,
                    data = profileData,
                    onUpdateData = ::updateProfileData,
                    onOpenChapters = ::openChaptersForWork,
                    onAddLibrary = { work ->
                        updateProfileData { snap ->
                            val exists = snap.library.any {
                                it.pluginId == work.pluginId && it.mangaId == work.mangaId
                            }
                            if (exists) snap else snap.copy(library = listOf(work) + snap.library)
                        }
                        Toast.makeText(context, "Added \"${work.title}\"", Toast.LENGTH_SHORT).show()
                    },
                )
                MainTab.VAULT -> VaultAndSyncScreen(
                    registry = registry,
                    activeProfile = activeProfile,
                    profileData = profileData,
                    deviceId = deviceId,
                    onSaveRegistry = { nextReg ->
                        registry = nextReg
                        store.saveRegistry(nextReg)
                    },
                    onSwitchProfile = ::switchProfile,
                    onSaveSyncConfig = { nextCfg ->
                        updateProfileData { it.copy(syncConfig = nextCfg) }
                    },
                    onUpdateProfileData = ::updateProfileData,
                )
            }
        }
    }

    val modalWork = chaptersModalWork
    if (modalWork != null) {
        AlertDialog(
            onDismissRequest = { chaptersModalWork = null },
            title = { Text(modalWork.title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
            text = {
                if (chaptersLoading) {
                    Box(modifier = Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                } else if (chaptersModalItems.isEmpty()) {
                    Text(statusMessage ?: "No chapters returned.")
                } else {
                    LazyColumn(
                        modifier = Modifier.height(320.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(chaptersModalItems, key = { it.id }) { ch ->
                            Card(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { streamPluginChapter(modalWork, ch) },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(ch.name, style = MaterialTheme.typography.bodyMedium)
                                        if (!ch.scanlator.isNullOrBlank()) {
                                            Text(
                                                ch.scanlator,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            )
                                        }
                                    }
                                    TextButton(onClick = { streamPluginChapter(modalWork, ch) }) {
                                        Text(stringResource(R.string.action_read))
                                    }
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { chaptersModalWork = null }) {
                    Text(stringResource(R.string.action_close))
                }
            },
        )
    }
}

@Composable
private fun LibraryScreen(
    works: List<LibraryWork>,
    onOpenChapters: (LibraryWork) -> Unit,
    onRemoveWork: (String) -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val filtered = remember(works, query) {
        val q = query.trim().lowercase()
        if (q.isEmpty()) {
            works
        } else {
            works.filter { w ->
                w.title.lowercase().contains(q) ||
                    (w.author?.lowercase()?.contains(q) == true) ||
                    w.tags.any { it.lowercase().contains(q) }
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            label = { Text(stringResource(R.string.library_search_hint)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        if (filtered.isEmpty()) {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(stringResource(R.string.library_empty_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        stringResource(R.string.library_empty_body),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                items(filtered, key = { it.workId }) { work ->
                    Card(modifier = Modifier.fillMaxWidth()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(work.title, style = MaterialTheme.typography.titleMedium)
                                if (!work.author.isNullOrBlank()) {
                                    Text(
                                        work.author,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (work.tags.isNotEmpty()) {
                                    Text(
                                        work.tags.take(4).joinToString(" · "),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.primary,
                                    )
                                }
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (!work.pluginId.isNullOrBlank()) {
                                    Button(onClick = { onOpenChapters(work) }) {
                                        Text(stringResource(R.string.action_chapters))
                                    }
                                }
                                TextButton(onClick = { onRemoveWork(work.workId) }) {
                                    Text(stringResource(R.string.action_remove))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReaderScreen(
    readerSource: ReaderSource,
    chapterProgress: Map<String, ChapterProgressState>,
    onOpenLocalCbz: (ReaderSource.LocalCbz) -> Unit,
    onSaveProgress: (ChapterProgressState) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var webtoonMode by remember { mutableStateOf(true) }
    var showControls by remember { mutableStateOf(true) }
    var dimAlpha by remember { mutableFloatStateOf(0f) }
    var savingCbz by remember { mutableStateOf(false) }

    val currentKey = when (readerSource) {
        ReaderSource.Empty -> ""
        is ReaderSource.LocalCbz -> readerSource.chapterKey
        is ReaderSource.OnlineChapter -> readerSource.chapterKey
    }
    val totalPages = when (readerSource) {
        ReaderSource.Empty -> 0
        is ReaderSource.LocalCbz -> readerSource.pages.size
        is ReaderSource.OnlineChapter -> readerSource.pageUrls.size
    }
    val initialResumePage = remember(currentKey, totalPages) {
        val saved = chapterProgress[currentKey]?.lastPageRead ?: 0
        if (totalPages > 0) saved.coerceIn(0, totalPages - 1) else 0
    }
    var pageIndex by remember(currentKey) { mutableIntStateOf(initialResumePage) }
    var zoomScale by remember(currentKey, pageIndex) { mutableFloatStateOf(1f) }
    var zoomOffset by remember(currentKey, pageIndex) { mutableStateOf(Offset.Zero) }

    fun persistPage(idx: Int) {
        if (totalPages <= 0) return
        val clamped = idx.coerceIn(0, totalPages - 1)
        val isRead = clamped >= totalPages - 1
        val now = System.currentTimeMillis()
        when (readerSource) {
            ReaderSource.Empty -> Unit
            is ReaderSource.LocalCbz -> onSaveProgress(
                ChapterProgressState(
                    chapterKey = readerSource.chapterKey,
                    workId = readerSource.workId,
                    chapterUrl = readerSource.chapterKey,
                    chapterName = readerSource.title,
                    lastPageRead = clamped,
                    totalPages = totalPages,
                    read = isRead,
                    updatedAtMs = now,
                ),
            )
            is ReaderSource.OnlineChapter -> onSaveProgress(
                ChapterProgressState(
                    chapterKey = readerSource.chapterKey,
                    workId = readerSource.workId,
                    chapterUrl = readerSource.chapterUrl,
                    chapterName = readerSource.chapterName,
                    chapterNumber = readerSource.chapterNumber,
                    lastPageRead = clamped,
                    totalPages = totalPages,
                    read = isRead,
                    updatedAtMs = now,
                ),
            )
        }
    }

    LaunchedEffect(currentKey, pageIndex, webtoonMode) {
        if (!webtoonMode && totalPages > 0) {
            persistPage(pageIndex)
        }
    }

    val openCbzLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val loaded = withContext(Dispatchers.IO) {
                    context.contentResolver.openInputStream(uri)?.use { stream ->
                        CbzReaderEngine.readCbz(stream, uri.lastPathSegment ?: "Chapter.cbz")
                    } ?: error("Cannot open selected archive")
                }
                if (loaded.pages.isEmpty()) {
                    Toast.makeText(context, "Archive contains 0 image pages", Toast.LENGTH_SHORT).show()
                } else {
                    val key = "local_cbz|${loaded.title}"
                    onOpenLocalCbz(
                        ReaderSource.LocalCbz(
                            chapterKey = key,
                            workId = "local_${loaded.title.lowercase().replace(Regex("[^a-z0-9]+"), "_").take(24)}",
                            title = loaded.title,
                            pages = loaded.pages,
                        ),
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Toast.makeText(context, "CBZ error: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    val saveCbzLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/zip"),
    ) { uri ->
        val online = readerSource as? ReaderSource.OnlineChapter ?: return@rememberLauncherForActivityResult
        if (uri == null) return@rememberLauncherForActivityResult
        savingCbz = true
        scope.launch {
            try {
                val count = withContext(Dispatchers.IO) {
                    withTimeout(120_000L) {
                        val downloaded = online.pageUrls.mapIndexed { idx, rawUrl ->
                            require(rawUrl.startsWith("https://")) { "Only HTTPS page URLs are supported" }
                            val req = Request.Builder().url(rawUrl).get().apply {
                                online.headers.forEach { (k, v) -> header(k, v) }
                            }.build()
                            val bytes = PluginEngine.defaultHttpClient.newCall(req).execute().use { resp ->
                                if (!resp.isSuccessful) error("Page ${idx + 1} HTTP ${resp.code}")
                                resp.body?.bytes() ?: error("Empty page ${idx + 1}")
                            }
                            val ext = rawUrl.substringBefore('?').substringAfterLast('.', "jpg").lowercase()
                            CbzPageEntry(name = "${(idx + 1).toString().padStart(4, '0')}.$ext", bytes = bytes)
                        }
                        context.contentResolver.openOutputStream(uri)?.use { out ->
                            CbzReaderEngine.packCbz(
                                seriesTitle = online.seriesTitle,
                                chapterTitle = online.chapterName,
                                pages = downloaded,
                                output = out,
                            )
                        } ?: error("Cannot write destination .cbz file")
                        downloaded.size
                    }
                }
                Toast.makeText(context, "Saved $count pages to .cbz", Toast.LENGTH_SHORT).show()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Toast.makeText(context, "Save .cbz failed: ${e.message}", Toast.LENGTH_LONG).show()
            } finally {
                savingCbz = false
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        if (showControls || readerSource == ReaderSource.Empty) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = { openCbzLauncher.launch(arrayOf("application/zip", "application/x-cbz", "*/*")) }) {
                        Text(stringResource(R.string.reader_open_cbz))
                    }
                    if (readerSource is ReaderSource.OnlineChapter && readerSource.pageUrls.isNotEmpty()) {
                        OutlinedButton(
                            enabled = !savingCbz,
                            onClick = {
                                val safeName = "${readerSource.seriesTitle} - ${readerSource.chapterName}"
                                    .replace(Regex("""[^a-zA-Z0-9._ -]"""), "_")
                                    .take(64)
                                saveCbzLauncher.launch("$safeName.cbz")
                            },
                        ) {
                            Text(if (savingCbz) "…" else stringResource(R.string.reader_save_cbz))
                        }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = webtoonMode,
                        onClick = { webtoonMode = true },
                        label = { Text(stringResource(R.string.reader_mode_webtoon)) },
                    )
                    FilterChip(
                        selected = !webtoonMode,
                        onClick = { webtoonMode = false },
                        label = { Text(stringResource(R.string.reader_mode_paged)) },
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("Dim", style = MaterialTheme.typography.labelMedium)
                Slider(
                    value = dimAlpha,
                    onValueChange = { dimAlpha = it },
                    valueRange = 0f..0.7f,
                    modifier = Modifier.weight(1f),
                )
                Text("${(dimAlpha * 100).toInt()}%", style = MaterialTheme.typography.labelMedium)
            }
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when (readerSource) {
                ReaderSource.Empty -> {
                    Card(modifier = Modifier.padding(16.dp).fillMaxWidth()) {
                        Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(stringResource(R.string.reader_empty_title), style = MaterialTheme.typography.titleMedium)
                            Text(
                                stringResource(R.string.reader_empty_body),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
                is ReaderSource.LocalCbz -> {
                    if (webtoonMode) {
                        val listState = rememberLazyListState(initialFirstVisibleItemIndex = initialResumePage)
                        LaunchedEffect(listState, currentKey) {
                            snapshotFlow { listState.firstVisibleItemIndex }
                                .distinctUntilChanged()
                                .collect { idx ->
                                    pageIndex = idx
                                    persistPage(idx)
                                }
                        }
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .pointerInput(currentKey) {
                                    detectTapGestures(onTap = { showControls = !showControls })
                                },
                        ) {
                            itemsIndexed(readerSource.pages, key = { idx, p -> "${idx}_${p.name}" }) { _, page ->
                                LocalCbzImage(page)
                            }
                        }
                    } else {
                        val safeIdx = pageIndex.coerceIn(0, readerSource.pages.lastIndex.coerceAtLeast(0))
                        Column(modifier = Modifier.fillMaxSize()) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .pointerInput(currentKey, safeIdx, zoomScale) {
                                        detectTransformGestures { _, pan, zoom, _ ->
                                            val nextScale = (zoomScale * zoom).coerceIn(1f, 3f)
                                            zoomScale = nextScale
                                            zoomOffset = if (nextScale > 1.05f) zoomOffset + pan else Offset.Zero
                                        }
                                    }
                                    .pointerInput(currentKey, safeIdx, readerSource.pages.size) {
                                        detectTapGestures(
                                            onDoubleTap = {
                                                zoomScale = if (zoomScale > 1.1f) 1f else 2.2f
                                                zoomOffset = Offset.Zero
                                            },
                                            onTap = { tap ->
                                                val w = size.width.toFloat().coerceAtLeast(1f)
                                                when {
                                                    tap.x < w * 0.30f -> if (safeIdx > 0) pageIndex = safeIdx - 1
                                                    tap.x > w * 0.70f -> if (safeIdx < readerSource.pages.lastIndex) pageIndex = safeIdx + 1
                                                    else -> showControls = !showControls
                                                }
                                            },
                                        )
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Box(
                                    modifier = Modifier.graphicsLayer(
                                        scaleX = zoomScale,
                                        scaleY = zoomScale,
                                        translationX = zoomOffset.x,
                                        translationY = zoomOffset.y,
                                    ),
                                ) {
                                    LocalCbzImage(readerSource.pages[safeIdx])
                                }
                            }
                            if (showControls) {
                                PagedNavFooter(
                                    index = safeIdx,
                                    total = readerSource.pages.size,
                                    onPrev = { if (safeIdx > 0) pageIndex = safeIdx - 1 },
                                    onNext = { if (safeIdx < readerSource.pages.lastIndex) pageIndex = safeIdx + 1 },
                                )
                            }
                        }
                    }
                }
                is ReaderSource.OnlineChapter -> {
                    val networkHeaders = remember(readerSource.headers) {
                        NetworkHeaders.Builder().apply {
                            readerSource.headers.forEach { (k, v) -> set(k, v) }
                        }.build()
                    }
                    if (webtoonMode) {
                        val listState = rememberLazyListState(initialFirstVisibleItemIndex = initialResumePage)
                        LaunchedEffect(listState, currentKey) {
                            snapshotFlow { listState.firstVisibleItemIndex }
                                .distinctUntilChanged()
                                .collect { idx ->
                                    pageIndex = idx
                                    persistPage(idx)
                                }
                        }
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .fillMaxSize()
                                .pointerInput(currentKey) {
                                    detectTapGestures(onTap = { showControls = !showControls })
                                },
                        ) {
                            itemsIndexed(readerSource.pageUrls, key = { idx, u -> "${idx}_$u" }) { _, url ->
                                AsyncImage(
                                    model = ImageRequest.Builder(context)
                                        .data(url)
                                        .httpHeaders(networkHeaders)
                                        .build(),
                                    contentDescription = null,
                                    contentScale = ContentScale.FillWidth,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    } else {
                        val safeIdx = pageIndex.coerceIn(0, readerSource.pageUrls.lastIndex.coerceAtLeast(0))
                        Column(modifier = Modifier.fillMaxSize()) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .pointerInput(currentKey, safeIdx, zoomScale) {
                                        detectTransformGestures { _, pan, zoom, _ ->
                                            val nextScale = (zoomScale * zoom).coerceIn(1f, 3f)
                                            zoomScale = nextScale
                                            zoomOffset = if (nextScale > 1.05f) zoomOffset + pan else Offset.Zero
                                        }
                                    }
                                    .pointerInput(currentKey, safeIdx, readerSource.pageUrls.size) {
                                        detectTapGestures(
                                            onDoubleTap = {
                                                zoomScale = if (zoomScale > 1.1f) 1f else 2.2f
                                                zoomOffset = Offset.Zero
                                            },
                                            onTap = { tap ->
                                                val w = size.width.toFloat().coerceAtLeast(1f)
                                                when {
                                                    tap.x < w * 0.30f -> if (safeIdx > 0) pageIndex = safeIdx - 1
                                                    tap.x > w * 0.70f -> if (safeIdx < readerSource.pageUrls.lastIndex) pageIndex = safeIdx + 1
                                                    else -> showControls = !showControls
                                                }
                                            },
                                        )
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                AsyncImage(
                                    model = ImageRequest.Builder(context)
                                        .data(readerSource.pageUrls[safeIdx])
                                        .httpHeaders(networkHeaders)
                                        .build(),
                                    contentDescription = null,
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .graphicsLayer(
                                            scaleX = zoomScale,
                                            scaleY = zoomScale,
                                            translationX = zoomOffset.x,
                                            translationY = zoomOffset.y,
                                        ),
                                )
                            }
                            if (showControls) {
                                PagedNavFooter(
                                    index = safeIdx,
                                    total = readerSource.pageUrls.size,
                                    onPrev = { if (safeIdx > 0) pageIndex = safeIdx - 1 },
                                    onNext = { if (safeIdx < readerSource.pageUrls.lastIndex) pageIndex = safeIdx + 1 },
                                )
                            }
                        }
                    }
                }
            }

            if (dimAlpha > 0.01f) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = dimAlpha)),
                )
            }
        }
    }
}

@Composable
private fun LocalCbzImage(page: CbzPageEntry) {
    val bmp = remember(page.name) {
        BitmapFactory.decodeByteArray(page.bytes, 0, page.bytes.size)?.asImageBitmap()
    }
    if (bmp != null) {
        Image(
            bitmap = bmp,
            contentDescription = page.name,
            contentScale = ContentScale.FillWidth,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun PagedNavFooter(index: Int, total: Int, onPrev: () -> Unit, onNext: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(12.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        OutlinedButton(onClick = onPrev, enabled = index > 0) { Text("Prev") }
        Text("${index + 1} / $total", style = MaterialTheme.typography.labelLarge)
        OutlinedButton(onClick = onNext, enabled = index < total - 1) { Text("Next") }
    }
}

@Composable
private fun SourcesScreen(
    activeProfile: ProfileConfig,
    data: ProfileDataSnapshot,
    onUpdateData: ((ProfileDataSnapshot) -> ProfileDataSnapshot) -> Unit,
    onOpenChapters: (LibraryWork) -> Unit,
    onAddLibrary: (LibraryWork) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var showAddRepoDialog by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    val visiblePlugins = remember(data.installedPlugins, activeProfile.allowNsfw) {
        data.installedPlugins.filter { activeProfile.allowNsfw || !it.manifest.isNsfw }
    }
    var selectedPluginId by remember(visiblePlugins) {
        mutableStateOf(visiblePlugins.firstOrNull()?.manifest?.pluginId.orEmpty())
    }
    var searchQuery by remember { mutableStateOf("") }
    var searchResults by remember { mutableStateOf<List<SearchItem>>(emptyList()) }

    val importBundleLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val raw = withContext(Dispatchers.IO) {
                    context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }
                        ?: error("Could not read selected file")
                }
                val verified = PluginEngine.verifyPluginBundleJson(raw, null)
                if (verified.manifest.isNsfw && !activeProfile.allowNsfw) {
                    error("NSFW plugin blocked by active profile policy")
                }
                val installed = InstalledPlugin(
                    manifest = verified.manifest,
                    kind = verified.kind,
                    sha256Hex = verified.sha256Hex,
                    bundle = verified.bundle,
                    installedAtMs = System.currentTimeMillis(),
                )
                onUpdateData { snap ->
                    snap.copy(
                        installedPlugins = listOf(installed) +
                            snap.installedPlugins.filterNot { it.manifest.pluginId == installed.manifest.pluginId },
                    )
                }
                selectedPluginId = installed.manifest.pluginId
                errorMsg = null
                Toast.makeText(context, "Imported ${installed.manifest.name}", Toast.LENGTH_SHORT).show()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                errorMsg = e.message ?: e::class.simpleName
            }
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "sources_header") {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.sources_header_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        stringResource(R.string.sources_header_body),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { showAddRepoDialog = true }, enabled = !busy) {
                            Text(stringResource(R.string.sources_add_repo))
                        }
                        OutlinedButton(
                            onClick = { importBundleLauncher.launch(arrayOf("application/json", "*/*")) },
                            enabled = !busy,
                        ) {
                            Text(stringResource(R.string.sources_import_bundle))
                        }
                    }
                    if (!errorMsg.isNullOrBlank()) {
                        Text(errorMsg.orEmpty(), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        items(data.repos, key = { "repo_${it.indexUrl}" }) { repo ->
            val visibleEntries = repo.plugins.filter { activeProfile.allowNsfw || !it.manifest.isNsfw }
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(repo.name, style = MaterialTheme.typography.titleSmall)
                            Text(
                                "Ed25519: ${repo.signingKeyHex.take(16)}…",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                        TextButton(onClick = {
                            onUpdateData { snap ->
                                snap.copy(repos = snap.repos.filterNot { it.indexUrl == repo.indexUrl })
                            }
                        }) {
                            Text(stringResource(R.string.action_remove))
                        }
                    }
                    HorizontalDivider()
                    for (entry in visibleEntries) {
                        val existing = visiblePlugins.firstOrNull { it.manifest.pluginId == entry.manifest.pluginId }
                        val upToDate = existing?.sha256Hex.equals(entry.sha256Hex, ignoreCase = true)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                val kindLabel = when (entry.kind) {
                                    SourcePluginKind.WASM_SANDBOX -> "WASM (Tier 3)"
                                    SourcePluginKind.DECLARATIVE_HTML -> "HTML"
                                    SourcePluginKind.DECLARATIVE_JSON -> "JSON"
                                }
                                Text("${entry.manifest.name} (${entry.manifest.lang.uppercase()})", style = MaterialTheme.typography.bodyMedium)
                                Text(
                                    "v${entry.manifest.version} · $kindLabel",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            OutlinedButton(
                                enabled = !busy,
                                onClick = {
                                    busy = true
                                    errorMsg = null
                                    scope.launch {
                                        try {
                                            val installed = withContext(Dispatchers.IO) {
                                                withTimeout(30_000L) {
                                                    PluginEngine.fetchAndVerifyBundle(entry, activeProfile.allowNsfw)
                                                }
                                            }
                                            onUpdateData { snap ->
                                                snap.copy(
                                                    installedPlugins = listOf(installed) +
                                                        snap.installedPlugins.filterNot {
                                                            it.manifest.pluginId == installed.manifest.pluginId
                                                        },
                                                )
                                            }
                                            selectedPluginId = installed.manifest.pluginId
                                            Toast.makeText(context, "Installed ${installed.manifest.name}", Toast.LENGTH_SHORT).show()
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: Exception) {
                                            errorMsg = e.message ?: e::class.simpleName
                                        } finally {
                                            busy = false
                                        }
                                    }
                                },
                            ) {
                                Text(stringResource(if (upToDate) R.string.action_installed else R.string.action_install))
                            }
                        }
                    }
                }
            }
        }

        if (visiblePlugins.isNotEmpty()) {
            item(key = "plugin_search") {
                Card(modifier = Modifier.fillMaxWidth()) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Installed Sandboxed Plugins (${visiblePlugins.size})", style = MaterialTheme.typography.titleSmall)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (p in visiblePlugins) {
                                FilterChip(
                                    selected = selectedPluginId == p.manifest.pluginId,
                                    onClick = { selectedPluginId = p.manifest.pluginId },
                                    label = { Text(p.manifest.name) },
                                )
                            }
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            OutlinedTextField(
                                value = searchQuery,
                                onValueChange = { searchQuery = it },
                                label = { Text(stringResource(R.string.sources_search_hint)) },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                            )
                            Button(
                                enabled = !busy && selectedPluginId.isNotBlank(),
                                onClick = {
                                    val plugin = visiblePlugins.firstOrNull { it.manifest.pluginId == selectedPluginId }
                                        ?: return@Button
                                    busy = true
                                    errorMsg = null
                                    scope.launch {
                                        try {
                                            val page = withContext(Dispatchers.IO) {
                                                withTimeout(30_000L) {
                                                    PluginEngine.search(
                                                        bundle = plugin.bundle,
                                                        query = searchQuery.trim(),
                                                        page = 1,
                                                        allowNsfw = activeProfile.allowNsfw,
                                                    )
                                                }
                                            }
                                            searchResults = page.items
                                        } catch (e: CancellationException) {
                                            throw e
                                        } catch (e: Exception) {
                                            errorMsg = e.message ?: e::class.simpleName
                                        } finally {
                                            busy = false
                                        }
                                    }
                                },
                            ) {
                                Text(stringResource(R.string.sources_search_action))
                            }
                        }
                    }
                }
            }
        }

        items(searchResults, key = { "res_${it.id}" }) { item ->
            Card(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(item.title, style = MaterialTheme.typography.titleSmall)
                        if (!item.author.isNullOrBlank()) {
                            Text(item.author, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        val work = LibraryWork(
                            workId = "msw_${UUID.randomUUID().toString().replace("-", "").take(12)}",
                            title = item.title,
                            author = item.author,
                            coverUrl = item.thumbnailUrl,
                            tags = item.canonicalTags,
                            pluginId = selectedPluginId,
                            mangaId = item.id,
                            updatedAtMs = System.currentTimeMillis(),
                        )
                        Button(onClick = { onOpenChapters(work) }) {
                            Text(stringResource(R.string.action_chapters))
                        }
                        OutlinedButton(onClick = { onAddLibrary(work) }) {
                            Text(stringResource(R.string.action_add_library))
                        }
                    }
                }
            }
        }
    }

    if (showAddRepoDialog) {
        var repoUrl by remember { mutableStateOf("") }
        var pinnedKey by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showAddRepoDialog = false },
            title = { Text(stringResource(R.string.sources_add_repo)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = repoUrl,
                        onValueChange = { repoUrl = it },
                        label = { Text("https://…/index.json") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = pinnedKey,
                        onValueChange = { pinnedKey = it },
                        label = { Text("Pinned Ed25519 Key Hex (optional)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = repoUrl.isNotBlank() && !busy,
                    onClick = {
                        showAddRepoDialog = false
                        busy = true
                        errorMsg = null
                        scope.launch {
                            try {
                                val saved = withContext(Dispatchers.IO) {
                                    withTimeout(30_000L) {
                                        PluginEngine.fetchAndVerifyRepo(
                                            indexUrl = repoUrl.trim(),
                                            expectedSigningKeyHex = pinnedKey.trim().ifBlank { null },
                                            allowNsfw = activeProfile.allowNsfw,
                                        )
                                    }
                                }
                                onUpdateData { snap ->
                                    snap.copy(
                                        repos = listOf(saved) + snap.repos.filterNot { it.indexUrl == saved.indexUrl },
                                    )
                                }
                                Toast.makeText(context, "Verified ${saved.name}", Toast.LENGTH_SHORT).show()
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                errorMsg = e.message ?: e::class.simpleName
                            } finally {
                                busy = false
                            }
                        }
                    },
                ) {
                    Text("Verify & Add")
                }
            },
            dismissButton = {
                TextButton(onClick = { showAddRepoDialog = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }
}

@Composable
private fun VaultAndSyncScreen(
    registry: ProfileRegistry,
    activeProfile: ProfileConfig,
    profileData: ProfileDataSnapshot,
    deviceId: String,
    onSaveRegistry: (ProfileRegistry) -> Unit,
    onSwitchProfile: (String) -> Unit,
    onSaveSyncConfig: (SyncConfig) -> Unit,
    onUpdateProfileData: ((ProfileDataSnapshot) -> ProfileDataSnapshot) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val syncConfig = profileData.syncConfig

    var showCreateProfile by remember { mutableStateOf(false) }
    var showPinUnlock by remember { mutableStateOf(false) }

    var backend by remember(activeProfile.profileId) { mutableStateOf(syncConfig.backend) }
    var webDavUrl by remember(activeProfile.profileId) { mutableStateOf(syncConfig.webDavBaseUrl) }
    var s3Region by remember(activeProfile.profileId) { mutableStateOf(syncConfig.s3Region.ifBlank { "auto" }) }
    var username by remember(activeProfile.profileId) { mutableStateOf(syncConfig.username) }
    var password by remember(activeProfile.profileId) { mutableStateOf(syncConfig.password) }
    var passphrase by remember(activeProfile.profileId) { mutableStateOf(syncConfig.e2ePassphrase) }
    var syncBusy by remember { mutableStateOf(false) }
    var syncOutput by remember { mutableStateOf<String?>(null) }
    var migrationOutput by remember { mutableStateOf<String?>(null) }

    fun currentConfig(): SyncConfig = syncConfig.copy(
        backend = backend,
        webDavBaseUrl = webDavUrl.trim(),
        s3Region = s3Region.trim().ifBlank { "auto" },
        username = username.trim(),
        password = password,
        e2ePassphrase = passphrase,
    )

    val importTachibkLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val imported = withContext(Dispatchers.IO) {
                    val bytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                        ?: error("Cannot read selected .tachibk file")
                    TachibkEngine.importTachibk(bytes)
                }
                onUpdateProfileData { snap -> TachibkEngine.mergeIntoProfile(snap, imported) }
                migrationOutput = "Imported ${imported.importedWorksCount} titles & ${imported.importedChaptersCount} chapter progress records."
                Toast.makeText(context, migrationOutput, Toast.LENGTH_SHORT).show()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                migrationOutput = "Import failed: ${e.message ?: e::class.simpleName}"
            }
        }
    }

    val exportTachibkLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/octet-stream"),
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val snap = profileData
                val byteCount = withContext(Dispatchers.IO) {
                    val bytes = TachibkEngine.exportTachibk(snap.library, snap.chapterProgress)
                    context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                        ?: error("Cannot write destination .tachibk file")
                    bytes.size
                }
                migrationOutput = "Exported ${snap.library.size} titles & ${snap.chapterProgress.size} chapters (${byteCount} B)."
                Toast.makeText(context, "Exported .tachibk backup", Toast.LENGTH_SHORT).show()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                migrationOutput = "Export failed: ${e.message ?: e::class.simpleName}"
            }
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item(key = "vault_profiles") {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.vault_profiles_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Active: ${activeProfile.displayName} (${activeProfile.profileId}) · NSFW: ${if (activeProfile.allowNsfw) "ALLOW" else "BLOCK"}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    for (p in registry.profiles.filterNot { it.isHidden }) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("${p.displayName} (${p.profileId})")
                            OutlinedButton(
                                onClick = {
                                    if (p.pinHash == null) onSwitchProfile(p.profileId) else showPinUnlock = true
                                },
                                enabled = p.profileId != activeProfile.profileId,
                            ) {
                                Text(if (p.profileId == activeProfile.profileId) "Active" else "Switch")
                            }
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { showCreateProfile = true }) {
                            Text(stringResource(R.string.vault_new_profile))
                        }
                        OutlinedButton(onClick = { showPinUnlock = true }) {
                            Text(stringResource(R.string.vault_pin_unlock))
                        }
                    }
                }
            }
        }

        item(key = "vault_sync") {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.vault_sync_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Namespace: ${activeProfile.syncDevicesPrefix()}/$deviceId · Seq #${syncConfig.headSeq} · ${profileData.chapterProgress.size} chapters tracked",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(
                            selected = backend == SyncBackend.WEBDAV,
                            onClick = { backend = SyncBackend.WEBDAV },
                            label = { Text(stringResource(R.string.vault_sync_webdav)) },
                        )
                        FilterChip(
                            selected = backend == SyncBackend.S3,
                            onClick = { backend = SyncBackend.S3 },
                            label = { Text(stringResource(R.string.vault_sync_s3)) },
                        )
                    }
                    OutlinedTextField(
                        value = webDavUrl,
                        onValueChange = { webDavUrl = it },
                        label = {
                            Text(
                                if (backend == SyncBackend.S3) {
                                    "S3 / R2 HTTPS Bucket URL (https://endpoint/bucket/msync)"
                                } else {
                                    "WebDAV HTTPS Base URL (Nextcloud / GLC Drive)"
                                },
                            )
                        },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (backend == SyncBackend.S3) {
                        OutlinedTextField(
                            value = s3Region,
                            onValueChange = { s3Region = it },
                            label = { Text("S3 Region (e.g. auto, us-east-1)") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    OutlinedTextField(
                        value = username,
                        onValueChange = { username = it },
                        label = { Text(if (backend == SyncBackend.S3) "Access Key ID" else "Username") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = password,
                        onValueChange = { password = it },
                        label = { Text(if (backend == SyncBackend.S3) "Secret Access Key" else "Password / App Token") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = passphrase,
                        onValueChange = { passphrase = it },
                        label = { Text("E2E MSE2 Passphrase (AES-256-GCM 120k)") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = {
                            onSaveSyncConfig(currentConfig())
                            Toast.makeText(context, "Sync config saved", Toast.LENGTH_SHORT).show()
                        }) {
                            Text(stringResource(R.string.vault_sync_save))
                        }
                        Button(
                            enabled = !syncBusy && webDavUrl.isNotBlank(),
                            onClick = {
                                val cfg = currentConfig()
                                onSaveSyncConfig(cfg)
                                syncBusy = true
                                syncOutput = null
                                scope.launch {
                                    try {
                                        val head = withContext(Dispatchers.IO) {
                                            withTimeout(30_000L) {
                                                WebDavSyncV1Client.push(
                                                    profile = activeProfile,
                                                    syncConfig = cfg,
                                                    deviceId = deviceId,
                                                    works = profileData.library,
                                                    chapterProgress = profileData.chapterProgress,
                                                )
                                            }
                                        }
                                        onSaveSyncConfig(cfg.copy(headSeq = head.effectiveSeq))
                                        syncOutput = "Pushed seq #${head.effectiveSeq} (${head.snapshotFile}, encrypted=${head.encrypted})"
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (e: Exception) {
                                        syncOutput = "Push failed: ${e.message ?: e::class.simpleName}"
                                    } finally {
                                        syncBusy = false
                                    }
                                }
                            },
                        ) {
                            Text(stringResource(R.string.vault_sync_push))
                        }
                    }
                    OutlinedButton(
                        enabled = !syncBusy && webDavUrl.isNotBlank(),
                        onClick = {
                            val cfg = currentConfig()
                            onSaveSyncConfig(cfg)
                            syncBusy = true
                            syncOutput = null
                            scope.launch {
                                try {
                                    val result = withContext(Dispatchers.IO) {
                                        withTimeout(45_000L) {
                                            WebDavSyncV1Client.pullAndMerge(
                                                profile = activeProfile,
                                                syncConfig = cfg,
                                                deviceId = deviceId,
                                                localSnapshot = profileData.copy(syncConfig = cfg),
                                            )
                                        }
                                    }
                                    onUpdateProfileData { result.mergedSnapshot.copy(syncConfig = cfg) }
                                    syncOutput = "Pulled ${result.peersSynced} peer(s): ${result.operationsApplied} applied, ${result.skippedStale} stale skipped."
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (e: Exception) {
                                    syncOutput = "Pull failed: ${e.message ?: e::class.simpleName}"
                                } finally {
                                    syncBusy = false
                                }
                            }
                        },
                    ) {
                        Text(stringResource(R.string.vault_sync_pull))
                    }
                    if (!syncOutput.isNullOrBlank()) {
                        Text(syncOutput.orEmpty(), style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        item(key = "vault_migration") {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.vault_migration_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        stringResource(R.string.vault_migration_body),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = { importTachibkLauncher.launch(arrayOf("*/*")) }) {
                            Text(stringResource(R.string.vault_import_tachibk))
                        }
                        OutlinedButton(onClick = { exportTachibkLauncher.launch("msync-${activeProfile.profileId}.tachibk") }) {
                            Text(stringResource(R.string.vault_export_tachibk))
                        }
                    }
                    if (!migrationOutput.isNullOrBlank()) {
                        Text(migrationOutput.orEmpty(), style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        item(key = "about_privacy") {
            Card(modifier = Modifier.fillMaxWidth()) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.about_title), style = MaterialTheme.typography.titleMedium)
                    Text(
                        "${BuildConfig.APPLICATION_ID} · v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        "Engine: ${id.glcode.msync.core.RustCoreBridge.engineLabel()}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    Text(
                        stringResource(R.string.about_body),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedButton(
                        onClick = {
                            runCatching {
                                val intent = Intent(
                                    Intent.ACTION_VIEW,
                                    Uri.parse("https://glc-works.github.io/msync/privacy.html"),
                                )
                                context.startActivity(intent)
                            }.onFailure {
                                Toast.makeText(context, "No browser app found", Toast.LENGTH_SHORT).show()
                            }
                        },
                    ) {
                        Text(stringResource(R.string.about_privacy_policy))
                    }
                }
            }
        }
    }

    if (showCreateProfile) {
        var name by remember { mutableStateOf("") }
        var pin by remember { mutableStateOf("") }
        var isHidden by remember { mutableStateOf(false) }
        var allowNsfw by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { showCreateProfile = false },
            title = { Text(stringResource(R.string.vault_new_profile)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it },
                        label = { Text("Profile Name") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = pin,
                        onValueChange = { pin = it },
                        label = { Text("PIN (4–12 digits, required for stealth)") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = isHidden, onCheckedChange = { isHidden = it })
                        Text("Stealth hidden profile")
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = allowNsfw, onCheckedChange = { allowNsfw = it })
                        Text("Allow NSFW plugins (Vault)")
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = name.isNotBlank() && (!isHidden || pin.length >= 4),
                    onClick = {
                        runCatching {
                            val pinHash = pin.trim().takeIf { it.isNotEmpty() }?.let { VaultCrypto.hashPin(it) }
                            val created = ProfileConfig(
                                profileId = "prof_${UUID.randomUUID().toString().replace("-", "").take(12)}",
                                displayName = name.trim(),
                                isHidden = isHidden,
                                allowNsfw = allowNsfw,
                                flagSecure = isHidden || pinHash != null,
                                e2eEncryptedSync = isHidden || allowNsfw,
                                pinHash = pinHash,
                            )
                            onSaveRegistry(registry.copy(profiles = registry.profiles + created))
                            showCreateProfile = false
                            Toast.makeText(context, "Created ${created.displayName}", Toast.LENGTH_SHORT).show()
                        }.onFailure { err ->
                            Toast.makeText(context, err.message ?: "Invalid profile", Toast.LENGTH_SHORT).show()
                        }
                    },
                ) {
                    Text("Create")
                }
            },
            dismissButton = {
                TextButton(onClick = { showCreateProfile = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }

    if (showPinUnlock) {
        var pinInput by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showPinUnlock = false },
            title = { Text(stringResource(R.string.vault_pin_unlock)) },
            text = {
                OutlinedTextField(
                    value = pinInput,
                    onValueChange = { pinInput = it },
                    label = { Text("Enter visible or stealth PIN") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    enabled = pinInput.length >= 4,
                    onClick = {
                        val matched = registry.profiles.firstOrNull { p ->
                            p.pinHash != null && VaultCrypto.verifyPin(pinInput, p.pinHash)
                        }
                        if (matched != null) {
                            showPinUnlock = false
                            onSwitchProfile(matched.profileId)
                            Toast.makeText(context, "Unlocked ${matched.displayName}", Toast.LENGTH_SHORT).show()
                        } else {
                            Toast.makeText(context, "Invalid PIN", Toast.LENGTH_SHORT).show()
                        }
                    },
                ) {
                    Text("Unlock")
                }
            },
            dismissButton = {
                TextButton(onClick = { showPinUnlock = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }
}
