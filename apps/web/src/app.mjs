import { ProfileSessionController } from "../../../packages/core-ts/src/index.mjs";
import { loadMsyncWasm, unwrapEnvelope } from "./wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
} from "./readerPrefs.mjs";
import {
  getOrCreateDeviceId,
  loadTheme,
  saveTheme,
  loadRegistry,
  saveRegistry,
  loadProfileLibrary,
  saveProfileLibrary,
  loadProfileProgress,
  saveProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  loadProviderConfig,
  saveProviderConfig,
} from "./store.mjs";
import {
  VIEW_TITLES,
  bindingKey,
  escapeHtml,
  getOnlineProviderBinding,
  sanitizeSafeImageUrl,
} from "./modules/runtime.mjs";
import { createReaderManager } from "./modules/readerManager.mjs";
import { createSyncManager } from "./modules/syncManager.mjs";
import { createPluginsManager } from "./modules/pluginsManager.mjs";

const state = {
  bridge: null,
  session: null,
  deviceId: getOrCreateDeviceId(),
  activeView: "library",
  searchQuery: "",
  statusFilter: "all",
  libraryLayout: "grid",
  selectedWorkId: null,
  selectedTags: new Set(),
  pendingTachibk: null,
  pinBuffer: "",
  detailWorkId: null,
  detailWork: null,
  reader: {
    title: "",
    mode: "webtoon",
    pageIndex: 0,
    urls: [],
    meta: null,
    looseFiles: null,
    chapterQueue: null,
    chapterQueueIndex: -1,
    preloadedNext: null,
    prefs: normalizeReaderPrefs(),
  },
};

const $ = (id) => document.getElementById(id);

function showToast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.remove("show"), 2800);
}

function applyTheme(theme) {
  if (theme === "paper") {
    document.documentElement.setAttribute("data-theme", "paper");
    $("btn-theme-toggle").textContent = "Charcoal";
  } else {
    document.documentElement.removeAttribute("data-theme");
    $("btn-theme-toggle").textContent = "Paper";
  }
  saveTheme(theme);
}

