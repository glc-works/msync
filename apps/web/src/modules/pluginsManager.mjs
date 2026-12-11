import {
  SuwayomiProvider,
  KomgaProvider,
  SourcePluginClient,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProviderConfig,
  saveProviderConfig,
  loadProfilePluginRepos,
  saveProfilePluginRepos,
  loadProfileInstalledPlugins,
  saveProfileInstalledPlugins,
} from "../store.mjs";
import {
  escapeHtml,
  getRuntimeHttpFetch,
  sanitizeSafeImageUrl,
} from "./runtime.mjs";

export function createPluginsManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    switchView,
    upsertWorkWithCanonicalMatch,
    openWorkDetail,
  } = ctx;
  const loadReaderChapter = (...args) => ctx.reader.loadReaderChapter(...args);
  const revokeReaderUrls = (...args) => ctx.reader.revokeReaderUrls(...args);

  function hydrateProviderForm() {
    const cfg = loadProviderConfig();
    $("prov-type").value = cfg.type;
    $("prov-url").value = cfg.baseUrl;
    $("prov-source-id").value = cfg.sourceId;
    $("prov-auth").value = cfg.authHeader;
    const isSuwayomi = cfg.type === "suwayomi";
    $("prov-source-wrap").hidden = !isSuwayomi;
    $("btn-prov-list-sources").hidden = !isSuwayomi;
  }

  function getProviderRuntimeConfig(binding = null) {
    const saved = loadProviderConfig();
    const formUrl = $("prov-url")?.value?.trim() || "";
    const formAuth = $("prov-auth")?.value?.trim() || "";
    return {
      type: binding?.provider || $("prov-type")?.value || saved.type || "suwayomi",
      baseUrl: (binding?.baseUrl || formUrl || saved.baseUrl || "").replace(/\/+$/, ""),
      authHeader: formAuth || saved.authHeader || null,
    };
  }

  async function resolvePageUrlsForReader(pageUrls, authHeader, extraHeaders = null) {
    const isTauri = Boolean(window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke);
    const hasExtra = extraHeaders && Object.keys(extraHeaders).length > 0;
    if (!authHeader && !isTauri && !hasExtra) return pageUrls;
    const httpFetch = getRuntimeHttpFetch();
    const blobUrls = new Array(pageUrls.length);
    const concurrency = 4;
    let cursor = 0;

    async function worker() {
      while (cursor < pageUrls.length) {
        const idx = cursor++;
        const headers = { ...(extraHeaders || {}) };
        if (authHeader) headers.Authorization = authHeader;
        const res = await httpFetch(pageUrls[idx], {
          method: "GET",
          headers,
        });
        if (!res.ok) {
          throw new Error(`Page ${idx + 1} failed: HTTP ${res.status}`);
        }
        const blob = await res.blob();
        blobUrls[idx] = URL.createObjectURL(blob);
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, pageUrls.length) }, () => worker()));
      return blobUrls;
    } catch (err) {
      for (const u of blobUrls) {
        if (typeof u === "string" && u.startsWith("blob:")) URL.revokeObjectURL(u);
      }
      throw err;
    }
  }

  async function openOnlineChapter({
    providerType,
    baseUrl,
    authHeader,
    pluginBundle = null,
    seriesTitle,
    chapter,
    chapterQueue = null,
    chapterQueueIndex = -1,
  }) {
    showToast(`Loading pages for "${chapter.name}"…`);
    try {
      const httpFetch = getRuntimeHttpFetch();
      const preloaded =
        chapterQueueIndex >= 0 &&
        state.reader.preloadedNext &&
        state.reader.preloadedNext.index === chapterQueueIndex &&
        !state.reader.preloadedNext.pending
          ? state.reader.preloadedNext.pageInfo
          : null;
      const pageInfo =
        preloaded ||
        (providerType === "msync_plugin"
          ? await new SourcePluginClient({ bridge: state.bridge, httpFetch }).pages({
              bundle: pluginBundle,
              allowNsfw: activeProfileAllowsNsfw(),
              chapterId: chapter.id || chapter.url,
            })
          : providerType === "komga"
            ? await new KomgaProvider({ baseUrl, authHeader, httpFetch }).listBookPages(chapter.bookId)
            : await new SuwayomiProvider({ baseUrl, authHeader, httpFetch }).listChapterPages(
                chapter.mangaId,
                chapter.chapterIndex,
              ));

      if (!pageInfo.pageUrls.length) {
        showToast("Source returned 0 pages for this chapter.");
        return;
      }

      const pluginHeaders =
        providerType === "msync_plugin" && pluginBundle?.headers ? pluginBundle.headers : null;
      const resolvedUrls = await resolvePageUrlsForReader(pageInfo.pageUrls, authHeader, pluginHeaders);
      revokeReaderUrls();
      $("modal-work-detail").classList.remove("open");
      const readerTitle = `${seriesTitle} — ${chapter.name}`;
      loadReaderChapter(
        readerTitle,
        resolvedUrls,
        {
          seriesTitle,
          chapterTitle: chapter.name,
          chapterNumber: chapter.chapterNumber,
        },
        { looseFiles: null, chapterQueue, chapterQueueIndex },
      );
      showToast(`Streaming ${resolvedUrls.length} pages from ${providerType.toUpperCase()}`);
    } catch (err) {
      showToast(`Failed to open online chapter: ${err.message}`);
    }
  }

  async function loadWorkOnlineChapters(work, binding) {
    const statusEl = $("detail-chapters-status");
    const listEl = $("detail-chapters-list");
    const loadBtn = $("btn-detail-load-chapters");
    const { type, baseUrl, authHeader } = getProviderRuntimeConfig(binding);
    const httpFetch = getRuntimeHttpFetch();

    if (type !== "msync_plugin" && !baseUrl) {
      statusEl.textContent = "Set your Suwayomi or Komga Server Base URL in the Sources tab first.";
      statusEl.hidden = false;
      return;
    }

    let pluginRecord = null;
    if (type === "msync_plugin") {
      pluginRecord = getInstalledPluginRecord(binding.pluginId);
      if (!pluginRecord) {
        statusEl.textContent = `Portable plugin '${binding.pluginId}' is not installed (or blocked by this profile's NSFW policy).`;
        statusEl.hidden = false;
        return;
      }
    }

    loadBtn.disabled = true;
    statusEl.textContent =
      type === "msync_plugin"
        ? `Fetching chapters via sandboxed plugin ${pluginRecord.manifest.name}…`
        : `Fetching chapters from ${type.toUpperCase()} (${baseUrl})…`;
    statusEl.hidden = false;
    listEl.innerHTML = "";

    try {
      let chapters = [];
      if (type === "msync_plugin") {
        const mangaId = binding.mangaId || binding.url;
        if (!mangaId) throw new Error("Missing mangaId on portable plugin binding.");
        chapters = await new SourcePluginClient({ bridge: state.bridge, httpFetch }).chapters({
          bundle: pluginRecord.bundle,
          allowNsfw: activeProfileAllowsNsfw(),
          mangaId,
        });
      } else if (type === "komga") {
        const seriesId = binding.seriesId || binding.url;
        if (!seriesId) throw new Error("Missing Komga seriesId on source binding.");
        chapters = await new KomgaProvider({ baseUrl, authHeader, httpFetch }).listBooks(seriesId);
      } else {
        const mangaId =
          binding.mangaId ||
          (typeof binding.url === "string" && binding.url.match(/\/manga\/(\d+)/)?.[1]) ||
          null;
        if (!mangaId) {
          throw new Error("Missing Suwayomi mangaId on source binding. Re-add from Sources to refresh.");
        }
        chapters = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch }).listChapters(mangaId);
      }

      if (!chapters.length) {
        statusEl.textContent = "Source returned 0 chapters.";
        return;
      }
      statusEl.textContent = `${chapters.length} chapter(s) available — click Read to stream directly in MSync Reader.`;

      const queue = chapters.map((ch) => ({
        kind: "online",
        providerType: type,
        baseUrl,
        authHeader,
        pluginBundle: pluginRecord ? pluginRecord.bundle : null,
        seriesTitle: work.canonicalTitle,
        chapter: ch,
      }));

      chapters.forEach((ch, chIdx) => {
        let badgeText = "";
        if (state.bridge) {
          try {
            const parsed = unwrapEnvelope(state.bridge.parseChapterNumber(ch.name, ch.chapterNumber));
            if (typeof parsed?.number === "number" && Number.isFinite(parsed.number)) {
              badgeText = `Ch. ${parsed.number}`;
            }
          } catch {
            // ignore
          }
        }
        if (!badgeText && typeof ch.chapterNumber === "number" && Number.isFinite(ch.chapterNumber)) {
          badgeText = `Ch. ${ch.chapterNumber}`;
        }

        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(ch.name)}</div>
            <div class="row" style="margin-top:4px; gap:6px;">
              ${badgeText ? `<span class="tag-badge">${escapeHtml(badgeText)}</span>` : ""}
              ${ch.scanlator ? `<span class="tag-badge">${escapeHtml(ch.scanlator)}</span>` : ""}
              ${ch.pageCount ? `<span class="tag-badge">${ch.pageCount} pages</span>` : ""}
              ${ch.read ? `<span class="tag-badge sage">Read</span>` : ""}
            </div>
          </div>
          <button class="btn btn-primary btn-sm" data-read-ch="1">Read</button>
        `;
        row.querySelector("[data-read-ch]").addEventListener("click", () => {
          openOnlineChapter({
            providerType: type,
            baseUrl,
            authHeader,
            pluginBundle: pluginRecord ? pluginRecord.bundle : null,
            seriesTitle: work.canonicalTitle,
            chapter: ch,
            chapterQueue: queue,
            chapterQueueIndex: chIdx,
          });
        });
        listEl.appendChild(row);
      });
    } catch (err) {
      statusEl.textContent = `Could not load chapters: ${err.message}`;
    } finally {
      loadBtn.disabled = false;
    }
  }

  async function listSuwayomiSources() {
    const baseUrl = $("prov-url").value.trim();
    const authHeader = $("prov-auth").value.trim() || null;
    const listEl = $("prov-sources-list");
    $("prov-error").hidden = true;

    if (!baseUrl) {
      $("prov-error").textContent = "Enter your Suwayomi server URL first.";
      $("prov-error").hidden = false;
      return;
    }

    try {
      const sources = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch: getRuntimeHttpFetch() }).listSources();
      listEl.innerHTML = "";
      if (!sources.length) {
        listEl.hidden = true;
        showToast("Suwayomi returned 0 installed sources.");
        return;
      }
      const currentId = $("prov-source-id").value.trim();
      for (const src of sources) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `chip${src.id === currentId ? " selected" : ""}`;
        chip.innerHTML = `<span>${escapeHtml(src.name)}</span>${src.lang ? `<span class="chip-badge">${escapeHtml(src.lang.toUpperCase())}</span>` : ""}`;
        chip.addEventListener("click", () => {
          $("prov-source-id").value = src.id;
          listEl.querySelectorAll(".chip").forEach((c) => c.classList.remove("selected"));
          chip.classList.add("selected");
          showToast(`Selected source: ${src.name} (${src.id})`);
        });
        listEl.appendChild(chip);
      }
      listEl.hidden = false;
      showToast(`Loaded ${sources.length} Suwayomi source(s)`);
    } catch (err) {
      $("prov-error").textContent = `Could not list Suwayomi sources: ${err.message}`;
      $("prov-error").hidden = false;
    }
  }

  function buildWorkFromProviderItem(type, baseUrl, item) {
    const rawTags = [...(item.genres || []), ...(item.tags || [])];
    const canonicalTags = rawTags
      .map((t) => {
        try {
          return state.bridge ? unwrapEnvelope(state.bridge.canonicalizeTag(t)).id : t.toLowerCase();
        } catch {
          return t.toLowerCase();
        }
      })
      .filter(Boolean);
    const binding =
      type === "komga"
        ? {
            provider: "komga",
            baseUrl: baseUrl.replace(/\/+$/, ""),
            sourceId: 0,
            seriesId: item.seriesId,
            url: `/series/${item.seriesId}`,
          }
        : {
            provider: "suwayomi",
            baseUrl: baseUrl.replace(/\/+$/, ""),
            sourceId: Number(item.sourceId) || 0,
            mangaId: item.mangaId,
            url: item.url || (item.mangaId ? `/manga/${item.mangaId}` : ""),
          };
    return {
      workId: `msw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      canonicalTitle: item.title,
      author: item.author || null,
      coverUrl: item.thumbnailUrl,
      canonicalTags: Array.from(new Set(canonicalTags)),
      externalIds: {},
      sourceBindings: [binding],
    };
  }

  async function searchProvider() {
    const type = $("prov-type").value;
    const baseUrl = $("prov-url").value.trim();
    const sourceId = $("prov-source-id").value.trim() || "0";
    const authHeader = $("prov-auth").value.trim() || null;
    const query = $("prov-query").value.trim();
    $("prov-error").hidden = true;

    if (!baseUrl) {
      $("prov-error").textContent = "Enter your Suwayomi or Komga server URL.";
      $("prov-error").hidden = false;
      return;
    }

    try {
      const res =
        type === "komga"
          ? await new KomgaProvider({ baseUrl, authHeader, httpFetch: getRuntimeHttpFetch() }).searchSeries(query)
          : await new SuwayomiProvider({ baseUrl, authHeader, httpFetch: getRuntimeHttpFetch() }).searchManga(sourceId, query);

      const grid = $("prov-results");
      grid.innerHTML = "";
      if (!res.items.length) {
        grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No results</h3><p>Server responded cleanly with 0 matching titles.</p></div>`;
        return;
      }

      for (const item of res.items) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeThumb = sanitizeSafeImageUrl(item.thumbnailUrl);
        card.innerHTML = `
          <div class="work-cover">
            ${safeThumb ? `<img src="${escapeHtml(safeThumb)}" alt="${escapeHtml(item.title)}" loading="lazy" />` : `<div class="work-cover-fallback"><span class="work-cover-fallback-title">${escapeHtml(item.title)}</span></div>`}
            <span class="work-badge">${escapeHtml(type.toUpperCase())}</span>
          </div>
          <div class="work-title">${escapeHtml(item.title)}</div>
          <div class="work-sub">${escapeHtml(item.author || type.toUpperCase())}</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-prov-read="1">Chapters</button>
            <button class="btn btn-sm" data-prov-add="1">+ Add</button>
          </div>
        `;

        const addCandidateToLibrary = () => {
          const candidate = buildWorkFromProviderItem(type, baseUrl, item);
          const result = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
          setLibrary(result.works);
          renderLibrary();
          if (result.action === "linked") {
            showToast(`Auto-linked "${item.title}" to existing "${result.target.canonicalTitle}"`);
          } else if (result.action === "suggested") {
            showToast(`Added "${item.title}" — possible duplicate detected in Library`);
          } else {
            showToast(`Added "${item.title}" to ${getActiveProfile().displayName}`);
          }
          return result.target;
        };

        card.querySelector("[data-prov-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          addCandidateToLibrary();
        });
        card.querySelector("[data-prov-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const work = buildWorkFromProviderItem(type, baseUrl, item);
          openWorkDetail(work, { autoLoadChapters: true });
        });
        grid.appendChild(card);
      }
    } catch (err) {
      $("prov-error").textContent = `Could not reach ${baseUrl}: ${err.message}`;
      $("prov-error").hidden = false;
    }
  }

  /* ---------- PORTABLE NON-APK SOURCE PLUGINS (BYOR SIGNED REPOS) ---------- */
  function activeProfileAllowsNsfw() {
    const active = getActiveProfile();
    return String(active?.nsfwPolicy || "BLOCK").toUpperCase() === "ALLOW";
  }

  function getInstalledPluginRecord(pluginId) {
    const allowNsfw = activeProfileAllowsNsfw();
    const list = loadProfileInstalledPlugins(getActiveProfile().profileId);
    const found = list.find((p) => p?.manifest?.pluginId === pluginId) || null;
    if (!found) return null;
    if (found.manifest?.isNsfw && !allowNsfw) return null;
    return found;
  }

  function renderPortablePluginsPanel() {
    const repoListEl = $("plugin-repo-list");
    const installedListEl = $("plugin-installed-list");
    const selectEl = $("plugin-active-select");
    const nsfwBadge = $("plugin-nsfw-badge");
    if (!repoListEl || !installedListEl || !selectEl) return;

    const profile = getActiveProfile();
    const allowNsfw = activeProfileAllowsNsfw();
    if (nsfwBadge) {
      nsfwBadge.textContent = allowNsfw
        ? `Profile '${profile.displayName}': NSFW Allowed (Vault)`
        : `Profile '${profile.displayName}': SFW Only (NSFW plugins hidden)`;
    }

    const repos = loadProfilePluginRepos(profile.profileId);
    const installed = loadProfileInstalledPlugins(profile.profileId).filter(
      (p) => allowNsfw || !p?.manifest?.isNsfw,
    );
    const installedMap = new Map(installed.map((p) => [p.manifest.pluginId, p]));

    repoListEl.innerHTML = "";
    if (!repos.length) {
      repoListEl.innerHTML = `<div class="muted" style="font-size:13px;">No third-party plugin repositories added to this profile yet.</div>`;
    } else {
      for (const savedRepo of repos) {
        const visibleEntries = (savedRepo.plugins || []).filter(
          (e) => allowNsfw || !e?.manifest?.isNsfw,
        );
        const wrap = document.createElement("div");
        wrap.className = "panel stack";
        wrap.style.padding = "12px 14px";
        wrap.style.gap = "10px";

        const keyShort = savedRepo.signingKeyHex
          ? `${savedRepo.signingKeyHex.slice(0, 12)}…${savedRepo.signingKeyHex.slice(-8)}`
          : "unpinned";
        wrap.innerHTML = `
          <div class="row-between">
            <div style="min-width:0;">
              <div style="font-weight:600; font-size:14px;">${escapeHtml(savedRepo.name || savedRepo.repoId)}</div>
              <div class="muted mono" style="font-size:11.5px; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(savedRepo.indexUrl)}</div>
              <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
                <span class="tag-badge sage">Ed25519 Verified</span>
                <span class="tag-badge mono">Key: ${escapeHtml(keyShort)}</span>
                <span class="tag-badge">${visibleEntries.length} plugin(s)</span>
              </div>
            </div>
            <button class="btn btn-sm btn-ghost" data-remove-repo="1">Remove</button>
          </div>
          <div class="profile-list" data-repo-entries="1"></div>
        `;

        wrap.querySelector("[data-remove-repo]").addEventListener("click", () => {
          const next = loadProfilePluginRepos(profile.profileId).filter(
            (r) => r.indexUrl !== savedRepo.indexUrl,
          );
          saveProfilePluginRepos(profile.profileId, next);
          renderPortablePluginsPanel();
          showToast(`Removed repository "${savedRepo.name || savedRepo.repoId}"`);
        });

        const entriesEl = wrap.querySelector("[data-repo-entries]");
        for (const entry of visibleEntries) {
          const already = installedMap.get(entry.manifest.pluginId);
          const upToDate =
            already &&
            already.sha256Hex?.toLowerCase() === String(entry.sha256Hex || "").toLowerCase();
          const row = document.createElement("div");
          row.className = "profile-item";
          row.innerHTML = `
            <div style="min-width:0;">
              <div style="font-weight:600; font-size:13.5px;">${escapeHtml(entry.manifest.name)} <span class="muted mono" style="font-weight:400; font-size:11.5px;">v${escapeHtml(entry.manifest.version)}</span></div>
              <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
                <span class="tag-badge">${escapeHtml(String(entry.manifest.lang || "all").toUpperCase())}</span>
                <span class="tag-badge">${entry.kind === "wasm_sandbox" ? "WASM Sandbox" : entry.kind === "declarative_html" ? "HTML Selectors" : "JSON API"}</span>
                ${entry.manifest.isNsfw ? `<span class="tag-badge" style="color:var(--accent);">NSFW</span>` : ""}
                <span class="tag-badge mono">SHA-256: ${escapeHtml(String(entry.sha256Hex || "").slice(0, 10))}…</span>
              </div>
            </div>
            <button class="btn btn-sm ${upToDate ? "" : "btn-primary"}" data-install-entry="1">${upToDate ? "Installed ✓" : already ? "Update" : "Install"}</button>
          `;
          row.querySelector("[data-install-entry]").addEventListener("click", () => {
            installPluginFromRepoEntry(entry);
          });
          entriesEl.appendChild(row);
        }
        repoListEl.appendChild(wrap);
      }
    }

    installedListEl.innerHTML = "";
    const prevSelected = selectEl.value;
    selectEl.innerHTML = "";
    if (!installed.length) {
      installedListEl.innerHTML = `<div class="muted" style="font-size:13px;">No sandboxed non-APK plugins installed in this profile yet. Add a signed repo above or import a <code>.msync-src.json</code> bundle.</div>`;
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No plugin installed yet";
      selectEl.appendChild(opt);
    } else {
      for (const rec of installed) {
        const m = rec.manifest;
        const opt = document.createElement("option");
        opt.value = m.pluginId;
        opt.textContent = `${m.name} (${String(m.lang || "all").toUpperCase()} • ${rec.kind === "wasm_sandbox" ? "WASM" : rec.kind === "declarative_html" ? "HTML" : "JSON"})`;
        selectEl.appendChild(opt);

        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:13.5px;">${escapeHtml(m.name)} <span class="muted mono" style="font-weight:400; font-size:11.5px;">${escapeHtml(m.pluginId)} v${escapeHtml(m.version)}</span></div>
            <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
              <span class="tag-badge sage">${rec.kind === "wasm_sandbox" ? "WASM Sandbox" : rec.kind === "declarative_html" ? "HTML Selectors" : "JSON API"}</span>
              <span class="tag-badge mono">Hosts: ${escapeHtml((m.allowedHosts || []).join(", "))}</span>
              <span class="tag-badge mono">SHA-256: ${escapeHtml(String(rec.sha256Hex || "").slice(0, 12))}…</span>
              ${m.isNsfw ? `<span class="tag-badge" style="color:var(--accent);">NSFW</span>` : ""}
            </div>
          </div>
          <button class="btn btn-sm btn-ghost" data-uninstall-plugin="1">Uninstall</button>
        `;
        row.querySelector("[data-uninstall-plugin]").addEventListener("click", () => {
          const next = loadProfileInstalledPlugins(profile.profileId).filter(
            (p) => p?.manifest?.pluginId !== m.pluginId,
          );
          saveProfileInstalledPlugins(profile.profileId, next);
          renderPortablePluginsPanel();
          showToast(`Uninstalled plugin "${m.name}"`);
        });
        installedListEl.appendChild(row);
      }
      if (prevSelected && installedMap.has(prevSelected)) {
        selectEl.value = prevSelected;
      }
    }
  }

  async function addSignedPluginRepo() {
    if (!state.bridge) return;
    const indexUrl = $("plugin-repo-url").value.trim();
    const pinnedKey = $("plugin-repo-key").value.trim() || null;
    const errEl = $("plugin-error");
    errEl.hidden = true;

    if (!indexUrl) {
      errEl.textContent = "Enter a third-party repository https://…/index.json URL.";
      errEl.hidden = false;
      return;
    }

    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getRuntimeHttpFetch(),
      });
      const verified = await client.fetchAndVerifyRepo({
        indexUrl,
        expectedSigningKeyHex: pinnedKey,
        allowNsfw: activeProfileAllowsNsfw(),
      });
      const profileId = getActiveProfile().profileId;
      const repos = loadProfilePluginRepos(profileId).filter((r) => r.indexUrl !== verified.indexUrl);
      repos.unshift({
        indexUrl: verified.indexUrl,
        repoId: verified.repo.repoId,
        name: verified.repo.name,
        website: verified.repo.website || null,
        signingKeyHex: verified.repo.signingKeyHex,
        updatedAtMs: verified.repo.updatedAtMs,
        plugins: verified.repo.plugins,
      });
      saveProfilePluginRepos(profileId, repos);
      $("plugin-repo-url").value = "";
      $("plugin-repo-key").value = "";
      renderPortablePluginsPanel();
      showToast(
        `Verified & pinned repo "${verified.repo.name}" (${verified.repo.plugins.length} plugin(s))`,
      );
    } catch (err) {
      errEl.textContent = `Repo verification failed: ${err.message}`;
      errEl.hidden = false;
    }
  }

  async function refreshAllPluginRepos() {
    if (!state.bridge) return;
    const profileId = getActiveProfile().profileId;
    const repos = loadProfilePluginRepos(profileId);
    const errEl = $("plugin-error");
    errEl.hidden = true;
    if (!repos.length) {
      showToast("No repositories to refresh.");
      return;
    }

    const client = new SourcePluginClient({
      bridge: state.bridge,
      httpFetch: getRuntimeHttpFetch(),
    });
    const updated = [];
    const errors = [];
    for (const r of repos) {
      try {
        const verified = await client.fetchAndVerifyRepo({
          indexUrl: r.indexUrl,
          expectedSigningKeyHex: r.signingKeyHex,
          allowNsfw: activeProfileAllowsNsfw(),
        });
        updated.push({
          indexUrl: verified.indexUrl,
          repoId: verified.repo.repoId,
          name: verified.repo.name,
          website: verified.repo.website || null,
          signingKeyHex: verified.repo.signingKeyHex,
          updatedAtMs: verified.repo.updatedAtMs,
          plugins: verified.repo.plugins,
        });
      } catch (err) {
        errors.push(`${r.name || r.indexUrl}: ${err.message}`);
        updated.push(r);
      }
    }
    saveProfilePluginRepos(profileId, updated);
    renderPortablePluginsPanel();
    if (errors.length) {
      errEl.textContent = `Some repos failed pinned verification: ${errors.join("; ")}`;
      errEl.hidden = false;
    } else {
      showToast(`Refreshed & verified ${updated.length} repository(s)`);
    }
  }

  async function installPluginFromRepoEntry(entry) {
    if (!state.bridge) return;
    const errEl = $("plugin-error");
    errEl.hidden = true;
    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getRuntimeHttpFetch(),
      });
      const verified = await client.fetchAndVerifyPluginBundle({
        pluginUrl: entry.pluginUrl,
        expectedSha256Hex: entry.sha256Hex,
      });
      if (verified.manifest.isNsfw && !activeProfileAllowsNsfw()) {
        throw new Error(`NSFW plugin '${verified.manifest.name}' is blocked by active profile policy.`);
      }
      const profileId = getActiveProfile().profileId;
      const list = loadProfileInstalledPlugins(profileId).filter(
        (p) => p?.manifest?.pluginId !== verified.manifest.pluginId,
      );
      list.unshift({
        manifest: verified.manifest,
        sha256Hex: verified.sha256Hex,
        kind: verified.kind,
        bundle: verified.bundle,
        installedAtMs: Date.now(),
      });
      saveProfileInstalledPlugins(profileId, list);
      renderPortablePluginsPanel();
      showToast(`Installed & SHA-256 verified "${verified.manifest.name}"`);
    } catch (err) {
      errEl.textContent = `Plugin install blocked: ${err.message}`;
      errEl.hidden = false;
    }
  }

  async function importLocalPluginBundleFile(file) {
    if (!state.bridge || !file) return;
    const errEl = $("plugin-error");
    errEl.hidden = true;
    try {
      const text = await file.text();
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getRuntimeHttpFetch(),
      });
      const verified = client.verifyPluginBundleJson(text, null);
      if (verified.manifest.isNsfw && !activeProfileAllowsNsfw()) {
        throw new Error(`NSFW plugin '${verified.manifest.name}' is blocked by active profile policy.`);
      }
      const profileId = getActiveProfile().profileId;
      const list = loadProfileInstalledPlugins(profileId).filter(
        (p) => p?.manifest?.pluginId !== verified.manifest.pluginId,
      );
      list.unshift({
        manifest: verified.manifest,
        sha256Hex: verified.sha256Hex,
        kind: verified.kind,
        bundle: verified.bundle,
        installedAtMs: Date.now(),
      });
      saveProfileInstalledPlugins(profileId, list);
      renderPortablePluginsPanel();
      showToast(`Imported sandboxed plugin "${verified.manifest.name}"`);
    } catch (err) {
      errEl.textContent = `Invalid .msync-src.json plugin bundle: ${err.message}`;
      errEl.hidden = false;
    }
  }

  function buildWorkFromPluginItem(pluginRec, item) {
    const m = pluginRec.manifest;
    const binding = {
      provider: "msync_plugin",
      pluginId: m.pluginId,
      pluginName: m.name,
      sourceId: 0,
      mangaId: item.id || item.url,
      url: item.url || item.id,
    };
    return {
      workId: `msw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      canonicalTitle: item.title,
      author: item.author || null,
      coverUrl: item.thumbnailUrl || null,
      canonicalTags: Array.from(new Set(item.canonicalTags || [])),
      externalIds: {},
      sourceBindings: [binding],
    };
  }

  async function searchPortablePlugin() {
    if (!state.bridge) return;
    const pluginId = $("plugin-active-select").value;
    const query = $("plugin-search-query").value.trim();
    const errEl = $("plugin-error");
    errEl.hidden = true;

    if (!pluginId) {
      errEl.textContent = "Install or import a portable plugin first.";
      errEl.hidden = false;
      return;
    }
    const pluginRec = getInstalledPluginRecord(pluginId);
    if (!pluginRec) {
      errEl.textContent = `Plugin '${pluginId}' is not available in the active profile.`;
      errEl.hidden = false;
      return;
    }

    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getRuntimeHttpFetch(),
      });
      const res = await client.search({
        bundle: pluginRec.bundle,
        allowNsfw: activeProfileAllowsNsfw(),
        query,
        page: 1,
      });
      const grid = $("prov-results");
      grid.innerHTML = "";
      if (!res.items.length) {
        grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No results</h3><p>Plugin "${escapeHtml(pluginRec.manifest.name)}" returned 0 matching titles.</p></div>`;
        return;
      }

      for (const item of res.items) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeThumb = sanitizeSafeImageUrl(item.thumbnailUrl);
        card.innerHTML = `
          <div class="work-cover">
            ${safeThumb ? `<img src="${escapeHtml(safeThumb)}" alt="${escapeHtml(item.title)}" loading="lazy" />` : `<div class="work-cover-fallback"><span class="work-cover-fallback-title">${escapeHtml(item.title)}</span></div>`}
            <span class="work-badge">${escapeHtml(pluginRec.manifest.name)}</span>
          </div>
          <div class="work-title">${escapeHtml(item.title)}</div>
          <div class="work-sub">${escapeHtml(item.author || (item.canonicalTags || []).slice(0, 3).join(" • ") || pluginRec.manifest.lang.toUpperCase())}</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-plugin-read="1">Chapters</button>
            <button class="btn btn-sm" data-plugin-add="1">+ Add</button>
          </div>
        `;

        card.querySelector("[data-plugin-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromPluginItem(pluginRec, item);
          const result = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
          setLibrary(result.works);
          renderLibrary();
          if (result.action === "linked") {
            showToast(`Auto-linked "${item.title}" to existing "${result.target.canonicalTitle}"`);
          } else if (result.action === "suggested") {
            showToast(`Added "${item.title}" — possible duplicate detected in Library`);
          } else {
            showToast(`Added "${item.title}" to ${getActiveProfile().displayName}`);
          }
        });

        card.querySelector("[data-plugin-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const work = buildWorkFromPluginItem(pluginRec, item);
          openWorkDetail(work, { autoLoadChapters: true });
        });

        grid.appendChild(card);
      }
    } catch (err) {
      errEl.textContent = `Plugin search failed: ${err.message}`;
      errEl.hidden = false;
    }
  }


  return {
    hydrateProviderForm,
    getProviderRuntimeConfig,
    resolvePageUrlsForReader,
    openOnlineChapter,
    loadWorkOnlineChapters,
    listSuwayomiSources,
    buildWorkFromProviderItem,
    searchProvider,
    activeProfileAllowsNsfw,
    getInstalledPluginRecord,
    renderPortablePluginsPanel,
    addSignedPluginRepo,
    refreshAllPluginRepos,
    installPluginFromRepoEntry,
    importLocalPluginBundleFile,
    buildWorkFromPluginItem,
    searchPortablePlugin,
  };
}
