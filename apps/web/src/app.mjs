import {
  ProfileSessionController,
  MsyncSyncClient,
  SuwayomiProvider,
  KomgaProvider,
  SourcePluginClient,
  GlcOAuthPkceClient,
  DEFAULT_GLC_OAUTH_CONFIG,
} from "../../../packages/core-ts/src/index.mjs";
import { loadMsyncWasm, unwrapEnvelope } from "./wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
  computeReaderOverlayStyle,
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
  loadProfileReaderPrefs,
  saveProfileReaderPrefs,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  loadProviderConfig,
  saveProviderConfig,
  loadProfilePluginRepos,
  saveProfilePluginRepos,
  loadProfileInstalledPlugins,
  saveProfileInstalledPlugins,
} from "./store.mjs";
import {
  saveCbzForProfile,
  listCbzForProfile,
  loadCbzRecord,
  deleteCbzRecord,
} from "./cbzStore.mjs";

const VIEW_TITLES = {
  library: "Library",
  reader: "CBZ Reader",
  migrate: "Migrate",
  sources: "Sources",
  vault: "Vault & Sync",
};

const GLC_PKCE_SESSION_KEY = "msync.v1.glcPkcePending";

/**
 * Returns a fetch-compatible HTTP function. When running inside MSync Desktop (Tauri v2),
 * routes external HTTP(S) requests through the native Rust `msync_native_fetch` command
 * so Suwayomi, Komga, WebDAV, GLC Drive, and S3/R2 work with zero browser CORS friction.
 */
function getRuntimeHttpFetch() {
  const tauriInvoke = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke;
  if (typeof tauriInvoke !== "function") {
    return window.fetch.bind(window);
  }
  return async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const headers = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else {
        Object.assign(headers, init.headers);
      }
    }
    let bodyBase64 = null;
    if (init.body instanceof Uint8Array) {
      bodyBase64 = bytesToBase64(init.body);
    } else if (typeof init.body === "string") {
      bodyBase64 = bytesToBase64(new TextEncoder().encode(init.body));
    }
    const resp = await tauriInvoke("msync_native_fetch", {
      req: { url: String(url), method, headers, bodyBase64 },
    });
    const rawBytes = Uint8Array.from(atob(resp.bodyBase64 || ""), (c) => c.charCodeAt(0));
    const text = new TextDecoder().decode(rawBytes);
    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () => rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
      blob: async () => new Blob([rawBytes], { type: resp.contentType || "application/octet-stream" }),
    };
  };
}