function switchView(viewId) {
  state.activeView = viewId;
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewId}`));
  document.querySelectorAll("[data-view]").forEach((btn) => {
    if (btn.dataset.view === viewId) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  });
  $("topbar-title").textContent = VIEW_TITLES[viewId] || "MSync";
  renderTopbarSubtitle();
}

function getActiveProfile() {
  return state.session ? state.session.activeProfile : { profileId: "default", displayName: "Main", authPolicy: "NONE" };
}

function getLibrary() {
  return loadProfileLibrary(getActiveProfile().profileId);
}

function setLibrary(works) {
  saveProfileLibrary(getActiveProfile().profileId, works);
}

function renderTopbarSubtitle() {
  if (state.activeView === "library") {
    const count = getLibrary().length;
    $("topbar-subtitle").textContent = `${count} ${count === 1 ? "title" : "titles"}`;
  } else if (state.activeView === "reader" && state.reader.urls.length) {
    $("topbar-subtitle").textContent = `${state.reader.pageIndex + 1} / ${state.reader.urls.length} pages`;
  } else {
    $("topbar-subtitle").textContent = "";
  }
}

function renderProfileHeader() {
  const active = getActiveProfile();
  const ns = state.session ? `${state.session.activeSyncDevicesPrefix}/` : "devices/";
  $("active-profile-name").textContent = active.displayName;
  $("active-profile-ns").textContent = ns;
  $("sync-namespace-display").textContent = ns;
  $("btn-quick-lock").hidden = active.profileId === "default" || active.authPolicy === "NONE";
  renderStatusFooter();
}

function renderStatusFooter() {
  const active = getActiveProfile();
  const ns = state.session ? `${state.session.activeSyncDevicesPrefix}/` : "devices/";
  const syncCfg = loadProfileSyncConfig(active.profileId);
  const backendMap = {
    glc_drive: "GLC Drive",
    webdav: "WebDAV",
    s3: "S3 / R2",
    none: "Local mode",
  };
  const isConfigured = Boolean(
    (syncCfg?.backend === "glc_drive" && (syncCfg.glcAccessToken || syncCfg.baseUrl)) ||
      (syncCfg?.backend === "webdav" && syncCfg.baseUrl) ||
      (syncCfg?.backend === "s3" && syncCfg.s3Bucket),
  );
  const backendLabel = isConfigured ? backendMap[syncCfg.backend] || "Cloud Sync" : "Local mode";
  const syncText = $("status-bar-sync");
  if (syncText) {
    syncText.textContent = isConfigured
      ? `Synced · ${backendLabel} · ${active.displayName} (${ns})`
      : `${backendLabel} · ${active.displayName} (${ns})`;
  }
  const dot = $("footer-sync-dot");
  if (dot) {
    dot.classList.toggle("ready", Boolean(state.bridge));
  }
  const titlesEl = $("status-bar-titles");
  if (titlesEl) {
    const count = getLibrary().length;
    titlesEl.textContent = `${count} ${count === 1 ? "title" : "titles"}`;
  }
  const coreEl = $("status-bar-core");
  if (coreEl && state.bridge?.coreInfo) {
    try {
      const info = unwrapEnvelope(state.bridge.coreInfo());
      if (info?.version) coreEl.textContent = `msync-core v${info.version}`;
    } catch {
      // keep default label
    }
  }
}

function getWorkProgressSummary(work, progressMap) {
  const bindingUrls = new Set((work.sourceBindings || []).map((b) => String(b.url || "")).filter(Boolean));
  const titlePrefix = String(work.canonicalTitle || "").toLowerCase();

  const rawEntries = Array.isArray(progressMap)
    ? progressMap
    : Object.entries(progressMap || {}).map(([key, val]) =>
        typeof val === "object" && val !== null
          ? { key, ...val }
          : { key, page: Number(val) || 0, read: false },
      );

  const entries = rawEntries.filter((p) => {
    if (p.workId && p.workId === work.workId) return true;
    if (p.mangaUrl && bindingUrls.has(String(p.mangaUrl))) return true;
    if (titlePrefix && p.key && String(p.key).toLowerCase().startsWith(`${titlePrefix} — `)) return true;
    return false;
  });

  const sorted = [...entries].sort((a, b) => {
    const na = Number(a.chapterNumber ?? a.chapter ?? 0);
    const nb = Number(b.chapterNumber ?? b.chapter ?? 0);
    return nb - na;
  });

  const readCount = sorted.filter((c) => Boolean(c.read)).length;
  const declaredTotal = Number(work.totalChapters || 0);
  const totalCount = Math.max(declaredTotal, sorted.length);
  const unreadCount = Math.max(0, totalCount - readCount);
  const latestNum = sorted.length > 0 ? Number(sorted[0].chapterNumber ?? sorted[0].chapter ?? 0) : 0;

  let status = "unread";
  if (totalCount > 0 && readCount >= totalCount) {
    status = "completed";
  } else if (readCount > 0 || sorted.some((c) => Number(c.lastPageRead ?? c.page ?? 0) > 0)) {
    status = "reading";
  } else if (String(work.readingStatus || "").toLowerCase() === "completed") {
    status = "completed";
  } else if (String(work.readingStatus || "").toLowerCase() === "reading") {
    status = "reading";
  }

  return {
    chapters: sorted,
    readCount,
    totalCount,
    unreadCount,
    latestNum,
    status,
    percent: totalCount > 0 ? Math.min(100, Math.round((readCount / totalCount) * 100)) : 0,
  };
}

function renderLibraryInspector(work, progressMap) {
  const workspace = $("library-workspace");
  const panel = $("library-inspector");
  if (!workspace || !panel) return;

  if (!work) {
    panel.hidden = true;
    workspace.classList.remove("has-inspector");
    return;
  }

  panel.hidden = false;
  workspace.classList.add("has-inspector");

  const coverEl = $("inspector-cover");
  const safeCover = sanitizeSafeImageUrl(work.coverUrl);
  if (safeCover) {
    coverEl.innerHTML = `<img src="${escapeHtml(safeCover)}" alt="${escapeHtml(work.canonicalTitle)}" />`;
  } else {
    coverEl.textContent = work.canonicalTitle;
  }

  $("inspector-title").textContent = work.canonicalTitle;
  $("inspector-author").textContent = work.author || work.artist || `${(work.sourceBindings || []).length} source(s)`;
  $("inspector-profile-chip").textContent = getActiveProfile().displayName;

  const tagsEl = $("inspector-tags");
  tagsEl.innerHTML = "";
  for (const tag of (work.canonicalTags || []).slice(0, 4)) {
    const span = document.createElement("span");
    span.className = "tag-badge";
    span.textContent = String(tag).replace(/_/g, " ");
    tagsEl.appendChild(span);
  }

  const summary = getWorkProgressSummary(work, progressMap);
  $("inspector-progress-fill").style.width = `${summary.percent}%`;
  $("inspector-progress-label").textContent =
    summary.totalCount > 0
      ? `${summary.percent}% Completed · ${summary.readCount} of ${summary.totalCount} chapters`
      : "No chapters tracked yet";

  const chListEl = $("inspector-chapters");
  chListEl.innerHTML = "";
  if (summary.chapters.length > 0) {
    for (const ch of summary.chapters.slice(0, 6)) {
      const row = document.createElement("div");
      row.className = "inspector-ch-row";
      const chNum = ch.chapterNumber ?? ch.chapter ?? "?";
      const chName = ch.chapterName || ch.key || `Ch. ${chNum}`;
      const pagePos = Number(ch.lastPageRead ?? ch.page ?? 0);
      const stateText = ch.read ? "Read" : pagePos > 0 ? `Page ${pagePos}` : "Unread";
      row.innerHTML = `
        <div style="min-width:0;">
          <strong>${escapeHtml(chName)}</strong>
          <small>Ch. ${escapeHtml(String(chNum))} · ${escapeHtml(stateText)}</small>
        </div>
        <span class="inspector-ch-dot ${ch.read ? "read" : "unread"}"></span>
      `;
      chListEl.appendChild(row);
    }
  } else {
    const row = document.createElement("div");
    row.className = "inspector-ch-row";
    row.innerHTML = `<div><strong>Ready to read</strong><small>Open full details to load online chapters or mark progress</small></div><span class="inspector-ch-dot"></span>`;
    chListEl.appendChild(row);
  }

  const nextNum = summary.readCount > 0 ? summary.readCount + 1 : 1;
  const markBtn = $("btn-inspector-mark-next");
  if (markBtn) {
    markBtn.textContent = `Mark Ch. ${nextNum} Read`;
  }
}

function markNextChapterReadForSelected() {
  const works = getLibrary();
  const work = works.find((w) => w.workId === state.selectedWorkId);
  if (!work) return;

  const profileId = getActiveProfile().profileId;
  const rawProgress = loadProfileProgress(profileId);
  const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};
  const summary = getWorkProgressSummary(work, progressMap);
  const nextCh = summary.readCount + 1;
  const firstBinding = (work.sourceBindings || [])[0] || {};
  const key = `${work.canonicalTitle} — Ch. ${nextCh}`;
  progressMap[key] = {
    workId: work.workId,
    mangaUrl: firstBinding.url || work.workId,
    chapterNumber: nextCh,
    chapterName: `Ch. ${nextCh}`,
    page: 0,
    total: 0,
    read: true,
    updatedAt: Date.now(),
  };
  saveProfileProgress(profileId, progressMap);
  renderLibrary();
  showToast(`Marked ${work.canonicalTitle} Ch. ${nextCh} as read`);
}

function buildTagCatalog(works) {
  const catalog = {};
  for (const work of works) {
    for (const rawTag of work.canonicalTags || []) {
      const id = String(rawTag).toLowerCase();
      if (!catalog[id]) {
        catalog[id] = {
          id,
          displayName: id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          aliases: [],
          workCount: 0,
        };
      }
      catalog[id].workCount += 1;
    }
  }
  return catalog;
}

function renderLibrary() {
  const works = getLibrary();
  const progressList = loadProfileProgress(getActiveProfile().profileId);
  const q = state.searchQuery.trim();
  const catalog = buildTagCatalog(works);

  // Use Rust WASM canonicalizer & recommender when available
  let canonicalQueryTag = null;
  let recommended = Object.values(catalog)
    .sort((a, b) => b.workCount - a.workCount)
    .slice(0, 14);

  if (state.bridge) {
    if (q) {
      try {
        const res = unwrapEnvelope(state.bridge.canonicalizeTag(q));
        if (res?.id) canonicalQueryTag = res.id;
      } catch {
        // ignore
      }
    }
    if (Object.keys(catalog).length > 0) {
      try {
        const rec = unwrapEnvelope(
          state.bridge.recommendTags(
            JSON.stringify({
              catalog,
              query: q || null,
              selectedIds: Array.from(state.selectedTags),
              limit: 14,
            }),
          ),
        );
        if (Array.isArray(rec) && rec.length > 0) {
          recommended = rec;
        }
      } catch {
        // fallback to local sort
      }
    }
  }

  // Render Tag Chips (hidden cleanly when empty)
  const rail = $("library-tag-rail");
  const allChipIds = new Set([...state.selectedTags, ...recommended.map((t) => t.id)]);
  rail.innerHTML = "";
  rail.hidden = allChipIds.size === 0;
  for (const tagId of allChipIds) {
    const item = catalog[tagId] || { id: tagId, displayName: tagId, workCount: 0 };
    const chip = document.createElement("button");
    chip.className = `chip${state.selectedTags.has(tagId) ? " selected" : ""}`;
    chip.innerHTML = `<span>${escapeHtml(item.displayName)}</span><span class="chip-badge">${item.workCount}</span>`;
    chip.addEventListener("click", () => {
      if (state.selectedTags.has(tagId)) state.selectedTags.delete(tagId);
      else state.selectedTags.add(tagId);
      renderLibrary();
    });
    rail.appendChild(chip);
  }
  if (state.selectedTags.size > 0) {
    const clearBtn = document.createElement("button");
    clearBtn.className = "chip";
    clearBtn.textContent = "Clear tags";
    clearBtn.addEventListener("click", () => {
      state.selectedTags.clear();
      renderLibrary();
    });
    rail.appendChild(clearBtn);
  }

  // Render canonical duplicate merge suggestions (WorkMatcher SUGGEST_MERGE)
  renderMergeSuggestionsBanner(works);

  // Filter works by status, tags, and search query
  const lowerQ = q.toLowerCase();
  const summaries = new Map();
  const filtered = works.filter((w) => {
    const summary = getWorkProgressSummary(w, progressList);
    summaries.set(w.workId, summary);
    if (state.statusFilter !== "all" && summary.status !== state.statusFilter) {
      return false;
    }
    const tags = (w.canonicalTags || []).map((t) => String(t).toLowerCase());
    for (const reqTag of state.selectedTags) {
      if (!tags.includes(reqTag)) return false;
    }
    if (!lowerQ) return true;
    const titleMatch = (w.canonicalTitle || "").toLowerCase().includes(lowerQ);
    const authorMatch = (w.author || "").toLowerCase().includes(lowerQ);
    const tagMatch = tags.some((t) => t.includes(lowerQ) || (canonicalQueryTag && t === canonicalQueryTag));
    return titleMatch || authorMatch || tagMatch;
  });

  const filterCountEl = $("library-filter-count");
  if (filterCountEl) {
    filterCountEl.textContent =
      filtered.length === works.length
        ? `${works.length} ${works.length === 1 ? "title" : "titles"}`
        : `${filtered.length} / ${works.length} titles`;
  }

  if (filtered.length > 0 && !filtered.some((w) => w.workId === state.selectedWorkId)) {
    state.selectedWorkId = filtered[0].workId;
  } else if (filtered.length === 0) {
    state.selectedWorkId = null;
  }

  const grid = $("library-grid");
  const empty = $("library-empty");
  grid.classList.toggle("list-mode", state.libraryLayout === "list");
  grid.innerHTML = "";
  empty.hidden = works.length > 0;

  if (works.length > 0 && filtered.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching titles</h3><p>Try switching status filters, clearing tags, or searching with an EN/ID/romaji synonym.</p></div>`;
  } else {
    for (const work of filtered) {
      const summary = summaries.get(work.workId) || getWorkProgressSummary(work, progressList);
      const card = document.createElement("button");
      card.className = `work-card${work.workId === state.selectedWorkId ? " selected" : ""}`;
      card.setAttribute("aria-selected", String(work.workId === state.selectedWorkId));
      const bindingsCount = (work.sourceBindings || []).length;
      const safeCoverUrl = sanitizeSafeImageUrl(work.coverUrl);
      const coverHtml = safeCoverUrl
        ? `<img src="${escapeHtml(safeCoverUrl)}" alt="${escapeHtml(work.canonicalTitle)}" loading="lazy" />`
        : `<div class="work-cover-fallback">
             <span class="work-cover-fallback-meta">${escapeHtml((work.canonicalTags || [])[0] || "MSync")}</span>
             <span class="work-cover-fallback-title">${escapeHtml(work.canonicalTitle)}</span>
             <span class="work-cover-fallback-meta">${bindingsCount} ${bindingsCount === 1 ? "source" : "sources"}</span>
           </div>`;
      const unreadBadge =
        summary.unreadCount > 0 ? `<span class="work-unread-badge">${summary.unreadCount}</span>` : "";
      const subLine =
        summary.latestNum > 0
          ? `Ch. ${summary.latestNum} · ${summary.status.charAt(0).toUpperCase() + summary.status.slice(1)}`
          : work.author || (work.canonicalTags || []).slice(0, 3).join(" · ") || work.workId;
      card.innerHTML = `
        <div class="work-cover">
          ${coverHtml}
          ${unreadBadge}
          ${bindingsCount > 1 ? `<span class="work-badge">${bindingsCount} merged</span>` : ""}
        </div>
        <div style="min-width:0; flex:1;">
          <div class="work-title">${escapeHtml(work.canonicalTitle)}</div>
          <div class="work-sub">${escapeHtml(subLine)}</div>
        </div>
      `;
      card.addEventListener("click", () => {
        state.selectedWorkId = work.workId;
        renderLibrary();
      });
      card.addEventListener("dblclick", () => openWorkDetail(work));
      grid.appendChild(card);
    }
  }

  const selectedWork = filtered.find((w) => w.workId === state.selectedWorkId) || null;
  renderLibraryInspector(selectedWork, progressList);
  renderTopbarSubtitle();
  renderStatusFooter();
}

