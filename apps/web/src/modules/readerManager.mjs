import {
  SuwayomiProvider,
  KomgaProvider,
  SourcePluginClient,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
  computeReaderOverlayStyle,
} from "../readerPrefs.mjs";
import {
  loadProfileProgress,
  saveProfileProgress,
  loadProfileReaderPrefs,
  saveProfileReaderPrefs,
} from "../store.mjs";
import {
  saveCbzForProfile,
  listCbzForProfile,
  loadCbzRecord,
  deleteCbzRecord,
} from "../cbzStore.mjs";
import {
  bytesToBase64,
  escapeHtml,
  getRuntimeHttpFetch,
  guessImageMime,
  naturalCompare,
} from "./runtime.mjs";

export function createReaderManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    renderTopbarSubtitle,
    switchView,
    toCanonicalWorkPayload,
  } = ctx;
  const openOnlineChapter = (...args) => ctx.plugins.openOnlineChapter(...args);
  const activeProfileAllowsNsfw = (...args) => ctx.plugins.activeProfileAllowsNsfw(...args);
  const resolvePageUrlsForReader = (...args) => ctx.plugins.resolvePageUrlsForReader(...args);
  const getProviderRuntimeConfig = (...args) => ctx.plugins.getProviderRuntimeConfig(...args);

  function revokeReaderUrls() {
    for (const url of state.reader.urls) {
      if (typeof url === "string" && url.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }
    state.reader.urls = [];
  }



  async function openCbzBytes(bytes, fileName, { persist = true } = {}) {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const info = unwrapEnvelope(state.bridge.inspectCbzBytes(bytes));
    revokeReaderUrls();

    const urls = info.pages.map((entryName) => {
      const pageBytes = state.bridge.readCbzEntryBytes(bytes, entryName);
      const blob = new Blob([pageBytes], { type: guessImageMime(entryName) });
      return URL.createObjectURL(blob);
    });

    const title = info.meta?.seriesTitle
      ? `${info.meta.seriesTitle} — ${info.meta.chapterTitle || fileName}`
      : fileName;
    loadReaderChapter(title, urls, info.meta || null, { looseFiles: null });

    if (persist) {
      saveCbzForProfile(getActiveProfile().profileId, {
        title,
        fileName,
        pageCount: urls.length,
        meta: info.meta || null,
        bytes,
      })
        .then(() => renderOfflineCbzShelf())
        .catch(() => {});
    }
    showToast(`Opened ${fileName} (${urls.length} pages via Rust WASM)`);
  }

  async function openCbzFile(file) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await openCbzBytes(bytes, file.name, { persist: true });
    } catch (err) {
      showToast(`CBZ error: ${err.message}`);
    }
  }

  function resetReaderOnProfileSwitch() {
    revokeReaderUrls();
    state.reader = {
      title: "",
      mode: $("reader-mode")?.value || "webtoon",
      pageIndex: 0,
      urls: [],
      meta: null,
      looseFiles: null,
    };
    if ($("reader-title")) $("reader-title").textContent = "No chapter loaded";
    if ($("reader-scrubber")) $("reader-scrubber").hidden = true;
    if ($("btn-reader-pack-cbz")) $("btn-reader-pack-cbz").hidden = true;
    if ($("reader-stage")) {
      $("reader-stage").innerHTML = `
        <div class="dropzone" id="cbz-dropzone" style="margin:24px; max-width:540px;">
          <div class="dropzone-title">Drop a .cbz archive or loose chapter images here</div>
          <div class="dropzone-sub">Parsed 100% locally inside Rust WebAssembly with natural page sorting (<code>2.jpg</code> before <code>10.jpg</code>), <code>ComicInfo.xml</code>, and <code>msync.json</code> metadata support.</div>
        </div>`;
    }
  }

  async function renderOfflineCbzShelf() {
    const listEl = $("offline-cbz-list");
    if (!listEl) return;
    try {
      const profileId = getActiveProfile().profileId;
      const records = await listCbzForProfile(profileId);
      listEl.innerHTML = "";
      if (!records.length) {
        listEl.innerHTML = `<div class="muted" style="font-size:13px;">No offline .cbz chapters cached in this profile yet.</div>`;
        return;
      }
      const works = getLibrary();
      const pairedByPath = new Map();
      if (state.bridge && works.length > 0) {
        try {
          const candidates = records.map((rec) => ({
            path: String(rec.id),
            seriesFolder: rec.meta?.seriesTitle || null,
            chapterFolder: rec.meta?.chapterTitle || rec.fileName.replace(/\.(cbz|zip)$/i, ""),
            meta: rec.meta || null,
          }));
          const paired = unwrapEnvelope(
            state.bridge.pairDownloads(
              JSON.stringify({
                candidates,
                works: works.map(toCanonicalWorkPayload),
              }),
            ),
          );
          for (const p of paired || []) {
            if (p.workId) pairedByPath.set(p.path, p);
          }
        } catch {
          // ignore pairing error
        }
      }
      for (const rec of records) {
        const mb = (rec.sizeBytes / (1024 * 1024)).toFixed(1);
        const paired = pairedByPath.get(String(rec.id));
        const pairedBadge = paired
          ? `<span class="tag-badge sage">Paired · ${escapeHtml(paired.matchedWorkTitle || paired.workId)}${
              typeof paired.chapterNumber === "number"
                ? ` · Ch. ${paired.chapterNumber}`
                : paired.isExtra
                  ? " · Extra"
                  : ""
            }</span>`
          : "";
        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div>
            <div style="font-weight:600;">${escapeHtml(rec.title)}</div>
            <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
              <span class="tag-badge">${rec.pageCount} pages</span>
              <span class="tag-badge">${mb} MB</span>
              ${pairedBadge}
            </div>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-sm" data-open>Read</button>
            <button class="btn btn-sm" data-delete>Remove</button>
          </div>
        `;
        row.querySelector("[data-open]").addEventListener("click", async () => {
          const full = await loadCbzRecord(rec.id);
          if (full?.bytes) {
            await openCbzBytes(full.bytes, full.fileName, { persist: false });
          }
        });
        row.querySelector("[data-delete]").addEventListener("click", async () => {
          await deleteCbzRecord(rec.id);
          renderOfflineCbzShelf();
          showToast(`Removed cached "${rec.title}"`);
        });
        listEl.appendChild(row);
      }
    } catch {
      listEl.innerHTML = `<div class="muted" style="font-size:13px;">Offline IndexedDB cache unavailable in this browser context.</div>`;
    }
  }


  function openLooseFolderFiles(fileList) {
    const imageFiles = Array.from(fileList)
      .filter((f) => /\.(jpe?g|png|webp|avif|gif|bmp)$/i.test(f.name))
      .sort((a, b) => naturalCompare(a.name, b.name));
    if (imageFiles.length === 0) {
      showToast("No image pages found in selected folder.");
      return;
    }
    revokeReaderUrls();
    const urls = imageFiles.map((f) => URL.createObjectURL(f));
    const folderName = imageFiles[0].webkitRelativePath?.split("/")[0] || "Local Folder Chapter";
    loadReaderChapter(folderName, urls, null, { looseFiles: imageFiles });
    showToast(`Opened ${folderName} (${urls.length} loose pages)`);
  }

  async function packLooseFolderToCbz() {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const files = state.reader.looseFiles;
    if (!Array.isArray(files) || files.length === 0) {
      showToast("Open a loose image folder first to pack into .cbz.");
      return;
    }
    const btn = $("btn-reader-pack-cbz");
    btn.disabled = true;
    const origLabel = btn.textContent;
    btn.textContent = "Packing…";
    try {
      const pages = [];
      for (const file of files) {
        const buf = new Uint8Array(await file.arrayBuffer());
        pages.push({ name: file.name, dataBase64: bytesToBase64(buf) });
      }
      const folderName = state.reader.title || "chapter";
      let chapterNumber = null;
      try {
        const parsed = unwrapEnvelope(state.bridge.parseChapterNumber(folderName));
        if (typeof parsed?.number === "number" && Number.isFinite(parsed.number)) {
          chapterNumber = parsed.number;
        }
      } catch {
        // optional
      }
      const meta = {
        seriesTitle: folderName,
        chapterTitle: folderName,
        ...(chapterNumber !== null ? { chapterNumber } : {}),
        canonicalTags: [],
      };
      const cbzBytes = state.bridge.packCbzBytes(JSON.stringify(pages), JSON.stringify(meta));
      const safeFileName = `${folderName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "chapter"}.cbz`;

      await saveCbzForProfile(getActiveProfile().profileId, {
        title: folderName,
        fileName: safeFileName,
        pageCount: pages.length,
        meta,
        bytes: cbzBytes,
      }).catch(() => {});
      renderOfflineCbzShelf();

      const blob = new Blob([cbzBytes], { type: "application/vnd.comicbook+zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = safeFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`Packed ${pages.length} pages into ${safeFileName} (with ComicInfo.xml + msync.json)`);
    } catch (err) {
      showToast(`Pack to .cbz failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  function hydrateReaderPrefs() {
    const prefs = normalizeReaderPrefs(loadProfileReaderPrefs(getActiveProfile().profileId));
    state.reader.prefs = prefs;
    if ($("reader-dim")) $("reader-dim").value = String(prefs.dimPercent);
    if ($("reader-dim-val")) $("reader-dim-val").textContent = `${prefs.dimPercent}%`;
    if ($("reader-tint")) $("reader-tint").value = prefs.tint;
    if ($("reader-tap-zone")) $("reader-tap-zone").value = prefs.tapZone;
    if ($("reader-crop")) $("reader-crop").checked = prefs.autoCropMargins;
    if ($("reader-preload")) $("reader-preload").checked = prefs.preloadNextChapter;
    applyReaderVisualPrefs();
  }

  function saveAndApplyReaderPrefs(partial) {
    const next = normalizeReaderPrefs({ ...state.reader.prefs, ...partial });
    state.reader.prefs = next;
    saveProfileReaderPrefs(getActiveProfile().profileId, next);
    if ($("reader-dim-val")) $("reader-dim-val").textContent = `${next.dimPercent}%`;
    applyReaderVisualPrefs();
  }

  function applyReaderVisualPrefs() {
    const stage = $("reader-stage");
    if (!stage) return;
    const prefs = state.reader.prefs || normalizeReaderPrefs();
    stage.classList.toggle("reader-crop-margins", Boolean(prefs.autoCropMargins));

    let overlay = stage.querySelector(".reader-color-overlay");
    const style = computeReaderOverlayStyle(prefs);
    if (style.visible) {
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "reader-color-overlay";
        stage.appendChild(overlay);
      }
      overlay.style.background = style.background;
      overlay.style.mixBlendMode = style.mixBlendMode;
    } else if (overlay) {
      overlay.remove();
    }
  }

  function updateChapterQueueButtons() {
    const q = state.reader.chapterQueue;
    const idx = state.reader.chapterQueueIndex;
    const hasQueue = Array.isArray(q) && q.length > 1 && idx >= 0;
    if ($("btn-reader-prev-ch")) {
      $("btn-reader-prev-ch").hidden = !hasQueue;
      $("btn-reader-prev-ch").disabled = !hasQueue || idx <= 0;
    }
    if ($("btn-reader-next-ch")) {
      $("btn-reader-next-ch").hidden = !hasQueue;
      $("btn-reader-next-ch").disabled = !hasQueue || idx >= q.length - 1;
    }
  }

  function maybePreloadNextChapter() {
    const prefs = state.reader.prefs || normalizeReaderPrefs();
    if (!prefs.preloadNextChapter) return;
    const q = state.reader.chapterQueue;
    const nextIdx = state.reader.chapterQueueIndex + 1;
    if (!Array.isArray(q) || nextIdx < 0 || nextIdx >= q.length) return;
    if (state.reader.preloadedNext?.index === nextIdx) return;
    const remainingPages = state.reader.urls.length - 1 - state.reader.pageIndex;
    if (remainingPages > 3 && state.reader.mode !== "webtoon") return;

    const nextItem = q[nextIdx];
    state.reader.preloadedNext = { index: nextIdx, pending: true, urls: null };
    if (nextItem.kind === "online") {
      const httpFetch = getRuntimeHttpFetch();
      const fetchPages =
        nextItem.providerType === "msync_plugin" && nextItem.pluginBundle && state.bridge
          ? new SourcePluginClient({ bridge: state.bridge, httpFetch }).pages({
              bundle: nextItem.pluginBundle,
              allowNsfw: activeProfileAllowsNsfw(),
              chapterId: nextItem.chapter.id || nextItem.chapter.url,
            })
          : nextItem.providerType === "komga"
            ? new KomgaProvider({ baseUrl: nextItem.baseUrl, authHeader: nextItem.authHeader, httpFetch }).listBookPages(
                nextItem.chapter.bookId,
              )
            : new SuwayomiProvider({
                baseUrl: nextItem.baseUrl,
                authHeader: nextItem.authHeader,
                httpFetch,
              }).listChapterPages(nextItem.chapter.mangaId, nextItem.chapter.chapterIndex);
      fetchPages
        .then((info) => {
          if (!nextItem.authHeader && nextItem.providerType !== "msync_plugin") {
            for (const u of (info.pageUrls || []).slice(0, 4)) {
              const img = new Image();
              img.src = u;
            }
          }
          state.reader.preloadedNext = { index: nextIdx, pending: false, pageInfo: info };
        })
        .catch(() => {
          state.reader.preloadedNext = null;
        });
    }
  }

  async function openQueuedChapter(targetIndex) {
    const q = state.reader.chapterQueue;
    if (!Array.isArray(q) || targetIndex < 0 || targetIndex >= q.length) return;
    const item = q[targetIndex];
    if (item.kind === "online") {
      await openOnlineChapter({
        providerType: item.providerType,
        baseUrl: item.baseUrl,
        authHeader: item.authHeader,
        pluginBundle: item.pluginBundle || null,
        seriesTitle: item.seriesTitle,
        chapter: item.chapter,
        chapterQueue: q,
        chapterQueueIndex: targetIndex,
      });
    }
  }

  function loadReaderChapter(title, urls, meta, { looseFiles = null, chapterQueue = null, chapterQueueIndex = -1 } = {}) {
    const profileId = getActiveProfile().profileId;
    const progress = loadProfileProgress(profileId);
    const savedEntry = progress[title];
    const rawSaved = typeof savedEntry === "number" ? savedEntry : Number(savedEntry?.page) || 0;
    const savedIdx = Math.max(0, Math.min(rawSaved, Math.max(0, urls.length - 1)));

    state.reader = {
      title,
      mode: $("reader-mode").value,
      pageIndex: savedIdx,
      urls,
      meta,
      looseFiles,
      chapterQueue,
      chapterQueueIndex,
      preloadedNext: null,
      prefs: normalizeReaderPrefs(loadProfileReaderPrefs(profileId)),
    };
    $("reader-title").textContent = title;
    $("reader-scrubber").hidden = false;
    $("btn-reader-pack-cbz").hidden = !(Array.isArray(looseFiles) && looseFiles.length > 0);
    $("reader-range").max = String(Math.max(0, urls.length - 1));
    $("reader-range").value = String(savedIdx);
    if (meta?.workId) {
      $("reader-meta-badge").textContent = `msync.json · ${meta.workId}`;
      $("reader-meta-badge").hidden = false;
    } else {
      $("reader-meta-badge").hidden = true;
    }
    updateChapterQueueButtons();
    renderReaderStage();
    maybePreloadNextChapter();
    switchView("reader");
  }

  function persistReaderProgress() {
    if (!state.reader.title) return;
    const profileId = getActiveProfile().profileId;
    const progress = loadProfileProgress(profileId);
    progress[state.reader.title] = {
      page: state.reader.pageIndex,
      total: state.reader.urls.length,
      read: state.reader.urls.length > 0 && state.reader.pageIndex + 1 >= state.reader.urls.length,
      updatedAt: Date.now(),
    };
    saveProfileProgress(profileId, progress);
  }

  function renderReaderStage() {
    const stage = $("reader-stage");
    const { urls, mode, pageIndex } = state.reader;
    if (!urls.length) return;

    $("reader-page-indicator").textContent = `${pageIndex + 1} / ${urls.length}`;
    $("reader-range").value = String(pageIndex);
    $("btn-reader-prev").disabled = mode === "webtoon" || pageIndex <= 0;
    $("btn-reader-next").disabled = mode === "webtoon" || pageIndex >= urls.length - 1;
    renderTopbarSubtitle();

    stage.innerHTML = "";
    if (mode === "webtoon") {
      const strip = document.createElement("div");
      strip.className = "reader-pages-webtoon";
      urls.forEach((u, i) => {
        const img = document.createElement("img");
        img.src = u;
        img.alt = `Page ${i + 1}`;
        img.loading = i < 3 ? "eager" : "lazy";
        strip.appendChild(img);
      });
      stage.appendChild(strip);
    } else {
      const container = document.createElement("div");
      container.className = `reader-pages-paged${mode === "double" ? " double" : ""}`;
      const pagesToShow =
        mode === "double" && pageIndex + 1 < urls.length
          ? [urls[pageIndex + 1], urls[pageIndex]] // RTL spread
          : [urls[pageIndex]];
      for (const u of pagesToShow) {
        const img = document.createElement("img");
        img.src = u;
        img.alt = `Page ${pageIndex + 1}`;
        container.appendChild(img);
      }
      container.addEventListener("click", (ev) => {
        const rect = container.getBoundingClientRect();
        const relX = rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5;
        const relY = rect.height > 0 ? (ev.clientY - rect.top) / rect.height : 0.5;
        const action = resolveTapAction({
          tapZone: state.reader.prefs?.tapZone || "default",
          mode,
          relX,
          relY,
        });
        if (action === "next") stepReader(1);
        else if (action === "prev") stepReader(-1);
      });
      stage.appendChild(container);
    }
    applyReaderVisualPrefs();
  }

  function stepReader(delta) {
    const { urls, mode, pageIndex } = state.reader;
    if (!urls.length) return;
    const step = mode === "double" ? delta * 2 : delta;
    const next = Math.max(0, Math.min(urls.length - 1, pageIndex + step));
    if (next !== pageIndex) {
      state.reader.pageIndex = next;
      persistReaderProgress();
      renderReaderStage();
      maybePreloadNextChapter();
    }
  }


  return {
    revokeReaderUrls,
    openCbzBytes,
    openCbzFile,
    resetReaderOnProfileSwitch,
    renderOfflineCbzShelf,
    openLooseFolderFiles,
    packLooseFolderToCbz,
    hydrateReaderPrefs,
    saveAndApplyReaderPrefs,
    applyReaderVisualPrefs,
    updateChapterQueueButtons,
    maybePreloadNextChapter,
    openQueuedChapter,
    loadReaderChapter,
    persistReaderProgress,
    renderReaderStage,
    stepReader,
  };
}