const state = {
  bridge: null,
  session: null,
  deviceId: getOrCreateDeviceId(),
  activeView: "library",
  searchQuery: "",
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

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeSafeImageUrl(rawUrl) {
  const value = String(rawUrl ?? "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value) || /^blob:/i.test(value)) {
    return value;
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif|bmp);base64,/i.test(value)) {
    return value;
  }
  return "";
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

  // Render Tag Chips
  const rail = $("library-tag-rail");
  const allChipIds = new Set([...state.selectedTags, ...recommended.map((t) => t.id)]);
  rail.innerHTML = "";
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

  // Filter works
  const lowerQ = q.toLowerCase();
  const filtered = works.filter((w) => {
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

  const grid = $("library-grid");
  const empty = $("library-empty");
  grid.innerHTML = "";
  empty.hidden = works.length > 0;

  if (works.length > 0 && filtered.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching titles</h3><p>Try clearing tag filters or searching with an EN/ID/romaji synonym.</p></div>`;
  } else {
    for (const work of filtered) {
      const card = document.createElement("button");
      card.className = "work-card";
      const bindingsCount = (work.sourceBindings || []).length;
      const safeCoverUrl = sanitizeSafeImageUrl(work.coverUrl);
      const coverHtml = safeCoverUrl
        ? `<img src="${escapeHtml(safeCoverUrl)}" alt="${escapeHtml(work.canonicalTitle)}" loading="lazy" />`
        : `<div class="work-cover-fallback">
             <span class="work-cover-fallback-meta">${escapeHtml((work.canonicalTags || [])[0] || "MSync")}</span>
             <span class="work-cover-fallback-title">${escapeHtml(work.canonicalTitle)}</span>
             <span class="work-cover-fallback-meta">${bindingsCount} ${bindingsCount === 1 ? "source" : "sources"}</span>
           </div>`;
      card.innerHTML = `
        <div class="work-cover">
          ${coverHtml}
          ${bindingsCount > 1 ? `<span class="work-badge">${bindingsCount} merged</span>` : ""}
        </div>
        <div class="work-title">${escapeHtml(work.canonicalTitle)}</div>
        <div class="work-sub">${escapeHtml(work.author || (work.canonicalTags || []).slice(0, 3).join(" · ") || work.workId)}</div>
      `;
      card.addEventListener("click", () => openWorkDetail(work));
      grid.appendChild(card);
    }
  }
  renderTopbarSubtitle();
}

/* ---------- CANONICAL WORK MATCHER (AUTO-LINK, SUGGEST MERGE, REVERSIBLE SPLIT) ---------- */
function bindingKey(b) {
  return [b.provider || "", b.sourceId ?? "", b.mangaId ?? "", b.seriesId ?? "", b.url || ""].join("|");
}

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

function getOnlineProviderBinding(work) {
  return (
    (work.sourceBindings || []).find(
      (b) => b.provider === "suwayomi" || b.provider === "komga" || b.provider === "msync_plugin",
    ) || null
  );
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

/* ---------- READER (CBZ WASM + LOOSE FOLDER + ONLINE STREAMING) ---------- */
function revokeReaderUrls() {
  for (const url of state.reader.urls) {
    if (typeof url === "string" && url.startsWith("blob:")) {
      URL.revokeObjectURL(url);
    }
  }
  state.reader.urls = [];
}

function bytesToBase64(uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8Array.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function guessImageMime(name) {
  const ext = String(name).split(".").pop()?.toLowerCase();
  const map = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    avif: "image/avif",
    gif: "image/gif",
    bmp: "image/bmp",
  };
  return map[ext] || "image/jpeg";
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

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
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

/* ---------- MIGRATE (.tachibk) + NORMALIZER LAB ---------- */
async function handleTachibkFile(file) {
  if (!state.bridge) {
    showToast("Rust WASM is still loading…");
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const data = unwrapEnvelope(state.bridge.importTachibkBytes(bytes, state.deviceId, Date.now()));
    const normalizedWorks = (data.works || []).map((w) => ({
      workId: w.workId,
      canonicalTitle: w.titles?.canonical || w.canonicalTitle || "Untitled",
      author: (w.properties?.authors || [])[0] || w.author || null,
      artist: (w.properties?.artists || [])[0] || w.artist || null,
      coverUrl: w.coverUrl || null,
      canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
      externalIds: w.externalIds || {},
      sourceBindings: Array.isArray(w.sourceBindings) ? w.sourceBindings : [],
    }));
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

/* ---------- SYNC V1 & GLC DRIVE OAUTH2 / PKCE ---------- */
function getGlcOAuthRedirectUri() {
  const u = new URL(window.location.href);
  u.search = "";
  u.hash = "";
  return u.toString();
}

function updateGlcOAuthStatusUi(cfg) {
  const hasOAuth = Boolean(cfg?.glcRefreshToken || cfg?.glcExpiresAtMs);
  if ($("btn-glc-oauth-signout")) $("btn-glc-oauth-signout").hidden = !hasOAuth;
  if ($("glc-oauth-status")) {
    if (hasOAuth) {
      const exp = cfg.glcExpiresAtMs ? new Date(cfg.glcExpiresAtMs).toLocaleTimeString() : "active";
      $("glc-oauth-status").textContent = `OAuth2 PKCE connected (token refresh ready · exp ${exp})`;
    } else {
      $("glc-oauth-status").textContent = "Or paste a manual Bearer Token below.";
    }
  }
}

async function startGlcOAuthSignIn() {
  try {
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    const req = await oauth.createAuthorizationRequest({
      redirectUri: getGlcOAuthRedirectUri(),
    });
    sessionStorage.setItem(
      GLC_PKCE_SESSION_KEY,
      JSON.stringify({
        profileId: getActiveProfile().profileId,
        state: req.state,
        codeVerifier: req.codeVerifier,
        redirectUri: req.redirectUri,
        createdAtMs: req.createdAtMs,
      }),
    );
    window.location.assign(req.authorizeUrl);
  } catch (err) {
    showToast(`GLC OAuth sign-in error: ${err.message}`);
  }
}

async function handleGlcOAuthCallbackOnBoot() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const returnedState = params.get("state");
  const errParam = params.get("error");
  if (!code && !errParam) return;

  const cleanUrl = getGlcOAuthRedirectUri();
  window.history.replaceState({}, document.title, cleanUrl);

  if (errParam) {
    showToast(`GLC Drive sign-in declined: ${errParam}`);
    sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
    return;
  }

  let pending = null;
  try {
    pending = JSON.parse(sessionStorage.getItem(GLC_PKCE_SESSION_KEY) || "null");
  } catch {
    pending = null;
  }
  sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
  if (!pending) {
    showToast("GLC OAuth session expired — please sign in again.");
    return;
  }

  try {
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    const tokens = await oauth.exchangeAuthorizationCode({
      code,
      returnedState,
      expectedState: pending.state,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
      createdAtMs: pending.createdAtMs ?? 0,
    });
    const targetProfileId = pending.profileId || getActiveProfile().profileId;
    const cfg = loadProfileSyncConfig(targetProfileId);
    cfg.backend = "glc";
    cfg.baseUrl = cfg.baseUrl || DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
    cfg.password = tokens.accessToken;
    cfg.glcRefreshToken = tokens.refreshToken;
    cfg.glcExpiresAtMs = tokens.expiresAtMs;
    saveProfileSyncConfig(targetProfileId, cfg);
    hydrateSyncForm();
    switchView("vault");
    showToast("Signed in to GLC Drive via OAuth2 / PKCE");
  } catch (err) {
    showToast(`GLC OAuth callback failed: ${err.message}`);
  }
}

async function ensureFreshGlcAccessToken(profileId, cfg) {
  if (cfg.backend !== "glc" || !cfg.glcRefreshToken) return cfg;
  const expiresAt = Number(cfg.glcExpiresAtMs) || 0;
  if (expiresAt > Date.now() + 60_000 && cfg.password) {
    return cfg;
  }
  const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
  const rotated = await oauth.refreshTokens({ refreshToken: cfg.glcRefreshToken });
  const updated = {
    ...cfg,
    password: rotated.accessToken,
    glcRefreshToken: rotated.refreshToken,
    glcExpiresAtMs: rotated.expiresAtMs,
  };
  saveProfileSyncConfig(profileId, updated);
  $("sync-pass").value = updated.password;
  updateGlcOAuthStatusUi(updated);
  return updated;
}

async function signOutAndRevokeGlcOAuth() {
  const profileId = getActiveProfile().profileId;
  const cfg = loadProfileSyncConfig(profileId);
  try {
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    if (cfg.glcRefreshToken) {
      await oauth.revokeToken({ token: cfg.glcRefreshToken, tokenTypeHint: "refresh_token" }).catch(() => {});
    }
    if (cfg.password) {
      await oauth.revokeToken({ token: cfg.password, tokenTypeHint: "access_token" }).catch(() => {});
    }
  } finally {
    cfg.password = "";
    delete cfg.glcRefreshToken;
    delete cfg.glcExpiresAtMs;
    saveProfileSyncConfig(profileId, cfg);
    hydrateSyncForm();
    showToast("Signed out and revoked GLC Drive OAuth tokens");
  }
}

function updateSyncBackendFields() {
  const backend = $("sync-backend").value;
  $("sync-s3-region-wrap").hidden = backend !== "s3";
  if ($("sync-glc-oauth-wrap")) $("sync-glc-oauth-wrap").hidden = backend !== "glc";
  if (backend === "s3") {
    $("sync-user-label").textContent = "Access Key ID";
    $("sync-pass-label").textContent = "Secret Access Key";
    $("sync-url").placeholder = "https://<account>.r2.cloudflarestorage.com/<bucket>/msync";
  } else if (backend === "glc") {
    $("sync-user-label").textContent = "Mailbox / Label (optional)";
    $("sync-pass-label").textContent = "GLC Drive Bearer Token (auto-filled by OAuth2 or manual gld_…)";
    $("sync-url").placeholder = DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
    updateGlcOAuthStatusUi(loadProfileSyncConfig(getActiveProfile().profileId));
  } else {
    $("sync-user-label").textContent = "Username";
    $("sync-pass-label").textContent = "Password";
    $("sync-url").placeholder = "https://dav.example.com/remote.php/dav/files/user/msync";
  }
}

function hydrateSyncForm() {
  const cfg = loadProfileSyncConfig(getActiveProfile().profileId);
  $("sync-backend").value = cfg.backend || "webdav";
  $("sync-url").value = cfg.baseUrl || "";
  $("sync-s3-region").value = cfg.s3Region || "auto";
  $("sync-user").value = cfg.username || "";
  $("sync-pass").value = cfg.password || "";
  $("sync-output").hidden = true;
  updateSyncBackendFields();
}

function readSyncForm() {
  const prev = loadProfileSyncConfig(getActiveProfile().profileId);
  return {
    ...prev,
    backend: $("sync-backend").value,
    baseUrl: $("sync-url").value.trim(),
    s3Region: $("sync-s3-region").value.trim() || "auto",
    username: $("sync-user").value.trim(),
    password: $("sync-pass").value,
  };
}

function buildWebdavAuthHeader(cfg) {
  if (cfg.backend === "glc") {
    const token = (cfg.password || "").trim();
    return token ? `Bearer ${token}` : "";
  }
  return cfg.username ? `Basic ${btoa(`${cfg.username}:${cfg.password}`)}` : "";
}

function buildSnapshotOpsFromLibrary() {
  const profileId = getActiveProfile().profileId;
  const works = getLibrary();
  const progressMap = loadProfileProgress(profileId);
  const now = Date.now();
  const ops = [];
  let seq = 0;

  for (const w of works) {
    const primary = (w.sourceBindings || [])[0] || {};
    const mangaRef = {
      source: Number(primary.sourceId) || 0,
      url: String(primary.url || `/work/${w.workId}`),
    };
    const mangaMeta = {
      title: w.canonicalTitle,
      thumbnailUrl: w.coverUrl || undefined,
      author: w.author || undefined,
      status: 0,
      workId: w.workId,
      externalIds: w.externalIds || undefined,
      canonicalTags: w.canonicalTags || [],
    };
    seq += 1;
    ops.push({
      opId: `op_${now}_${seq}`,
      deviceId: state.deviceId,
      seq,
      timestamp: now,
      type: "MANGA_FAVORITE",
      manga: mangaRef,
      mangaMeta,
      favorite: true,
      favoriteAtMs: now,
    });
  }

  for (const [chapterKey, entry] of Object.entries(progressMap)) {
    if (!entry || typeof entry.page !== "number") continue;
    const totalPages = Number(entry.total) || 0;
    const isFinished = Boolean(entry.read) || (totalPages > 0 && entry.page + 1 >= totalPages);
    const ts = Number(entry.updatedAt) || now;
    const mangaRef =
      entry.manga && typeof entry.manga.url === "string"
        ? { source: Number(entry.manga.source) || 0, url: entry.manga.url }
        : { source: 0, url: `/local/${chapterKey}` };
    const mangaMeta = {
      title: entry.mangaTitle || chapterKey.replace(/\.(cbz|zip)$/i, ""),
      status: 0,
    };
    const chapterMeta = {
      url: entry.chapterUrl || `/local/${chapterKey}`,
      name: entry.chapterName || chapterKey,
      chapterNumber: typeof entry.chapterNumber === "number" ? entry.chapterNumber : 1,
    };

    seq += 1;
    ops.push({
      opId: `op_ch_${ts}_${seq}`,
      deviceId: state.deviceId,
      seq,
      timestamp: ts,
      type: "CHAPTER_PROGRESS",
      manga: mangaRef,
      mangaMeta,
      chapter: chapterMeta,
      read: isFinished,
      bookmark: Boolean(entry.bookmark),
      lastPageRead: entry.page,
    });

    const readAtMs = Number(entry.readAtMs) || ts;
    seq += 1;
    ops.push({
      opId: `op_hist_${readAtMs}_${seq}`,
      deviceId: state.deviceId,
      seq,
      timestamp: readAtMs,
      type: "HISTORY_UPSERT",
      manga: mangaRef,
      mangaMeta,
      chapter: chapterMeta,
      readAtMs,
      readDurationMs: Number(entry.readDurationMs) || 0,
    });
  }

  for (const ev of loadProfileWorkEvents(profileId)) {
    const ts = Number(ev.timestamp) || now;
    seq += 1;
    ops.push({
      opId: `op_work_${ts}_${seq}`,
      deviceId: state.deviceId,
      seq,
      timestamp: ts,
      type: ev.type,
      ...(ev.primaryWorkId ? { primaryWorkId: ev.primaryWorkId } : {}),
      ...(ev.absorbedWorkId ? { absorbedWorkId: ev.absorbedWorkId } : {}),
      ...(ev.splitWorkId ? { splitWorkId: ev.splitWorkId } : {}),
      ...(ev.splitTitle ? { splitTitle: ev.splitTitle } : {}),
      ...(ev.manga ? { manga: ev.manga } : {}),
    });
  }

  return ops;
}

function runSyncDryRun() {
  if (!state.bridge) return;
  const active = getActiveProfile();
  const cfg = readSyncForm();
  const ops = buildSnapshotOpsFromLibrary();
  const encoded = unwrapEnvelope(state.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
  const out = {
    profile: active.profileId,
    backend: cfg.backend,
    devicesPrefix: state.session.activeSyncDevicesPrefix,
    opsCount: ops.length,
    gzipBase64Bytes: encoded.length,
  };

  if (active.e2eEncryptedSync || $("sync-e2e-secret").value) {
    const secret = $("sync-e2e-secret").value || "demo-passphrase";
    const encrypted = unwrapEnvelope(state.bridge.encryptE2eMse2Base64(secret, encoded));
    const decrypted = unwrapEnvelope(state.bridge.decryptE2ePayloadBase64(secret, "", encrypted));
    out.e2eEnvelope = "MSE2 (PBKDF2-SHA256 120k + AES-256-GCM, Android mihon-sync compatible)";
    out.e2eCiphertextBase64Bytes = encrypted.length;
    out.roundTripVerified = decrypted === encoded;
  }

  if (cfg.backend === "s3" && cfg.baseUrl) {
    try {
      const parsed = new URL(cfg.baseUrl);
      const signed = unwrapEnvelope(
        state.bridge.signS3Request(
          JSON.stringify({
            method: "PUT",
            host: parsed.host,
            canonicalUri: `${parsed.pathname.replace(/\/+$/, "")}/${state.session.activeSyncDevicesPrefix}/${state.deviceId}/head.json`,
            canonicalQuery: "",
            region: cfg.s3Region || "auto",
            accessKey: cfg.username || "ACCESS",
            secretKey: cfg.password || "SECRET",
            amzDate: new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z",
            payloadBase64: "",
          }),
        ),
      );
      out.s3SigV4Preview = {
        authorizationPrefix: String(signed.Authorization || "").slice(0, 64) + "…",
        amzDate: signed["x-amz-date"],
      };
    } catch (err) {
      out.s3SignError = err.message;
    }
  }

  $("sync-output").textContent = JSON.stringify(out, null, 2);
  $("sync-output").hidden = false;
  showToast("Dry-run verified in Rust WASM");
}

async function pushSyncSnapshot() {
  if (!state.bridge || !state.session) return;
  const active = getActiveProfile();
  const cfg = readSyncForm();
  if (!cfg.baseUrl) {
    showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
    return;
  }
  const e2eSecret = $("sync-e2e-secret").value;
  if (active.e2eEncryptedSync && !e2eSecret) {
    showToast("This private profile requires an E2E passphrase before syncing.");
    return;
  }
  const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
  const e2eOptions =
    active.e2eEncryptedSync || e2eSecret
      ? { secret: e2eSecret, format: "mse2", saltHex: cfg.e2eSaltHex }
      : null;
  try {
    const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
    const nextSeq = (activeCfg.headSeq || 0) + 1;
    const ops = buildSnapshotOpsFromLibrary();
    const head =
      activeCfg.backend === "s3"
        ? await client.pushSingleSnapshotS3({
            baseUrl: activeCfg.baseUrl,
            region: activeCfg.s3Region || "auto",
            accessKey: activeCfg.username,
            secretKey: activeCfg.password,
            devicesPrefix: state.session.activeSyncDevicesPrefix,
            deviceId: state.deviceId,
            deviceName: "MSync Web PWA",
            ops,
            headSeq: nextSeq,
            e2eOptions,
          })
        : await client.pushSingleSnapshot({
            baseUrl: activeCfg.baseUrl,
            authHeader: buildWebdavAuthHeader(activeCfg),
            devicesPrefix: state.session.activeSyncDevicesPrefix,
            deviceId: state.deviceId,
            deviceName: "MSync Web PWA",
            ops,
            headSeq: nextSeq,
            e2eOptions,
          });
    activeCfg.headSeq = nextSeq;
    saveProfileSyncConfig(active.profileId, activeCfg);
    $("sync-output").textContent = JSON.stringify(head, null, 2);
    $("sync-output").hidden = false;
    showToast(`Pushed snapshot #${nextSeq} (${head.snapshotFile})`);
  } catch (err) {
    $("sync-output").textContent = `Push failed: ${err.message}`;
    $("sync-output").hidden = false;
    showToast(`Sync failed: ${err.message}`);
  }
}

async function pullSyncPeers() {
  if (!state.bridge || !state.session) return;
  const active = getActiveProfile();
  const cfg = readSyncForm();
  if (!cfg.baseUrl) {
    showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
    return;
  }
  const e2eSecret = $("sync-e2e-secret").value;
  const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
  const e2eOptions = e2eSecret ? { secret: e2eSecret, saltHex: cfg.e2eSaltHex } : null;
  try {
    const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
    const merged =
      activeCfg.backend === "s3"
        ? await client.pullAndMergeS3Peers({
            baseUrl: activeCfg.baseUrl,
            region: activeCfg.s3Region || "auto",
            accessKey: activeCfg.username,
            secretKey: activeCfg.password,
            devicesPrefix: state.session.activeSyncDevicesPrefix,
            localDeviceId: state.deviceId,
            e2eOptions,
          })
        : await client.pullAndMergeWebdavPeers({
            baseUrl: activeCfg.baseUrl,
            authHeader: buildWebdavAuthHeader(activeCfg),
            devicesPrefix: state.session.activeSyncDevicesPrefix,
            localDeviceId: state.deviceId,
            e2eOptions,
          });

    // Merge newly discovered favorites AND apply remote unfavorites into active profile library
    const existing = getLibrary();
    const removedKeys = new Set();
    for (const mangaState of Object.values(merged.state?.manga || {})) {
      if (mangaState.favorite === false && mangaState.manga) {
        removedKeys.add(`${mangaState.manga.source}|${mangaState.manga.url}`);
      }
    }
    const kept = existing.filter((w) => {
      const primary = (w.sourceBindings || [])[0];
      if (!primary) return true;
      return !removedKeys.has(`${Number(primary.sourceId) || 0}|${String(primary.url || "")}`);
    });
    const removedCount = existing.length - kept.length;

    const existingIds = new Set(kept.map((w) => w.workId));
    const nextLibrary = [...kept];
    let added = 0;
    for (const mangaState of Object.values(merged.state?.manga || {})) {
      if (!mangaState.favorite || !mangaState.meta?.title) continue;
      const workId = mangaState.meta.workId || `msw_sync_${mangaState.manga.source}_${mangaState.manga.url}`;
      if (existingIds.has(workId)) continue;
      existingIds.add(workId);
      nextLibrary.unshift({
        workId,
        canonicalTitle: mangaState.meta.title,
        coverUrl: mangaState.meta.thumbnailUrl || null,
        author: mangaState.meta.author || null,
        canonicalTags: mangaState.meta.canonicalTags || [],
        externalIds: mangaState.meta.externalIds || {},
        sourceBindings: [{ sourceId: mangaState.manga.source, url: mangaState.manga.url }],
      });
      added += 1;
    }
    // Apply remote WORK_MERGE events from peers onto local library
    let workEventsApplied = 0;
    for (const wm of Object.values(merged.state?.workMerges || {})) {
      const pIdx = nextLibrary.findIndex((w) => w.workId === wm.primaryWorkId);
      const dIdx = nextLibrary.findIndex((w) => w.workId === wm.absorbedWorkId);
      if (pIdx >= 0 && dIdx >= 0 && pIdx !== dIdx) {
        nextLibrary[pIdx] = mergeWorksIntoPrimary(nextLibrary[pIdx], nextLibrary[dIdx]);
        nextLibrary.splice(dIdx, 1);
        workEventsApplied += 1;
      }
    }

    // Apply remote WORK_SPLIT events from peers onto local library
    for (const ws of Object.values(merged.state?.workSplits || {})) {
      const origIdx = nextLibrary.findIndex((w) => w.workId === ws.originalWorkId);
      if (origIdx < 0 || !ws.movedBinding) continue;
      if (nextLibrary.some((w) => w.workId === ws.newWorkId)) continue;
      const orig = nextLibrary[origIdx];
      const movedSource = Number(ws.movedBinding.source) || 0;
      const movedUrl = String(ws.movedBinding.url || "");
      const remainingBindings = (orig.sourceBindings || []).filter(
        (b) => !((Number(b.sourceId) || 0) === movedSource && String(b.url || "") === movedUrl),
      );
      if (remainingBindings.length === (orig.sourceBindings || []).length) continue;
      nextLibrary[origIdx] = { ...orig, sourceBindings: remainingBindings };
      nextLibrary.splice(origIdx + 1, 0, {
        workId: ws.newWorkId,
        canonicalTitle: ws.splitTitle || orig.canonicalTitle,
        author: orig.author || null,
        coverUrl: orig.coverUrl || null,
        canonicalTags: [...(orig.canonicalTags || [])],
        externalIds: {},
        sourceBindings: [{ sourceId: movedSource, url: movedUrl }],
      });
      workEventsApplied += 1;
    }

    if (added > 0 || removedCount > 0 || workEventsApplied > 0) {
      setLibrary(nextLibrary);
      renderLibrary();
    }

    // Merge pulled chapter reading progress into local profile progress store
    const localProgress = loadProfileProgress(active.profileId);
    let progressMerged = 0;
    for (const chState of Object.values(merged.state?.chapters || {})) {
      const chapterName = chState.chapter?.name || chState.chapter?.url;
      if (!chapterName) continue;
      const prev = localProgress[chapterName];
      const remoteTs = Number(chState.updatedTs ?? chState.updatedAt) || 0;
      if (!prev || remoteTs >= (Number(prev.updatedAt) || 0)) {
        localProgress[chapterName] = {
          page: Number(chState.lastPageRead) || 0,
          total: prev?.total || 0,
          read: Boolean(chState.read),
          bookmark: Boolean(chState.bookmark),
          manga: chState.manga || prev?.manga || null,
          chapterUrl: chState.chapter?.url || prev?.chapterUrl || null,
          chapterName,
          chapterNumber:
            typeof chState.chapter?.chapterNumber === "number"
              ? chState.chapter.chapterNumber
              : prev?.chapterNumber,
          updatedAt: remoteTs || Date.now(),
        };
        progressMerged += 1;
      }
    }
    if (progressMerged > 0) {
      saveProfileProgress(active.profileId, localProgress);
    }

    $("sync-output").textContent = JSON.stringify(
      {
        backend: cfg.backend,
        peersSynced: merged.peersSynced,
        appliedOps: merged.totalApplied,
        skippedStale: merged.skippedStale,
        skippedTombstoned: merged.skippedTombstoned,
        addedToLibrary: added,
        removedFromLibrary: removedCount,
        progressMerged,
      },
      null,
      2,
    );
    $("sync-output").hidden = false;
    showToast(`Merged ${merged.peersSynced.length} peer(s) (+${added} titles, ${progressMerged} progress)`);
  } catch (err) {
    $("sync-output").textContent = `Pull failed: ${err.message}`;
    $("sync-output").hidden = false;
    showToast(`Pull failed: ${err.message}`);
  }
}

/* ---------- PROVIDERS (SUWAYOMI & KOMGA) ---------- */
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
    updateNormalizerLab();
    await handleGlcOAuthCallbackOnBoot();
  } catch (err) {
    $("wasm-dot").classList.add("error");
    $("wasm-label").textContent = `WASM load error`;
    showToast(`Failed to load Rust WASM: ${err.message}`);
  }
}

boot();