/* ---------- CANONICAL WORK MATCHER (AUTO-LINK, SUGGEST MERGE, REVERSIBLE SPLIT) ---------- */

function toCanonicalWorkPayload(w) {
  const bindings = (w.sourceBindings || []).map((b) => ({
    sourceId: Number.isFinite(Number(b.sourceId)) ? Math.trunc(Number(b.sourceId)) : 0,
    url: String(b.url || ""),
    ...(b.lang ? { lang: String(b.lang) } : {}),
  }));
  return {
    workId: String(w.workId),
    titles: {
      canonical: String(w.canonicalTitle || ""),
      localized: w.localizedTitles || {},
      alt: Array.isArray(w.altTitles) ? w.altTitles : [],
    },
    properties: {
      ...(w.originFormat ? { originFormat: w.originFormat } : {}),
      ...(w.originalLanguage ? { originalLanguage: w.originalLanguage } : {}),
      ...(w.publicationStatus ? { publicationStatus: w.publicationStatus } : {}),
      ...(w.demographic ? { demographic: w.demographic } : {}),
      ...(w.contentRating ? { contentRating: w.contentRating } : {}),
      ...(w.releaseYear ? { releaseYear: Number(w.releaseYear) } : {}),
      authors: w.author ? [String(w.author)] : [],
      artists: w.artist ? [String(w.artist)] : [],
    },
    canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
    externalIds: w.externalIds || {},
    sourceBindings: bindings,
    provenance: w.provenance || "SOURCE_RAW",
  };
}

function enrichActiveLibraryFromCatalog(catalogSnapshot) {
  if (!state.bridge) {
    showToast("Rust WASM is still loading…");
    return;
  }
  const works = getLibrary();
  const statusEl = $("catalog-enrich-status");
  if (!works.length) {
    if (statusEl) {
      statusEl.textContent = "Active profile library is empty — add or import titles first.";
      statusEl.hidden = false;
    }
    showToast("Active profile library is empty.");
    return;
  }
  try {
    const res = unwrapEnvelope(
      state.bridge.enrichWorksFromCatalog(
        JSON.stringify({
          works: works.map(toCanonicalWorkPayload),
          catalog: catalogSnapshot,
        }),
      ),
    );
    const enrichedById = new Map((res.works || []).map((cw) => [cw.workId, cw]));
    const updated = works.map((orig) => {
      const cw = enrichedById.get(orig.workId);
      if (!cw) return orig;
      return {
        ...orig,
        canonicalTitle: cw.titles?.canonical || orig.canonicalTitle,
        localizedTitles: cw.titles?.localized || orig.localizedTitles,
        altTitles: Array.isArray(cw.titles?.alt) ? cw.titles.alt : orig.altTitles,
        author: (cw.properties?.authors || [])[0] || orig.author || null,
        artist: (cw.properties?.artists || [])[0] || orig.artist || null,
        originFormat: cw.properties?.originFormat || orig.originFormat,
        originalLanguage: cw.properties?.originalLanguage || orig.originalLanguage,
        publicationStatus: cw.properties?.publicationStatus || orig.publicationStatus,
        demographic: cw.properties?.demographic || orig.demographic,
        contentRating: cw.properties?.contentRating || orig.contentRating,
        releaseYear: cw.properties?.releaseYear || orig.releaseYear,
        canonicalTags: Array.isArray(cw.canonicalTags) ? cw.canonicalTags : orig.canonicalTags,
        externalIds: cw.externalIds || orig.externalIds || {},
        provenance: cw.provenance || orig.provenance || "SOURCE_RAW",
      };
    });
    setLibrary(updated);
    renderLibrary();
    const totalEntries = Array.isArray(catalogSnapshot?.entries) ? catalogSnapshot.entries.length : 0;
    const msg = `Enriched ${res.enrichedCount} of ${works.length} title(s) locally from ${totalEntries} curated anchors.`;
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.hidden = false;
    }
    showToast(msg);
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Catalog enrichment failed: ${err.message}`;
      statusEl.hidden = false;
    }
    showToast(`Catalog enrichment failed: ${err.message}`);
  }
}

function mergeWorksIntoPrimary(primary, incoming) {
  const existingBindings = Array.isArray(primary.sourceBindings) ? primary.sourceBindings : [];
  const seenKeys = new Set(existingBindings.map(bindingKey));
  const mergedBindings = [...existingBindings];
  for (const b of incoming.sourceBindings || []) {
    const key = bindingKey(b);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      mergedBindings.push(b);
    }
  }

  const mergedIds = { ...(incoming.externalIds || {}), ...(primary.externalIds || {}) };
  for (const [k, v] of Object.entries(incoming.externalIds || {})) {
    if ((mergedIds[k] === undefined || mergedIds[k] === null || mergedIds[k] === "") && v !== undefined && v !== null && v !== "") {
      mergedIds[k] = v;
    }
  }

  const absorbedSnapshot = {
    workId: incoming.workId,
    canonicalTitle: incoming.canonicalTitle,
    author: incoming.author || null,
    artist: incoming.artist || null,
    coverUrl: incoming.coverUrl || null,
    canonicalTags: [...(incoming.canonicalTags || [])],
    externalIds: { ...(incoming.externalIds || {}) },
    sourceBindings: [...(incoming.sourceBindings || [])],
    mergedAtMs: Date.now(),
  };

  return {
    ...primary,
    author: primary.author || incoming.author || null,
    artist: primary.artist || incoming.artist || null,
    coverUrl: primary.coverUrl || incoming.coverUrl || null,
    canonicalTags: Array.from(new Set([...(primary.canonicalTags || []), ...(incoming.canonicalTags || [])])),
    externalIds: mergedIds,
    sourceBindings: mergedBindings,
    mergedFrom: [...(primary.mergedFrom || []), absorbedSnapshot],
  };
}

function upsertWorkWithCanonicalMatch(works, candidate) {
  const next = [...works];
  if (state.bridge && next.length > 0) {
    try {
      const firstBinding = (candidate.sourceBindings || [])[0];
      const candidateBinding =
        firstBinding && firstBinding.url && firstBinding.url !== "local"
          ? {
              sourceId: Number.isFinite(Number(firstBinding.sourceId)) ? Math.trunc(Number(firstBinding.sourceId)) : 0,
              url: String(firstBinding.url),
            }
          : null;
      const decision = unwrapEnvelope(
        state.bridge.matchCanonicalWork(
          JSON.stringify({
            existing: next.map(toCanonicalWorkPayload),
            candidateTitle: candidate.canonicalTitle || "",
            candidateAuthor: candidate.author || null,
            candidateIds: candidate.externalIds || {},
            candidateBinding,
          }),
        ),
      );
      if (decision.decision === "AUTO_LINK" && decision.workId) {
        const idx = next.findIndex((w) => w.workId === decision.workId);
        if (idx >= 0) {
          next[idx] = mergeWorksIntoPrimary(next[idx], candidate);
          return { works: next, action: "linked", target: next[idx] };
        }
      }
      if (decision.decision === "SUGGEST_MERGE" && decision.workId) {
        next.unshift(candidate);
        return { works: next, action: "suggested", target: candidate, suggestedWorkId: decision.workId };
      }
    } catch {
      // Fallback to direct insert if WASM match fails
    }
  }
  next.unshift(candidate);
  return { works: next, action: "added", target: candidate };
}

function findSuggestedDuplicatePairs(works) {
  if (!state.bridge || works.length < 2 || works.length > 200) return [];
  const payloads = works.map(toCanonicalWorkPayload);
  const pairs = [];
  const used = new Set();

  for (let i = 1; i < works.length; i++) {
    if (used.has(works[i].workId)) continue;
    const candidate = works[i];
    const prior = payloads.slice(0, i);
    try {
      const res = unwrapEnvelope(
        state.bridge.matchCanonicalWork(
          JSON.stringify({
            existing: prior,
            candidateTitle: candidate.canonicalTitle || "",
            candidateAuthor: candidate.author || null,
            candidateIds: candidate.externalIds || {},
            candidateBinding: null,
          }),
        ),
      );
      if ((res.decision === "SUGGEST_MERGE" || res.decision === "AUTO_LINK") && res.workId && !used.has(res.workId)) {
        const primary = works.find((w) => w.workId === res.workId);
        if (primary) {
          used.add(primary.workId);
          used.add(candidate.workId);
          pairs.push({ primary, duplicate: candidate, reason: res.decision });
        }
      }
    } catch {
      // ignore individual match failure
    }
  }
  return pairs;
}

function renderMergeSuggestionsBanner(works) {
  const banner = $("library-merge-banner");
  if (!banner) return;
  const pairs = findSuggestedDuplicatePairs(works);
  if (!pairs.length) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }

  banner.hidden = false;
  banner.innerHTML = `
    <div class="row-between">
      <div>
        <strong style="font-size:13.5px;">Possible Duplicate Works Detected (${pairs.length})</strong>
        <div class="muted" style="font-size:12.5px;">Matched via Rust <code>WorkMatcher</code>. Merges are reversible anytime in Work Detail.</div>
      </div>
    </div>
  `;

  for (const { primary, duplicate } of pairs.slice(0, 4)) {
    const row = document.createElement("div");
    row.className = "row-between";
    row.style.gap = "10px";
    row.style.paddingTop = "6px";
    row.innerHTML = `
      <span style="font-size:13px;">
        <strong>${escapeHtml(primary.canonicalTitle)}</strong>
        <span class="muted">↔</span>
        <strong>${escapeHtml(duplicate.canonicalTitle)}</strong>
        ${primary.author ? `<span class="muted">(${escapeHtml(primary.author)})</span>` : ""}
      </span>
      <button class="btn btn-primary btn-sm" data-merge-pair="1">Merge Works</button>
    `;
    row.querySelector("[data-merge-pair]").addEventListener("click", () => {
      const current = getLibrary();
      const pIdx = current.findIndex((w) => w.workId === primary.workId);
      const dIdx = current.findIndex((w) => w.workId === duplicate.workId);
      if (pIdx < 0 || dIdx < 0) return;
      const mergedPrimary = mergeWorksIntoPrimary(current[pIdx], current[dIdx]);
      const updated = current
        .map((w, idx) => (idx === pIdx ? mergedPrimary : w))
        .filter((_, idx) => idx !== dIdx);
      recordWorkSyncEvent({
        type: "WORK_MERGE",
        primaryWorkId: primary.workId,
        absorbedWorkId: duplicate.workId,
      });
      setLibrary(updated);
      renderLibrary();
      showToast(`Merged "${duplicate.canonicalTitle}" into "${primary.canonicalTitle}" (reversible)`);
    });
    banner.appendChild(row);
  }
}

function recordWorkSyncEvent(ev) {
  const profileId = getActiveProfile().profileId;
  const events = loadProfileWorkEvents(profileId);
  events.push({
    ...ev,
    timestamp: ev.timestamp || Date.now(),
  });
  saveProfileWorkEvents(profileId, events.slice(-200));
}

function splitMergedWork(workId) {
  const works = getLibrary();
  const idx = works.findIndex((w) => w.workId === workId);
  if (idx < 0) return;
  const work = works[idx];

  if (Array.isArray(work.mergedFrom) && work.mergedFrom.length > 0) {
    const remainingHistory = work.mergedFrom.slice(0, -1);
    const restored = work.mergedFrom[work.mergedFrom.length - 1];
    const restoredKeys = new Set((restored.sourceBindings || []).map(bindingKey));
    const keptBindings = (work.sourceBindings || []).filter((b) => !restoredKeys.has(bindingKey(b)));
    const updatedPrimary = {
      ...work,
      sourceBindings: keptBindings.length > 0 ? keptBindings : work.sourceBindings,
      mergedFrom: remainingHistory,
    };
    const restoredWorkId = restored.workId || `msw_split_${Date.now().toString(36)}`;
    const nextWorks = [...works];
    nextWorks[idx] = updatedPrimary;
    nextWorks.splice(idx + 1, 0, {
      workId: restoredWorkId,
      canonicalTitle: restored.canonicalTitle || work.canonicalTitle,
      author: restored.author || work.author || null,
      artist: restored.artist || null,
      coverUrl: restored.coverUrl || work.coverUrl || null,
      canonicalTags: restored.canonicalTags || [],
      externalIds: restored.externalIds || {},
      sourceBindings: restored.sourceBindings || [],
    });
    const moved = (restored.sourceBindings || [])[0] || { sourceId: 0, url: `/work/${restoredWorkId}` };
    recordWorkSyncEvent({
      type: "WORK_SPLIT",
      primaryWorkId: work.workId,
      absorbedWorkId: restoredWorkId,
      splitWorkId: restoredWorkId,
      splitTitle: restored.canonicalTitle || work.canonicalTitle,
      manga: { source: Number(moved.sourceId) || 0, url: String(moved.url || `/work/${restoredWorkId}`) },
    });
    setLibrary(nextWorks);
    renderLibrary();
    openWorkDetail(updatedPrimary);
    showToast(`Split "${restored.canonicalTitle}" back into its own work`);
    return;
  }

  if (Array.isArray(work.sourceBindings) && work.sourceBindings.length > 1) {
    const movedBinding = work.sourceBindings[work.sourceBindings.length - 1];
    const updatedPrimary = {
      ...work,
      sourceBindings: work.sourceBindings.slice(0, -1),
    };
    const splitWork = {
      workId: `msw_split_${Date.now().toString(36)}`,
      canonicalTitle: `${work.canonicalTitle} (${movedBinding.provider || `Source ${movedBinding.sourceId}`})`,
      author: work.author || null,
      coverUrl: work.coverUrl || null,
      canonicalTags: [...(work.canonicalTags || [])],
      externalIds: {},
      sourceBindings: [movedBinding],
    };
    recordWorkSyncEvent({
      type: "WORK_SPLIT",
      primaryWorkId: work.workId,
      splitWorkId: splitWork.workId,
      splitTitle: splitWork.canonicalTitle,
      manga: { source: Number(movedBinding.sourceId) || 0, url: String(movedBinding.url || `/work/${splitWork.workId}`) },
    });
    const nextWorks = [...works];
    nextWorks[idx] = updatedPrimary;
    nextWorks.splice(idx + 1, 0, splitWork);
    setLibrary(nextWorks);
    renderLibrary();
    openWorkDetail(updatedPrimary);
    showToast(`Split source binding into "${splitWork.canonicalTitle}"`);
  }
}


function openWorkDetail(work, { autoLoadChapters = false } = {}) {
  state.detailWorkId = work.workId;
  state.detailWork = work;
  $("detail-title").textContent = work.canonicalTitle;
  $("detail-work-id").textContent = work.workId;

  const ext = $("detail-external-ids");
  ext.innerHTML = "";
  const ids = work.externalIds || {};
  for (const [k, v] of Object.entries(ids)) {
    if (v !== null && v !== undefined && v !== "") {
      const b = document.createElement("span");
      b.className = "tag-badge sage";
      b.textContent = `${k.toUpperCase()}: ${v}`;
      ext.appendChild(b);
    }
  }

  const tagsEl = $("detail-tags");
  tagsEl.innerHTML = "";
  for (const t of work.canonicalTags || []) {
    const b = document.createElement("span");
    b.className = "tag-badge";
    b.textContent = t;
    tagsEl.appendChild(b);
  }

  $("detail-bindings").textContent = JSON.stringify(work.sourceBindings || [], null, 2);

  const inLibrary = getLibrary().some((w) => w.workId === work.workId);
  $("btn-detail-delete").hidden = !inLibrary;

  const canSplit =
    inLibrary &&
    ((Array.isArray(work.mergedFrom) && work.mergedFrom.length > 0) ||
      (Array.isArray(work.sourceBindings) && work.sourceBindings.length > 1));
  $("btn-detail-split").hidden = !canSplit;

  const onlineBinding = getOnlineProviderBinding(work);
  const chaptersWrap = $("detail-chapters-wrap");
  const chaptersList = $("detail-chapters-list");
  const chaptersStatus = $("detail-chapters-status");
  chaptersList.innerHTML = "";
  chaptersStatus.hidden = true;
  chaptersWrap.hidden = !onlineBinding;

  $("modal-work-detail").classList.add("open");
  if (onlineBinding && autoLoadChapters) {
    loadWorkOnlineChapters(work, onlineBinding);
  }
}


/* ---------- MIGRATE (.tachibk) + NORMALIZER LAB ---------- */
async function handleTachibkFile(file) {
  if (!state.bridge) {
    showToast("Rust WASM is still loading…");
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const data = unwrapEnvelope(state.bridge.importTachibkBytes(bytes, state.deviceId, Date.now()));
    const coverByWorkId = new Map();
    const coverByUrl = new Map();
    for (const op of data.syncOps || []) {
      const thumb = op?.mangaMeta?.thumbnailUrl;
      if (!thumb) continue;
      if (op.mangaMeta.workId && !coverByWorkId.has(op.mangaMeta.workId)) {
        coverByWorkId.set(op.mangaMeta.workId, thumb);
      }
      if (op.manga?.url && !coverByUrl.has(op.manga.url)) {
        coverByUrl.set(op.manga.url, thumb);
      }
    }
    const normalizedWorks = (data.works || []).map((w) => {
      const bindings = Array.isArray(w.sourceBindings) ? w.sourceBindings : [];
      const bindingCover = bindings.map((b) => coverByUrl.get(b.url)).find(Boolean) || null;
      return {
        workId: w.workId,
        canonicalTitle: w.titles?.canonical || w.canonicalTitle || "Untitled",
        author: (w.properties?.authors || [])[0] || w.author || null,
        artist: (w.properties?.artists || [])[0] || w.artist || null,
        coverUrl: w.coverUrl || coverByWorkId.get(w.workId) || bindingCover || null,
        canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
        externalIds: w.externalIds || {},
        sourceBindings: bindings,
      };
    });
    state.pendingTachibk = { ...data, works: normalizedWorks };
    $("tachibk-summary-text").textContent =
      `${normalizedWorks.length} Canonical Works (${data.importedMangaCount} manga entries merged, ${data.importedChapterProgressCount} chapters, ${data.importedHistoryCount} history)`;
    $("tachibk-preview-json").textContent = JSON.stringify(
      normalizedWorks.slice(0, 5).map((w) => ({
        workId: w.workId,
        title: w.canonicalTitle,
        externalIds: w.externalIds,
        sources: w.sourceBindings.length,
        tags: w.canonicalTags,
      })),
      null,
      2,
    );
    $("tachibk-result").hidden = false;
    showToast(`Decoded ${file.name} in Rust WASM!`);
  } catch (err) {
    showToast(`Failed to decode .tachibk: ${err.message}`);
  }
}

function updateNormalizerLab() {
  if (!state.bridge) return;
  try {
    const tagRes = unwrapEnvelope(state.bridge.canonicalizeTag($("input-norm-tag").value));
    $("out-norm-tag").textContent = JSON.stringify(tagRes, null, 2);
  } catch (err) {
    $("out-norm-tag").textContent = err.message;
  }
  try {
    const chRes = unwrapEnvelope(state.bridge.parseChapterNumber($("input-norm-chapter").value));
    $("out-norm-chapter").textContent = JSON.stringify(chRes, null, 2);
  } catch (err) {
    $("out-norm-chapter").textContent = err.message;
  }
}

/* ---------- MULTI-PROFILE VAULT & STEALTH PIN ---------- */
function renderVault() {
  if (!state.session) return;
  const list = $("vault-profile-list");
  list.innerHTML = "";
  const active = state.session.activeProfile;
  const visible = state.session.visibleProfiles;

  const copyProfileId = async (profileId) => {
    try {
      await navigator.clipboard.writeText(profileId);
      showToast(`Copied Sync ID: ${profileId}`);
    } catch {
      prompt("Copy Sync Namespace ID:", profileId);
    }
  };

  for (const prof of visible) {
    const isActive = prof.profileId === active.profileId;
    const item = document.createElement("div");
    item.className = `profile-item${isActive ? " active" : ""}`;
    const lockBadge = prof.authPolicy === "NONE" ? "Open" : "PIN Locked";
    const e2eBadge = prof.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : "";
    const idRow =
      prof.profileId !== "default"
        ? `<div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(prof.profileId)}</div>`
        : "";
    item.innerHTML = `
      <div>
        <div style="font-weight:600;">${escapeHtml(prof.displayName)}</div>
        <div class="row" style="margin-top:4px; gap:6px;">
          <span class="tag-badge">${lockBadge}</span>
          <span class="tag-badge">${escapeHtml(prof.nsfwPolicy)}</span>
          ${e2eBadge}
        </div>
        ${idRow}
      </div>
      <div class="row" style="gap:6px;">
        ${prof.profileId !== "default" ? `<button class="btn btn-sm btn-ghost" data-copy-id="${escapeHtml(prof.profileId)}">Copy ID</button>` : ""}
        ${
          isActive
            ? `<span class="tag-badge accent">Active</span>`
            : `<button class="btn btn-sm" data-switch-prof="1">${prof.authPolicy === "NONE" ? "Switch" : "Unlock"}</button>`
        }
      </div>
    `;
    const copyBtn = item.querySelector("[data-copy-id]");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => copyProfileId(prof.profileId));
    }
    const switchBtn = item.querySelector("[data-switch-prof]");
    if (switchBtn) {
      switchBtn.addEventListener("click", () => {
        if (prof.authPolicy === "NONE") {
          state.session.switchToOpenProfile(prof.profileId);
          saveRegistry(state.session.registry);
          onActiveProfileChanged();
          showToast(`Switched to ${prof.displayName}`);
        } else {
          openPinModal();
        }
      });
    }
    list.appendChild(item);
  }

  // If currently inside a stealth hidden profile, show an ephemeral banner with Copy ID & Lock buttons
  if (active.isHidden) {
    const stealthCard = document.createElement("div");
    stealthCard.className = "profile-item active";
    stealthCard.innerHTML = `
      <div>
        <div style="font-weight:600;">${escapeHtml(active.displayName)} (Stealth Session)</div>
        <div class="row" style="margin-top:4px; gap:6px;">
          <span class="tag-badge accent">Hidden Vault</span>
          <span class="tag-badge amber">Auto-locks on tab switch</span>
          ${active.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : ""}
        </div>
        <div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(active.profileId)}</div>
      </div>
      <div class="row" style="gap:6px;">
        <button class="btn btn-sm btn-ghost" data-copy-stealth="1">Copy ID</button>
        <button class="btn btn-sm" id="btn-lock-stealth-inline">Lock Now</button>
      </div>
    `;
    stealthCard.querySelector("[data-copy-stealth]").addEventListener("click", () => copyProfileId(active.profileId));
    stealthCard.querySelector("#btn-lock-stealth-inline").addEventListener("click", lockToSafeProfile);
    list.prepend(stealthCard);
  }
}

function onActiveProfileChanged() {
  resetReaderOnProfileSwitch();
  hydrateReaderPrefs();
  renderProfileHeader();
  renderLibrary();
  renderVault();
  hydrateSyncForm();
  renderOfflineCbzShelf();
  renderPortablePluginsPanel();
}

function lockToSafeProfile() {
  if (!state.session) return;
  if (state.session.onAppBackground()) {
    saveRegistry(state.session.registry);
    document.body.classList.remove("privacy-shield");
    onActiveProfileChanged();
    showToast("Vault locked — returned to Main profile");
  }
}

function openPinModal() {
  state.pinBuffer = "";
  $("pin-error").textContent = "";
  renderPinDots();
  $("modal-pin").classList.add("open");
}

function renderPinDots() {
  const wrap = $("pin-dots");
  const len = Math.max(4, state.pinBuffer.length);
  wrap.innerHTML = "";
  for (let i = 0; i < len; i++) {
    const dot = document.createElement("span");
    dot.className = `pin-dot${i < state.pinBuffer.length ? " filled" : ""}`;
    wrap.appendChild(dot);
  }
}

function submitPinUnlock() {
  if (!state.session || state.pinBuffer.length < 4) {
    $("pin-error").textContent = "Enter at least 4 digits.";
    return;
  }
  try {
    const unlocked = state.session.unlockByPin(state.pinBuffer);
    if (unlocked) {
      saveRegistry(state.session.registry);
      $("modal-pin").classList.remove("open");
      state.pinBuffer = "";
      onActiveProfileChanged();
      showToast(`Unlocked profile: ${unlocked.displayName}`);
    } else {
      state.pinBuffer = "";
      renderPinDots();
      $("pin-error").textContent = "Invalid PIN.";
    }
  } catch (err) {
    $("pin-error").textContent = err.message;
  }
}



const appCtx = {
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
  mergeWorksIntoPrimary,
  upsertWorkWithCanonicalMatch,
  openWorkDetail,
};

const reader = createReaderManager(appCtx);
const sync = createSyncManager(appCtx);
const plugins = createPluginsManager(appCtx);
appCtx.reader = reader;
appCtx.sync = sync;
appCtx.plugins = plugins;

const {
  openCbzBytes,
  openCbzFile,
  resetReaderOnProfileSwitch,
  renderOfflineCbzShelf,
  openLooseFolderFiles,
  packLooseFolderToCbz,
  hydrateReaderPrefs,
  saveAndApplyReaderPrefs,
  openQueuedChapter,
  persistReaderProgress,
  renderReaderStage,
  stepReader,
} = reader;

const {
  startGlcOAuthSignIn,
  handleGlcOAuthCallbackOnBoot,
  signOutAndRevokeGlcOAuth,
  updateSyncBackendFields,
  hydrateSyncForm,
  readSyncForm,
  runSyncDryRun,
  pushSyncSnapshot,
  pullSyncPeers,
} = sync;

const {
  hydrateProviderForm,
  loadWorkOnlineChapters,
  listSuwayomiSources,
  searchProvider,
  renderPortablePluginsPanel,
  addSignedPluginRepo,
  refreshAllPluginRepos,
  importLocalPluginBundleFile,
  searchPortablePlugin,
} = plugins;

/* ---------- EVENT WIRING ---------- */
function bindEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  $("btn-theme-toggle").addEventListener("click", () => {
    const isPaper = document.documentElement.getAttribute("data-theme") === "paper";
    applyTheme(isPaper ? "charcoal" : "paper");
  });

  $("library-search").addEventListener("input", (ev) => {
    state.searchQuery = ev.target.value;
    renderLibrary();
  });

  document.querySelectorAll(".status-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.statusFilter = btn.dataset.status || "all";
      document.querySelectorAll(".status-pill").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      renderLibrary();
    });
  });

  document.querySelectorAll(".icon-toggle-btn[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.libraryLayout = btn.dataset.layout === "list" ? "list" : "grid";
      document.querySelectorAll(".icon-toggle-btn[data-layout]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      renderLibrary();
    });
  });

  const openSelectedWorkDetail = () => {
    const work = getLibrary().find((w) => w.workId === state.selectedWorkId);
    if (work) openWorkDetail(work, { autoLoadChapters: true });
  };
  $("btn-inspector-full")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-read")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-mark-next")?.addEventListener("click", markNextChapterReadForSelected);
  $("btn-status-sync")?.addEventListener("click", () => switchView("vault"));

  $("btn-goto-migrate").addEventListener("click", () => switchView("migrate"));
  $("btn-empty-migrate").addEventListener("click", () => switchView("migrate"));
  $("btn-empty-reader").addEventListener("click", () => switchView("reader"));

  const exportActiveProfileTachibk = () => {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const works = getLibrary();
    if (!works.length) {
      showToast("Active profile library is empty — nothing to export.");
      return;
    }
    try {
      const bytes = state.bridge.exportTachibkBytes(JSON.stringify(works), Date.now());
      const blob = new Blob([bytes], { type: "application/gzip" });
      const url = URL.createObjectURL(blob);
      const safeName = getActiveProfile().displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "profile";
      const dateStr = new Date().toISOString().slice(0, 10);
      const a = document.createElement("a");
      a.href = url;
      a.download = `msync-${safeName}-${dateStr}.tachibk`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`Exported ${works.length} titles to .tachibk (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
    } catch (err) {
      showToast(`Export failed: ${err.message}`);
    }
  };
  $("btn-export-tachibk").addEventListener("click", exportActiveProfileTachibk);
  $("btn-migrate-export").addEventListener("click", exportActiveProfileTachibk);

  $("btn-add-manual-work").addEventListener("click", () => {
    const title = prompt("Manga / Manhwa title:");
    if (!title || !title.trim()) return;
    const rawTags = (prompt("Tags (comma-separated, e.g. aksi, komedi, isekai):") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const canonicalTags = rawTags.map((t) => {
      try {
        return state.bridge ? unwrapEnvelope(state.bridge.canonicalizeTag(t)).id : t.toLowerCase();
      } catch {
        return t.toLowerCase();
      }
    });
    const candidate = {
      workId: `msw_${Date.now().toString(36)}`,
      canonicalTitle: title.trim(),
      canonicalTags: Array.from(new Set(canonicalTags)),
      externalIds: {},
      sourceBindings: [{ provider: "manual", url: "local" }],
    };
    const res = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
    setLibrary(res.works);
    renderLibrary();
    showToast(
      res.action === "suggested"
        ? `Added "${title.trim()}" — possible duplicate detected`
        : `Added "${title.trim()}"`,
    );
  });

  // Reader events
  $("input-cbz-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) openCbzFile(ev.target.files[0]);
    ev.target.value = "";
  });
  $("input-folder-files").addEventListener("change", (ev) => {
    if (ev.target.files?.length) openLooseFolderFiles(ev.target.files);
    ev.target.value = "";
  });
  $("btn-reader-pack-cbz").addEventListener("click", packLooseFolderToCbz);
  $("reader-mode").addEventListener("change", (ev) => {
    state.reader.mode = ev.target.value;
    renderReaderStage();
  });
  $("btn-reader-prev").addEventListener("click", () => stepReader(-1));
  $("btn-reader-next").addEventListener("click", () => stepReader(1));
  $("reader-range").addEventListener("input", (ev) => {
    state.reader.pageIndex = Number(ev.target.value);
    persistReaderProgress();
    renderReaderStage();
  });
  $("btn-reader-fullscreen").addEventListener("click", () => {
    const stage = $("reader-stage");
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen?.();
  });

  const readerStage = $("reader-stage");
  readerStage.addEventListener("dragover", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.add("dragover");
  });
  readerStage.addEventListener("dragleave", () => $("cbz-dropzone")?.classList.remove("dragover"));
  readerStage.addEventListener("drop", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.remove("dragover");
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length === 1 && /\.(cbz|zip)$/i.test(files[0].name)) {
      openCbzFile(files[0]);
    } else {
      openLooseFolderFiles(files);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (state.activeView !== "reader" || !state.reader.urls.length) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "ArrowRight") stepReader(state.reader.mode === "ltr" ? 1 : -1);
    else if (e.key === "ArrowLeft") stepReader(state.reader.mode === "ltr" ? -1 : 1);
    else if (e.key === " ") {
      e.preventDefault();
      stepReader(1);
    } else if (e.key.toLowerCase() === "f") {
      $("btn-reader-fullscreen").click();
    }
  });

  // Migrate events
  $("input-tachibk-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) handleTachibkFile(ev.target.files[0]);
    ev.target.value = "";
  });
  const tDrop = $("tachibk-dropzone");
  tDrop.addEventListener("dragover", (e) => {
    e.preventDefault();
    tDrop.classList.add("dragover");
  });
  tDrop.addEventListener("dragleave", () => tDrop.classList.remove("dragover"));
  tDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    tDrop.classList.remove("dragover");
    if (e.dataTransfer?.files?.[0]) handleTachibkFile(e.dataTransfer.files[0]);
  });

  $("btn-commit-tachibk").addEventListener("click", () => {
    if (!state.pendingTachibk) return;
    const profileId = getActiveProfile().profileId;
    let current = getLibrary();
    const existingIds = new Set(current.map((w) => w.workId));
    let added = 0;
    let linked = 0;
    for (const work of state.pendingTachibk.works) {
      if (existingIds.has(work.workId)) continue;
      const res = upsertWorkWithCanonicalMatch(current, work);
      current = res.works;
      if (res.action === "linked") {
        linked += 1;
      } else {
        existingIds.add(work.workId);
        added += 1;
      }
    }
    setLibrary(current);

    // Hydrate imported backupChapters & backupHistory into active profile progress store
    // (preserving newer local progress) so Sync v1 push propagates full reading history.
    const progressMap = loadProfileProgress(profileId);
    let chaptersImported = 0;
    let historyImported = 0;
    for (const op of state.pendingTachibk.syncOps || []) {
      const chName = op.chapter?.name || op.chapter?.url;
      if (!chName) continue;
      const mangaTitle = op.mangaMeta?.title || "";
      const progressKey = mangaTitle && !chName.includes(mangaTitle) ? `${mangaTitle} — ${chName}` : chName;
      const prev = progressMap[progressKey];
      const prevTs = typeof prev === "number" ? 0 : Number(prev?.updatedAt) || 0;
      const opTs = Number(op.readAtMs ?? op.timestamp) || 0;

      if (op.type === "CHAPTER_PROGRESS") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : {}),
            page: Number(op.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(op.read),
            bookmark: Boolean(op.bookmark),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            chapterNumber:
              typeof op.chapter?.chapterNumber === "number" ? op.chapter.chapterNumber : prev?.chapterNumber,
            updatedAt: opTs || Date.now(),
          };
          chaptersImported += 1;
        }
      } else if (op.type === "HISTORY_UPSERT") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : { page: 0, total: 0, read: false }),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            readAtMs: Number(op.readAtMs) || opTs || Date.now(),
            readDurationMs: Number(op.readDurationMs) || prev?.readDurationMs || 0,
            updatedAt: Math.max(prevTs, opTs || Date.now()),
          };
          historyImported += 1;
        }
      }
    }
    if (chaptersImported > 0 || historyImported > 0) {
      saveProfileProgress(profileId, progressMap);
    }

    state.pendingTachibk = null;
    $("tachibk-result").hidden = true;
    renderLibrary();
    switchView("library");
    const progressSuffix =
      chaptersImported > 0 || historyImported > 0
        ? `, ${chaptersImported} chapter progress, ${historyImported} history`
        : "";
    showToast(
      linked > 0
        ? `Imported ${added} new + auto-linked ${linked} work(s)${progressSuffix}`
        : `Imported ${added} canonical work(s)${progressSuffix} into ${getActiveProfile().displayName}`,
    );
  });

  $("input-norm-tag").addEventListener("input", updateNormalizerLab);
  $("input-norm-chapter").addEventListener("input", updateNormalizerLab);

  $("btn-enrich-builtin-catalog").addEventListener("click", async () => {
    try {
      const res = await fetch("./catalog/anchor-snapshot.json");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const snapshot = await res.json();
      enrichActiveLibraryFromCatalog(snapshot);
    } catch (err) {
      showToast(`Failed to load built-in anchor snapshot: ${err.message}`);
    }
  });

  $("input-custom-catalog").addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const snapshot = JSON.parse(await file.text());
      enrichActiveLibraryFromCatalog(snapshot);
    } catch (err) {
      showToast(`Invalid catalog snapshot JSON: ${err.message}`);
    }
  });

  // Provider events
  $("prov-type").addEventListener("change", () => {
    const isSuwayomi = $("prov-type").value === "suwayomi";
    $("prov-source-wrap").hidden = !isSuwayomi;
    $("btn-prov-list-sources").hidden = !isSuwayomi;
    if (!isSuwayomi) $("prov-sources-list").hidden = true;
  });
  $("btn-prov-save").addEventListener("click", () => {
    saveProviderConfig({
      type: $("prov-type").value,
      baseUrl: $("prov-url").value.trim(),
      sourceId: $("prov-source-id").value.trim(),
      authHeader: $("prov-auth").value.trim(),
    });
    showToast("Provider configuration saved");
  });
  $("btn-prov-search").addEventListener("click", searchProvider);
  $("btn-prov-list-sources").addEventListener("click", listSuwayomiSources);

  // Portable Non-APK Source Plugins (BYOR) events
  $("btn-plugin-add-repo")?.addEventListener("click", addSignedPluginRepo);
  $("btn-plugin-refresh-repos")?.addEventListener("click", refreshAllPluginRepos);
  $("btn-plugin-search")?.addEventListener("click", searchPortablePlugin);
  $("plugin-search-query")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      searchPortablePlugin();
    }
  });
  $("input-local-plugin-bundle")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (file) await importLocalPluginBundleFile(file);
  });

  // Profile & Stealth PIN events
  $("btn-open-downloads")?.addEventListener("click", () => $("modal-downloads")?.classList.add("open"));
  $("btn-close-downloads")?.addEventListener("click", () => $("modal-downloads")?.classList.remove("open"));
  $("btn-open-pin-pad").addEventListener("click", openPinModal);
  $("btn-pin-topbar").addEventListener("click", openPinModal);
  $("btn-vault-pin-pad").addEventListener("click", openPinModal);
  $("btn-close-pin").addEventListener("click", () => $("modal-pin").classList.remove("open"));
  $("btn-quick-lock").addEventListener("click", lockToSafeProfile);

  $("pin-grid").addEventListener("click", (ev) => {
    const digit = ev.target.closest("[data-digit]")?.dataset.digit;
    if (digit !== undefined && state.pinBuffer.length < 12) {
      state.pinBuffer += digit;
      $("pin-error").textContent = "";
      renderPinDots();
    }
  });
  $("pin-clear").addEventListener("click", () => {
    state.pinBuffer = "";
    $("pin-error").textContent = "";
    renderPinDots();
  });
  $("pin-submit").addEventListener("click", submitPinUnlock);

  $("btn-open-create-profile").addEventListener("click", () => {
    $("create-profile-error").hidden = true;
    $("new-prof-name").value = "";
    $("new-prof-id").value = "";
    $("new-prof-pin").value = "";
    $("modal-create-profile").classList.add("open");
  });
  $("btn-close-create-profile").addEventListener("click", () =>
    $("modal-create-profile").classList.remove("open"),
  );
  $("btn-submit-create-profile").addEventListener("click", () => {
    if (!state.session) return;
    const displayName = $("new-prof-name").value.trim();
    const customProfileId = $("new-prof-id").value.trim();
    const pin = $("new-prof-pin").value.trim();
    const nsfwPolicy = $("new-prof-nsfw").value;
    const isHidden = $("new-prof-hidden").checked;
    const e2eEncryptedSync = $("new-prof-e2e").checked;

    if (!displayName) {
      $("create-profile-error").textContent = "Display name is required.";
      $("create-profile-error").hidden = false;
      return;
    }
    if (isHidden && pin.length < 4) {
      $("create-profile-error").textContent = "Stealth hidden profiles require a PIN (min 4 digits).";
      $("create-profile-error").hidden = false;
      return;
    }

    try {
      const createdId = state.session.addProfile({
        displayName,
        ...(customProfileId ? { profileId: customProfileId } : {}),
        pin: pin || null,
        allowNsfw: nsfwPolicy !== "BLOCK",
        isHidden,
        flagSecure: Boolean(pin || isHidden),
        autoLockSeconds: pin || isHidden ? 60 : 0,
        e2eEncryptedSync,
      });
      saveRegistry(state.session.registry);
      $("modal-create-profile").classList.remove("open");
      renderVault();
      showToast(
        isHidden
          ? `Stealth profile created (ID: ${createdId})`
          : `Created profile "${displayName}" (${createdId})`,
      );
    } catch (err) {
      $("create-profile-error").textContent = err.message;
      $("create-profile-error").hidden = false;
    }
  });

  // Work detail modal
  $("btn-close-detail").addEventListener("click", () => $("modal-work-detail").classList.remove("open"));
  $("btn-detail-open-reader").addEventListener("click", () => {
    $("modal-work-detail").classList.remove("open");
    switchView("reader");
  });
  $("btn-detail-load-chapters").addEventListener("click", () => {
    const work = getLibrary().find((w) => w.workId === state.detailWorkId) || state.detailWork;
    if (!work) return;
    const binding = getOnlineProviderBinding(work);
    if (binding) loadWorkOnlineChapters(work, binding);
  });
  $("btn-detail-split").addEventListener("click", () => {
    if (!state.detailWorkId) return;
    splitMergedWork(state.detailWorkId);
  });
  $("btn-detail-delete").addEventListener("click", () => {
    if (!state.detailWorkId) return;
    setLibrary(getLibrary().filter((w) => w.workId !== state.detailWorkId));
    $("modal-work-detail").classList.remove("open");
    renderLibrary();
    showToast("Removed title from active profile");
  });

  // Privacy curtain & auto-lock on tab switch
  $("btn-toggle-privacy-shield").addEventListener("click", () => {
    document.body.classList.add("privacy-shield");
  });
  $("btn-dismiss-curtain").addEventListener("click", () => {
    document.body.classList.remove("privacy-shield");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state.session) {
      const locked = state.session.onAppBackground();
      if (locked) {
        saveRegistry(state.session.registry);
        onActiveProfileChanged();
      }
    }
  });

  // Reader ergonomics & chapter queue events
  $("reader-dim")?.addEventListener("input", (ev) => {
    saveAndApplyReaderPrefs({ dimPercent: Number(ev.target.value) });
  });
  $("reader-tint")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tint: ev.target.value });
  });
  $("reader-tap-zone")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tapZone: ev.target.value });
  });
  $("reader-crop")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ autoCropMargins: Boolean(ev.target.checked) });
  });
  $("reader-preload")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ preloadNextChapter: Boolean(ev.target.checked) });
  });
  $("btn-reader-prev-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex - 1);
  });
  $("btn-reader-next-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex + 1);
  });

  // Sync & GLC Drive OAuth2 / PKCE events
  $("sync-backend").addEventListener("change", updateSyncBackendFields);
  $("btn-glc-oauth-signin")?.addEventListener("click", startGlcOAuthSignIn);
  $("btn-glc-oauth-signout")?.addEventListener("click", signOutAndRevokeGlcOAuth);
  $("btn-sync-save").addEventListener("click", () => {
    saveProfileSyncConfig(getActiveProfile().profileId, readSyncForm());
    renderStatusFooter();
    showToast("Sync settings saved for active profile");
  });
  $("btn-sync-dryrun").addEventListener("click", runSyncDryRun);
  $("btn-sync-pull").addEventListener("click", pullSyncPeers);
  $("btn-sync-push").addEventListener("click", pushSyncSnapshot);
}

/* ---------- BOOTSTRAP ---------- */
async function boot() {
  applyTheme(loadTheme());
  hydrateProviderForm();
  bindEvents();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  try {
    state.bridge = await loadMsyncWasm();
    state.session = new ProfileSessionController(
      state.bridge,
      loadRegistry(),
      (privacyEnabled) => {
        if (!privacyEnabled) document.body.classList.remove("privacy-shield");
      },
    );
    $("wasm-dot").classList.add("ready");
    $("wasm-label").textContent = "Rust WASM Ready";
    onActiveProfileChanged();
    renderStatusFooter();
    updateNormalizerLab();
    await handleGlcOAuthCallbackOnBoot();
  } catch (err) {
    $("wasm-dot").classList.add("error");
    $("wasm-label").textContent = `WASM load error`;
    showToast(`Failed to load Rust WASM: ${err.message}`);
  }
}

boot();

