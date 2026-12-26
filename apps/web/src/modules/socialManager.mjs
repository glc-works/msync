import { GlcOAuthPkceClient } from "../../../../packages/core-ts/src/index.mjs";
import {
  loadProfileCategories,
  loadProfileSyncConfig,
  peekProfileLibrary,
  peekProfileProgress,
  saveProfileCategories,
  saveProfileSyncConfig,
} from "../store.mjs";
import { getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { escapeHtml, getRuntimeHttpFetch } from "./runtime.mjs";
import {
  buildCategoryListBadgeMap,
  buildCategorySyncPayloads,
  DEFAULT_HUB_ORIGIN,
  isPrivateOrNsfwProfile,
  mergeSharedListIntoLibrary,
  normalizeFollowedListRecord,
  parseSharedListSlug,
  removeFollowedListRecord,
  selectFollowedListsNeedingRefresh,
  upsertFollowedListRecord,
} from "./sharedLists.mjs";

export const DEFAULT_MSYNC_CLOUD_API_URL = "https://api.komikumo.com";
const CATALOG_CONSENT_KEY = "msync.v1.catalogContribConsent";
// Written before the question existed, when the feature was on by default and didn't say it sends titles.
const LEGACY_CATALOG_CONTRIB_KEY = "msync.v1.catalogAutoContribute";
const CATALOG_CONTRIB_DIGESTS_KEY = "msync.v1.catalogContribDigests";
const FOLLOWED_LISTS_KEY = "msync.v1.followedLists";
const OWNED_LISTS_CACHE_KEY = "msync.v1.ownedListsCache";
const BATCH_CONTRIBUTE_CHUNK_SIZE = 25;
const FALLBACK_CONTRIBUTE_MAX_PER_PASS = 25;
const FALLBACK_CONTRIBUTE_DELAY_MS = 220;

export function normalizeFingerprintText(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, " ")
    .trim();
}

const PRIVATE_INDEX_TAGS = new Set([
  "nsfw",
  "hentai",
  "adult",
  "erotica",
  "18+",
  "r18",
  "smut",
  "pornographic",
  "doujinshi-18",
]);

// Set when a "no" could not be saved, so an older "yes" in storage can't outvote it.
let catalogOffUntilReload = false;

/**
 * The person's answer about Smart Library Normalization: "on", "off", or "ask"
 * when nobody has answered yet. An "off" from before the question existed still
 * counts, but an "on" doesn't. Unreadable storage counts as "ask", because an
 * answer that can't be read isn't a yes.
 */
export function getCatalogContribChoice() {
  if (catalogOffUntilReload) return "off";
  try {
    if (typeof localStorage === "undefined") return "ask";
    const answer = localStorage.getItem(CATALOG_CONSENT_KEY);
    if (answer === "yes") return "on";
    if (answer === "no") return "off";
    const legacy = localStorage.getItem(LEGACY_CATALOG_CONTRIB_KEY);
    return legacy === "false" || legacy === "0" ? "off" : "ask";
  } catch {
    return "ask";
  }
}

/** Library details leave the device for this feature only while the answer is "on". */
export function isCatalogAutoContributeEnabled() {
  return getCatalogContribChoice() === "on";
}

/** Returns false when the answer could not be saved. A "no" still holds until the app is reloaded. */
export function setCatalogAutoContributeEnabled(enabled) {
  catalogOffUntilReload = false;
  try {
    localStorage.setItem(CATALOG_CONSENT_KEY, enabled ? "yes" : "no");
    return true;
  } catch {
    catalogOffUntilReload = !enabled;
    return false;
  }
}

function loadSentContribDigests() {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(CATALOG_CONTRIB_DIGESTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveSentContribDigests(map) {
  try {
    if (typeof localStorage === "undefined") return;
    // Cap stored digest entries to keep localStorage lean
    const entries = Object.entries(map || {});
    const trimmed = entries.length > 4000 ? Object.fromEntries(entries.slice(-4000)) : map;
    localStorage.setItem(CATALOG_CONTRIB_DIGESTS_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors
  }
}

/** Hidden profiles and profiles locked with a PIN never send anything on their own. */
export function profileAllowsAutoContribution(profile) {
  if (!profile || isPrivateOrNsfwProfile(profile)) return false;
  return !profile.authPolicy || profile.authPolicy === "NONE";
}

export function isPublicIndexableWork(work, profile) {
  if (!work) return false;
  if (isPrivateOrNsfwProfile(profile)) return false;
  if (work.isNsfw || work.nsfw) return false;
  const title = String(work.canonicalTitle || work.title || "").trim();
  if (!title || title.toLowerCase() === "untitled") return false;
  const tags = Array.isArray(work.canonicalTags) ? work.canonicalTags : [];
  for (const tag of tags) {
    if (PRIVATE_INDEX_TAGS.has(String(tag || "").trim().toLowerCase())) {
      return false;
    }
  }
  return true;
}

export function buildWorkResolvePayload(work) {
  const title = String(work?.canonicalTitle || work?.title || "").trim() || "Untitled";
  const author = String(work?.author || "").trim() || null;
  const synopsis = String(work?.synopsis || work?.description || "").trim().slice(0, 2000) || null;
  const status = String(work?.status || work?.publicationStatus || "").trim().toLowerCase() || null;
  const rawYear = Number(work?.releaseYear ?? work?.year);
  const releaseYear = Number.isInteger(rawYear) && rawYear >= 1900 && rawYear <= 2100 ? rawYear : null;
  const rawCover = String(work?.coverUrl || "").trim();
  const coverUrl =
    rawCover && (rawCover.startsWith("https://") || rawCover.startsWith("/v1/creators/media/")) && rawCover.length <= 500
      ? rawCover
      : null;
  const ext = work?.externalIds || {};
  const externalIds = {
    mal: Number.isFinite(Number(ext.mal)) && Number(ext.mal) > 0 ? Number(ext.mal) : null,
    anilist: Number.isFinite(Number(ext.anilist)) && Number(ext.anilist) > 0 ? Number(ext.anilist) : null,
    mangaupdates: ext.mangaupdates ? String(ext.mangaupdates) : null,
    mangadex: ext.mangadex ? String(ext.mangadex) : null,
    kitsu: Number.isFinite(Number(ext.kitsu)) && Number(ext.kitsu) > 0 ? Number(ext.kitsu) : null,
  };
  const hasAnyExt = Object.values(externalIds).some((v) => v != null);
  return {
    title,
    author,
    synopsis,
    status,
    releaseYear,
    coverUrl,
    fingerprint: {
      normalizedTitle: normalizeFingerprintText(title),
      normalizedAuthor: author ? normalizeFingerprintText(author) : null,
      externalIds: hasAnyExt ? externalIds : null,
      canonicalTags: Array.isArray(work?.canonicalTags) && work.canonicalTags.length
        ? work.canonicalTags.slice(0, 12)
        : null,
    },
  };
}

export function buildChapterSyncPayload(chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return [];
  const seen = new Map();
  for (const ch of chapters) {
    const rawNum = ch?.chapterNumber ?? ch?.chapter_number ?? ch?.chapter ?? ch?.number;
    const chNum = Number(rawNum);
    if (!Number.isFinite(chNum) || chNum < 0 || chNum > 100_000) continue;
    const key = Math.round(chNum * 1000);
    const rawVol = ch?.volumeNumber ?? ch?.volume ?? ch?.vol;
    const volNum = rawVol != null && rawVol !== "" ? Number(rawVol) : null;
    const volumeNumber = volNum != null && Number.isFinite(volNum) && volNum >= 0 ? volNum : null;
    const rawTitle = String(ch?.title ?? ch?.name ?? ch?.chapterTitle ?? ch?.chapterName ?? "").trim();
    const cleanedTitle = rawTitle
      .replace(/^(?:ch(?:apter)?\.?\s*[\d.]+\s*[-:—–]?\s*)/i, "")
      .trim()
      .slice(0, 240);
    const rawDate = Number(ch?.publishedAtMs ?? ch?.dateUpload ?? ch?.uploadDate ?? ch?.createdAtMs);
    const publishedAtMs =
      Number.isFinite(rawDate) && rawDate > 0
        ? rawDate < 10_000_000_000
          ? Math.round(rawDate * 1000)
          : Math.round(rawDate)
        : null;

    const existing = seen.get(key);
    if (!existing || cleanedTitle.length > existing.chapterTitle.length) {
      seen.set(key, {
        chapterNumber: Math.round(chNum * 1000) / 1000,
        volumeNumber: volumeNumber ?? existing?.volumeNumber ?? null,
        chapterTitle: cleanedTitle || existing?.chapterTitle || "",
        publishedAtMs: publishedAtMs ?? existing?.publishedAtMs ?? null,
      });
    }
    if (seen.size >= 1000) break;
  }
  return Array.from(seen.values());
}

export function buildOpaqueSourceSignals(work, chapters = []) {
  const maxCh = Array.isArray(chapters) && chapters.length
    ? chapters.reduce((m, c) => {
        const n = Number(c?.chapterNumber);
        return Number.isFinite(n) && n > m ? n : m;
      }, -1)
    : -1;
  const latestChapter = maxCh >= 0 ? maxCh : null;

  const rawCandidates = [];
  if (Array.isArray(work?.sourceBindings)) {
    for (const b of work.sourceBindings) {
      if (!b || typeof b !== "object") continue;
      rawCandidates.push({
        sourceId: b.sourceId ?? b.pluginId ?? b.id,
        lang: b.lang ?? b.language ?? null,
      });
    }
  }
  if (work?.sourceId != null || work?.pluginId != null) {
    rawCandidates.push({
      sourceId: work.sourceId ?? work.pluginId,
      lang: work.lang ?? work.language ?? null,
    });
  }

  const seen = new Set();
  const out = [];
  for (const cand of rawCandidates) {
    const rawId = String(cand.sourceId ?? "").trim();
    if (!rawId || rawId === "0" || rawId === "local" || rawId === "local_cbz") continue;
    // Never emit URLs, slashes, or domains as source identifiers
    if (rawId.includes("://") || rawId.includes("/") || rawId.includes(" ")) continue;

    let sourceKey = null;
    if (/^\d{1,24}$/.test(rawId)) {
      sourceKey = `mihon:${rawId}`;
    } else if (/^(?:mihon|msync):[a-zA-Z0-9._-]{1,64}$/.test(rawId)) {
      sourceKey = rawId;
    } else if (/^[a-zA-Z0-9_-]{2,64}$/.test(rawId)) {
      sourceKey = `msync:${rawId.toLowerCase()}`;
    }
    if (!sourceKey || seen.has(sourceKey)) continue;
    seen.add(sourceKey);

    const rawLang = String(cand.lang || "").trim().toLowerCase();
    const lang = /^[a-z0-9_-]{2,16}$/.test(rawLang) ? rawLang : null;
    out.push({ sourceKey, lang, latestChapter });
    if (out.length >= 6) break;
  }
  return out;
}

export function buildTrackerListings(work) {
  const ext = work?.externalIds || {};
  const title = String(work?.canonicalTitle || work?.title || "").trim().slice(0, 240);
  const out = [];
  if (Number.isFinite(Number(ext.anilist)) && Number(ext.anilist) > 0) {
    const id = String(Math.trunc(Number(ext.anilist)));
    out.push({
      tracker: "anilist",
      remoteId: id,
      listedTitle: title,
      url: `https://anilist.co/manga/${id}`,
    });
  }
  if (Number.isFinite(Number(ext.mal)) && Number(ext.mal) > 0) {
    const id = String(Math.trunc(Number(ext.mal)));
    out.push({
      tracker: "mal",
      remoteId: id,
      listedTitle: title,
      url: `https://myanimelist.net/manga/${id}`,
    });
  }
  if (Number.isFinite(Number(ext.kitsu)) && Number(ext.kitsu) > 0) {
    const id = String(Math.trunc(Number(ext.kitsu)));
    out.push({
      tracker: "kitsu",
      remoteId: id,
      listedTitle: title,
      url: `https://kitsu.app/manga/${id}`,
    });
  }
  if (ext.mangadex && String(ext.mangadex).trim()) {
    const id = String(ext.mangadex).trim();
    out.push({
      tracker: "mangadex",
      remoteId: id,
      listedTitle: title,
      url: `https://mangadex.org/title/${encodeURIComponent(id)}`,
    });
  }
  if (ext.mangaupdates && String(ext.mangaupdates).trim()) {
    const id = String(ext.mangaupdates).trim();
    out.push({
      tracker: "mangaupdates",
      remoteId: id,
      listedTitle: title,
      url: `https://www.mangaupdates.com/series/${encodeURIComponent(id)}`,
    });
  }
  return out;
}

export function computeCatalogItemDigest(payload, chapters, trackerListings = [], sourceSignals = []) {
  const maxCh = chapters.length
    ? chapters.reduce((m, c) => Math.max(m, Number(c.chapterNumber) || 0), 0)
    : 0;
  const trackerSig = trackerListings.map((t) => `${t.tracker}:${t.remoteId}`).join(",");
  const sourceSig = sourceSignals.map((s) => s.sourceKey).join(",");
  return [
    payload.fingerprint.normalizedTitle,
    payload.fingerprint.normalizedAuthor || "",
    payload.coverUrl ? "1" : "0",
    payload.synopsis ? "1" : "0",
    chapters.length,
    trackerSig,
    sourceSig,
    maxCh,
  ].join("|");
}

export function trimBatchItemForCatalogCheck(fullItem, check, isFirstContribution = false) {
  if (!check || !check.exists) return fullItem;
  const chapters = Array.isArray(fullItem.chapters) ? fullItem.chapters : [];
  const localMax = chapters.length
    ? chapters.reduce((m, c) => Math.max(m, Number(c.chapterNumber) || 0), -1)
    : -1;
  const serverLatest =
    check.serverLatestChapter != null && Number.isFinite(Number(check.serverLatestChapter))
      ? Number(check.serverLatestChapter)
      : null;
  const serverCount = Number(check.serverChapterCount) || 0;
  const deltaChapters =
    serverCount === 0
      ? chapters
      : serverLatest != null
        ? chapters.filter((c) => Number(c.chapterNumber) > serverLatest + 0.001)
        : chapters;
  const needsChapters =
    Boolean(check.needsChapters) ||
    (localMax >= 0 && (serverLatest == null || localMax > serverLatest + 0.001));
  const hasMetadata = Boolean(fullItem.synopsis || fullItem.coverUrl || fullItem.author);
  const sendMetadata = Boolean(check.needsMetadata) && hasMetadata;
  const sendChapters = needsChapters && deltaChapters.length > 0;
  const sendSignalsOnly =
    Boolean(isFirstContribution) &&
    ((Array.isArray(fullItem.trackerListings) && fullItem.trackerListings.length > 0) ||
      (Array.isArray(fullItem.sourceSignals) && fullItem.sourceSignals.length > 0));

  if (!sendMetadata && !sendChapters && !sendSignalsOnly) {
    return null;
  }
  return {
    ...fullItem,
    synopsis: sendMetadata ? fullItem.synopsis : null,
    coverUrl: sendMetadata ? fullItem.coverUrl : null,
    chapters: sendChapters ? deltaChapters : [],
  };
}

export function buildBatchContributeItems(works, progressMap, profile, sentDigests = {}) {
  if (!Array.isArray(works) || !works.length) return [];
  const safeProgress = progressMap && !Array.isArray(progressMap) ? progressMap : {};
  const out = [];
  const seenKeys = new Set();

  for (const work of works) {
    if (!isPublicIndexableWork(work, profile)) continue;
    const payload = buildWorkResolvePayload(work);
    const key = payload.fingerprint.normalizedTitle;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const summary = getWorkProgressSummary(work, safeProgress);
    const chapters = buildChapterSyncPayload(summary.chapters);
    const trackerListings = buildTrackerListings(work);
    const sourceSignals = buildOpaqueSourceSignals(work, chapters);
    const digest = computeCatalogItemDigest(payload, chapters, trackerListings, sourceSignals);
    const prevDigest = sentDigests[key] || null;
    if (prevDigest === digest) continue;

    out.push({
      key,
      digest,
      prevDigest,
      item: {
        ...payload,
        chapters,
        trackerListings,
        sourceSignals,
      },
    });
  }
  return out;
}

/**
 * Applies server-normalized WorkSummary entries back into a local profile's library.
 * Respects `USER_OVERRIDE` provenance (never overwrites user-edited title/author/synopsis),
 * skips NSFW/Stealth works, and merges canonical tags, external IDs, and `cloudWorkId` anchors.
 */
export function applyCloudNormalizationToLibrary(works, cloudSummaries, profile) {
  if (!Array.isArray(works) || !works.length || !Array.isArray(cloudSummaries) || !cloudSummaries.length) {
    return { works: Array.isArray(works) ? works : [], enrichedCount: 0 };
  }
  const byTitle = new Map();
  const byExt = new Map();
  for (const s of cloudSummaries) {
    if (!s || !s.workId) continue;
    const normTitle = normalizeFingerprintText(s.canonicalTitle || "");
    if (normTitle && !byTitle.has(normTitle)) byTitle.set(normTitle, s);
    if (Array.isArray(s.aliases)) {
      for (const alias of s.aliases) {
        const normAlias = normalizeFingerprintText(alias || "");
        if (normAlias && !byTitle.has(normAlias)) byTitle.set(normAlias, s);
      }
    }
    const ext = s.externalIds || {};
    if (ext.anilist) byExt.set(`anilist:${ext.anilist}`, s);
    if (ext.mal) byExt.set(`mal:${ext.mal}`, s);
    if (ext.mangadex) byExt.set(`mangadex:${String(ext.mangadex).toLowerCase()}`, s);
    if (ext.kitsu) byExt.set(`kitsu:${ext.kitsu}`, s);
    if (ext.mangaupdates) byExt.set(`mu:${String(ext.mangaupdates)}`, s);
  }

  let enrichedCount = 0;
  const nextWorks = works.map((orig) => {
    if (!isPublicIndexableWork(orig, profile)) return orig;
    const ext = orig.externalIds || {};
    let match =
      (ext.anilist && byExt.get(`anilist:${ext.anilist}`)) ||
      (ext.mal && byExt.get(`mal:${ext.mal}`)) ||
      (ext.mangadex && byExt.get(`mangadex:${String(ext.mangadex).toLowerCase()}`)) ||
      (ext.kitsu && byExt.get(`kitsu:${ext.kitsu}`)) ||
      (ext.mangaupdates && byExt.get(`mu:${String(ext.mangaupdates)}`)) ||
      byTitle.get(normalizeFingerprintText(orig.canonicalTitle || orig.title || ""));
    if (!match) return orig;

    const isUserOverride = orig.provenance === "USER_OVERRIDE";
    let changed = false;
    const next = { ...orig };

    if (match.workId && next.cloudWorkId !== match.workId) {
      next.cloudWorkId = match.workId;
      changed = true;
    }

    if (match.externalIds && typeof match.externalIds === "object") {
      const mergedExt = { ...(next.externalIds || {}) };
      for (const k of ["mal", "anilist", "kitsu", "mangadex", "mangaupdates"]) {
        if (mergedExt[k] == null && match.externalIds[k] != null) {
          mergedExt[k] = match.externalIds[k];
          changed = true;
        }
      }
      next.externalIds = mergedExt;
    }

    if (!isUserOverride) {
      if (!next.author && match.author) {
        next.author = match.author;
        changed = true;
      }
      if (!next.synopsis && match.synopsis) {
        next.synopsis = match.synopsis;
        changed = true;
      }
      if (!next.publicationStatus && match.status) {
        next.publicationStatus = match.status;
        changed = true;
      }
      if (!next.releaseYear && Number.isInteger(Number(match.releaseYear))) {
        next.releaseYear = Number(match.releaseYear);
        changed = true;
      }
      if (!next.coverUrl && match.coverUrl && String(match.coverUrl).startsWith("https://")) {
        next.coverUrl = match.coverUrl;
        changed = true;
      }
      if (Array.isArray(match.tags) && match.tags.length > 0) {
        const existingTags = new Set(
          (Array.isArray(next.canonicalTags) ? next.canonicalTags : []).map((t) =>
            String(t || "").trim().toLowerCase(),
          ),
        );
        const mergedTags = Array.isArray(next.canonicalTags) ? [...next.canonicalTags] : [];
        for (const rawTag of match.tags) {
          const slug = String(rawTag || "").trim().toLowerCase();
          if (!slug || PRIVATE_INDEX_TAGS.has(slug) || existingTags.has(slug)) continue;
          existingTags.add(slug);
          mergedTags.push(slug);
          changed = true;
        }
        next.canonicalTags = mergedTags;
      }
      if (changed && (!next.provenance || next.provenance === "SOURCE_RAW")) {
        next.provenance = "CATALOG_ENRICHED";
      }
    }

    if (changed) {
      enrichedCount += 1;
      return next;
    }
    return orig;
  });

  return { works: nextWorks, enrichedCount };
}

function formatRelativeTime(tsMs) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(tsMs || 0)) / 1000));
  if (diffSec < 60) return "just now";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(Number(tsMs)).toLocaleDateString();
}

const NOT_IN_CATALOG_MESSAGE =
  "This title isn't in the community catalog yet. Sign in to add it and start the discussion.";

export function createSocialManager(ctx) {
  const { state, $, showToast, getActiveProfile, startGlcOAuthSignIn } = ctx;
  const resolvedCache = new Map();
  let activeDetailCloudWork = null;
  let pendingDetailWork = null;
  let detailSort = "new";
  let activeChapterCtx = null;
  let chapterSort = "new";

  async function obtainFreshAccessToken({ forceRefresh = false } = {}) {
    const profileId = getActiveProfile().profileId;
    const cfg = loadProfileSyncConfig(profileId);
    if (!cfg || (cfg.backend !== "glc" && cfg.backend !== "glc_drive")) return null;
    const now = Date.now();
    if (
      !forceRefresh &&
      cfg.glcOidcAccessToken &&
      (!cfg.glcExpiresAtMs || cfg.glcExpiresAtMs - now > 60_000)
    ) {
      return cfg.glcOidcAccessToken;
    }
    if (!cfg.glcRefreshToken) return cfg.glcOidcAccessToken || null;
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const rotated = await oauth.refreshTokens({ refreshToken: cfg.glcRefreshToken });
      cfg.glcOidcAccessToken = rotated.accessToken;
      if (rotated.refreshToken) cfg.glcRefreshToken = rotated.refreshToken;
      cfg.glcExpiresAtMs = rotated.expiresAtMs;
      saveProfileSyncConfig(profileId, cfg);
      return rotated.accessToken;
    } catch {
      return forceRefresh ? null : cfg.glcOidcAccessToken || null;
    }
  }

  function hasSignedInGlcAccount() {
    const cfg = loadProfileSyncConfig(getActiveProfile().profileId);
    return Boolean(
      (cfg?.backend === "glc" || cfg?.backend === "glc_drive") &&
        (cfg?.glcOidcAccessToken || cfg?.glcRefreshToken),
    );
  }

  async function apiFetch(path, { method = "GET", body = null, requireAuth = false } = {}) {
    const httpFetch = getRuntimeHttpFetch();
    const url = `${DEFAULT_MSYNC_CLOUD_API_URL}${path}`;
    const run = async (token) => {
      const headers = { Accept: "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body != null) headers["Content-Type"] = "application/json";
      return httpFetch(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
      });
    };

    const initialToken = await obtainFreshAccessToken({ forceRefresh: false });
    if (requireAuth && !initialToken) {
      throw new Error("Sign in with your GL Account to rate or comment.");
    }
    let resp = await run(initialToken);
    if (resp.status === 401 && initialToken) {
      const refreshed = await obtainFreshAccessToken({ forceRefresh: true });
      if (refreshed) {
        resp = await run(refreshed);
      }
    }
    return resp;
  }

  async function resolveCloudWork(work) {
    const payload = buildWorkResolvePayload(work);
    const cacheKey = `${payload.fingerprint.normalizedTitle}|${payload.fingerprint.normalizedAuthor || ""}`;
    if (resolvedCache.has(cacheKey)) {
      return resolvedCache.get(cacheKey);
    }
    const resp = await apiFetch("/v1/works/resolve", {
      method: "POST",
      body: payload,
      requireAuth: false,
    });
    // Guests can't add titles, so the API answers 404 for one that isn't in the catalog.
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`Community API HTTP ${resp.status}`);
    const summary = await resp.json();
    if (summary?.workId) {
      resolvedCache.set(cacheKey, summary);
    }
    return summary;
  }

  const workDetailsCache = new Map();

  async function fetchWorkDetails(workId) {
    const cleanId = String(workId || "").trim();
    if (!cleanId) return null;
    if (workDetailsCache.has(cleanId)) {
      return workDetailsCache.get(cleanId);
    }
    try {
      const resp = await apiFetch(`/v1/works/${encodeURIComponent(cleanId)}/details`, {
        method: "GET",
        requireAuth: false,
      });
      if (!resp.ok) return null;
      const details = await resp.json();
      if (details && typeof details === "object") {
        workDetailsCache.set(cleanId, details);
      }
      return details;
    } catch {
      return null;
    }
  }

  const syncedChapterKeys = new Set();

  async function syncCloudChapters(work, chapters) {
    if (!isCatalogAutoContributeEnabled() || state.incognitoMode) return null;
    const profile = getActiveProfile?.();
    if (!profileAllowsAutoContribution(profile) || !isPublicIndexableWork(work, profile)) return null;
    const payloadChapters = buildChapterSyncPayload(chapters);
    if (!payloadChapters.length) return null;

    const summary = await resolveCloudWork(work);
    if (!summary?.workId) return null;

    const latestNum = payloadChapters.reduce((max, c) => Math.max(max, c.chapterNumber), 0);
    const dedupeKey = `${summary.workId}:${payloadChapters.length}:${latestNum}`;
    if (syncedChapterKeys.has(dedupeKey)) return null;
    syncedChapterKeys.add(dedupeKey);

    const resp = await apiFetch(`/v1/works/${encodeURIComponent(summary.workId)}/chapters/sync`, {
      method: "POST",
      body: { chapters: payloadChapters },
      requireAuth: false,
    });
    if (!resp.ok) {
      syncedChapterKeys.delete(dedupeKey);
      return null;
    }
    return resp.json().catch(() => null);
  }

  async function fetchComments(workId, { chapterNumber = null, sort = "new" } = {}) {
    const params = new URLSearchParams();
    if (chapterNumber != null && Number.isFinite(Number(chapterNumber))) {
      params.set("chapter", String(Number(chapterNumber)));
    }
    if (sort && sort !== "new") params.set("sort", sort);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const resp = await apiFetch(`/v1/works/${encodeURIComponent(workId)}/comments${qs}`);
    if (!resp.ok) throw new Error(`Comments HTTP ${resp.status}`);
    const data = await resp.json();
    return Array.isArray(data?.comments) ? data.comments : [];
  }

  async function postComment(workId, { body, chapterNumber = null, isSpoiler = false }) {
    const clean = String(body || "").trim();
    if (!clean) throw new Error("Write a comment first.");
    const resp = await apiFetch(`/v1/works/${encodeURIComponent(workId)}/comments`, {
      method: "POST",
      requireAuth: true,
      body: {
        body: clean,
        chapterNumber:
          chapterNumber != null && Number.isFinite(Number(chapterNumber))
            ? Number(chapterNumber)
            : null,
        isSpoiler: Boolean(isSpoiler),
      },
    });
    if (!resp.ok) throw new Error(`Post failed (HTTP ${resp.status})`);
    return resp.json();
  }

  async function submitRating(workId, { stars, review = null }) {
    const resp = await apiFetch(`/v1/works/${encodeURIComponent(workId)}/rating`, {
      method: "PUT",
      requireAuth: true,
      body: {
        stars: Math.max(1, Math.min(5, Math.round(Number(stars) || 5))),
        review: review ? String(review).trim() || null : null,
      },
    });
    if (!resp.ok) throw new Error(`Rating failed (HTTP ${resp.status})`);
    return resp.json();
  }

  async function toggleVote(workId, commentId) {
    const resp = await apiFetch(
      `/v1/works/${encodeURIComponent(workId)}/comments/${encodeURIComponent(commentId)}/vote`,
      { method: "POST", requireAuth: true, body: {} },
    );
    if (!resp.ok) throw new Error(`Vote failed (HTTP ${resp.status})`);
    return resp.json();
  }

  async function deleteComment(workId, commentId) {
    const resp = await apiFetch(
      `/v1/works/${encodeURIComponent(workId)}/comments/${encodeURIComponent(commentId)}`,
      { method: "DELETE", requireAuth: true },
    );
    if (!resp.ok) throw new Error(`Delete failed (HTTP ${resp.status})`);
    return true;
  }

  async function reportComment(workId, commentId) {
    const resp = await apiFetch(
      `/v1/works/${encodeURIComponent(workId)}/comments/${encodeURIComponent(commentId)}/report`,
      { method: "POST", requireAuth: true, body: { reason: "spam" } },
    );
    if (!resp.ok) throw new Error(`Report failed (HTTP ${resp.status})`);
    return resp.json();
  }

  function renderCommentsList(container, workId, comments, onReload) {
    if (!container) return;
    container.innerHTML = "";
    if (!comments.length) {
      container.innerHTML = `<div class="muted" style="font-size:12.5px; padding:8px 0;">No comments yet — be the first to share your thoughts!</div>`;
      return;
    }
    for (const c of comments) {
      const card = document.createElement("div");
      card.className = "social-comment-item";
      const chBadge =
        c.chapterNumber != null ? `<span class="tag-badge">Ch. ${escapeHtml(String(c.chapterNumber))}</span>` : "";
      const spoilerClass = c.isSpoiler ? " social-spoiler" : "";
      card.innerHTML = `
        <div class="row-between" style="gap:8px;">
          <div class="row" style="gap:6px; min-width:0;">
            <strong style="font-size:12.5px;">@${escapeHtml(c.authorHandle || "reader")}</strong>
            ${chBadge}
            ${c.isSpoiler ? `<span class="tag-badge">Spoiler</span>` : ""}
          </div>
          <span class="muted" style="font-size:11.5px;">${escapeHtml(formatRelativeTime(c.createdAtMs))}</span>
        </div>
        <div class="social-comment-body${spoilerClass}" ${c.isSpoiler ? 'title="Tap to reveal spoiler"' : ""}>${escapeHtml(c.body)}</div>
        <div class="row" style="gap:8px; margin-top:4px;">
          <button class="btn btn-sm btn-ghost" data-social-vote="1" type="button">${c.viewerLiked ? "♥" : "♡"} ${Number(c.likeCount || 0)}</button>
          ${c.isOwn ? `<button class="btn btn-sm btn-ghost" data-social-del="1" type="button">Delete</button>` : `<button class="btn btn-sm btn-ghost" data-social-rep="1" type="button">Report</button>`}
        </div>
      `;
      if (c.isSpoiler) {
        card.querySelector(".social-comment-body")?.addEventListener("click", (ev) => {
          ev.currentTarget.classList.toggle("revealed");
        });
      }
      card.querySelector("[data-social-vote]")?.addEventListener("click", async () => {
        try {
          await toggleVote(workId, c.id);
          await onReload();
        } catch (err) {
          showToast(err.message);
        }
      });
      card.querySelector("[data-social-del]")?.addEventListener("click", async () => {
        try {
          await deleteComment(workId, c.id);
          showToast("Comment deleted");
          await onReload();
        } catch (err) {
          showToast(err.message);
        }
      });
      card.querySelector("[data-social-rep]")?.addEventListener("click", async () => {
        try {
          await reportComment(workId, c.id);
          showToast("Comment reported");
          await onReload();
        } catch (err) {
          showToast(err.message);
        }
      });
      container.appendChild(card);
    }
  }

  function renderRatingStars(container, workId, currentSummary) {
    if (!container) return;
    const avg = Number(currentSummary?.averageRating || 0);
    const count = Number(currentSummary?.ratingCount || 0);
    const userRating = Number(currentSummary?.userRating || 0);
    const summaryEl = $("detail-social-rating-summary");
    if (summaryEl) {
      summaryEl.textContent =
        count > 0 ? `★ ${avg.toFixed(1)} (${count})` : "No ratings yet";
    }
    container.innerHTML = "";
    for (let s = 1; s <= 5; s++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `social-star-btn${s <= userRating ? " active" : ""}`;
      btn.textContent = s <= userRating ? "★" : "☆";
      btn.title = `Rate ${s}/5`;
      btn.addEventListener("click", async () => {
        try {
          const updated = await submitRating(workId, { stars: s });
          activeDetailCloudWork = updated;
          renderRatingStars(container, workId, updated);
          showToast(`Rated ${s}★`);
        } catch (err) {
          showToast(err.message);
        }
      });
      container.appendChild(btn);
    }
  }

  let isContributingCatalog = false;
  let contribTimer = null;

  async function contributeLibraryToCatalog({ force = false, silent = true } = {}) {
    if (isContributingCatalog) return { processed: 0, skipped: 0 };
    // `force` only re-sends titles that were sent before. It never overrides the person's answer.
    if (!isCatalogAutoContributeEnabled()) return { processed: 0, skipped: 0 };
    if (state.incognitoMode) return { processed: 0, skipped: 0 };

    const profile = getActiveProfile?.();
    if (!profileAllowsAutoContribution(profile)) return { processed: 0, skipped: 0 };

    const works = peekProfileLibrary(profile.profileId);
    if (!Array.isArray(works) || works.length === 0) return { processed: 0, skipped: 0 };
    const progressMap = peekProfileProgress(profile.profileId);
    const sentDigests = force ? {} : loadSentContribDigests();
    const candidates = buildBatchContributeItems(works, progressMap, profile, sentDigests);
    if (candidates.length === 0) return { processed: 0, skipped: 0 };

    isContributingCatalog = true;
    let totalProcessed = 0;
    let totalChapters = 0;
    let totalEnriched = 0;
    let batchSupported = true;
    const collectedSummaries = [];
    const nextDigests = { ...loadSentContribDigests() };

    try {
      // Phase 1: lightweight catalog-check manifest so existing titles skip full upload
      const checkByKey = new Map();
      let checkSupported = true;
      const CHECK_CHUNK_SIZE = 100;
      for (let i = 0; i < candidates.length; i += CHECK_CHUNK_SIZE) {
        if (state.incognitoMode || !isCatalogAutoContributeEnabled()) break;
        const activeNow = getActiveProfile?.();
        if (!activeNow || activeNow.profileId !== profile.profileId) break;
        const slice = candidates.slice(i, i + CHECK_CHUNK_SIZE);
        const manifest = slice.map((c) => {
          const chs = Array.isArray(c.item.chapters) ? c.item.chapters : [];
          const maxCh = chs.length
            ? chs.reduce((m, ch) => Math.max(m, Number(ch.chapterNumber) || 0), -1)
            : -1;
          return {
            key: c.key,
            normalizedTitle: c.item.fingerprint.normalizedTitle,
            normalizedAuthor: c.item.fingerprint.normalizedAuthor,
            externalIds: c.item.fingerprint.externalIds,
            localMaxChapter: maxCh >= 0 ? maxCh : null,
            localChapterCount: chs.length,
          };
        });
        const checkResp = await apiFetch("/v1/works/catalog-check", {
          method: "POST",
          body: { items: manifest },
          requireAuth: false,
        });
        if (checkResp.ok) {
          const data = await checkResp.json().catch(() => ({}));
          if (Array.isArray(data.results)) {
            for (const r of data.results) {
              if (r?.key) checkByKey.set(r.key, r);
            }
          }
        } else {
          // Gracefully fall back on 404/405/network error against older msync-api
          checkSupported = false;
          break;
        }
      }

      const toUpload = [];
      let digestsChanged = false;
      for (const c of candidates) {
        const check = checkSupported ? checkByKey.get(c.key) : null;
        if (check) {
          if (check.work?.workId) {
            collectedSummaries.push({
              ...check.work,
              aliases: Array.isArray(check.aliases) ? check.aliases : [],
            });
          }
          const trimmed = trimBatchItemForCatalogCheck(c.item, check, !c.prevDigest);
          if (!trimmed) {
            nextDigests[c.key] = c.digest;
            digestsChanged = true;
          } else {
            toUpload.push({ ...c, item: trimmed });
          }
        } else {
          toUpload.push(c);
        }
      }
      if (digestsChanged) {
        saveSentContribDigests(nextDigests);
      }

      // Phase 2: upload only missing works, missing metadata, delta chapters, or first-time signals
      for (let i = 0; i < toUpload.length; i += BATCH_CONTRIBUTE_CHUNK_SIZE) {
        if (state.incognitoMode || !isCatalogAutoContributeEnabled()) break;
        const activeNow = getActiveProfile?.();
        if (!activeNow || activeNow.profileId !== profile.profileId) break;

        const chunk = toUpload.slice(i, i + BATCH_CONTRIBUTE_CHUNK_SIZE);
        if (batchSupported) {
          const resp = await apiFetch("/v1/works/contribute-batch", {
            method: "POST",
            body: { items: chunk.map((c) => c.item) },
            requireAuth: false,
          });
          if (resp.ok) {
            const data = await resp.json().catch(() => ({}));
            totalProcessed += Number(data.processed) || chunk.length;
            totalChapters += Number(data.chaptersSynced) || 0;
            if (Array.isArray(data.works)) {
              for (const w of data.works) collectedSummaries.push(w);
            }
            for (const c of chunk) nextDigests[c.key] = c.digest;
            saveSentContribDigests(nextDigests);
            continue;
          }
          if (resp.status === 404 || resp.status === 405) {
            batchSupported = false;
          } else {
            break;
          }
        }

        // Backward-compatible throttled fallback when talking to an older msync-api without /contribute-batch
        const fallbackSlice = chunk.slice(0, FALLBACK_CONTRIBUTE_MAX_PER_PASS);
        for (const entry of fallbackSlice) {
          if (state.incognitoMode || !isCatalogAutoContributeEnabled()) break;
          const { chapters, trackerListings: _tl, sourceSignals: _ss, ...resolvePayload } = entry.item;
          const rResp = await apiFetch("/v1/works/resolve", {
            method: "POST",
            body: resolvePayload,
            requireAuth: false,
          });
          if (!rResp.ok) {
            if (rResp.status === 429) break;
            continue;
          }
          const summary = await rResp.json().catch(() => null);
          if (summary?.workId) {
            totalProcessed += 1;
            collectedSummaries.push(summary);
            if (Array.isArray(chapters) && chapters.length > 0) {
              const chResp = await apiFetch(
                `/v1/works/${encodeURIComponent(summary.workId)}/chapters/sync`,
                {
                  method: "POST",
                  body: { chapters },
                  requireAuth: false,
                },
              );
              if (chResp.ok) totalChapters += chapters.length;
            }
            nextDigests[entry.key] = entry.digest;
            saveSentContribDigests(nextDigests);
          }
          await new Promise((r) => setTimeout(r, FALLBACK_CONTRIBUTE_DELAY_MS));
        }
        // Only run one throttled chunk per pass in fallback mode to stay gentle on the API
        break;
      }

      if (collectedSummaries.length > 0) {
        const activeNow = getActiveProfile?.();
        if (activeNow && activeNow.profileId === profile.profileId) {
          const latestWorks = peekProfileLibrary(profile.profileId);
          const { works: normalizedWorks, enrichedCount } = applyCloudNormalizationToLibrary(
            latestWorks,
            collectedSummaries,
            profile,
          );
          if (enrichedCount > 0) {
            totalEnriched = enrichedCount;
            if (typeof ctx.setLibrary === "function") {
              ctx.setLibrary(normalizedWorks);
            }
            if (state.activeView === "library") {
              state.libraryDirty = false;
              ctx.renderLibrary?.();
            } else {
              state.libraryDirty = true;
            }
            if (state.activeView === "home") ctx.renderHome?.();
          }
        }
      }

      if (hasSignedInGlcAccount()) {
        syncCategoriesToCloudLists({ silent: true }).catch(() => {});
        syncFollowedLists({ silent: true }).catch(() => {});
      }

      if (!silent && (totalProcessed > 0 || totalEnriched > 0)) {
        showToast(
          `Normalized ${totalProcessed} title(s)${totalEnriched > 0 ? ` · enriched ${totalEnriched} locally` : ""}${totalChapters > 0 ? ` · ${totalChapters} ch.` : ""}`,
        );
      }
      return { processed: totalProcessed, chaptersSynced: totalChapters, enrichedCount: totalEnriched };
    } catch {
      return { processed: totalProcessed, chaptersSynced: totalChapters, enrichedCount: totalEnriched };
    } finally {
      isContributingCatalog = false;
    }
  }

  function loadFollowedLists() {
    try {
      const raw = localStorage.getItem(FOLLOWED_LISTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveFollowedLists(records) {
    try {
      localStorage.setItem(FOLLOWED_LISTS_KEY, JSON.stringify(Array.isArray(records) ? records : []));
    } catch {
      // ignore quota errors
    }
  }

  function loadOwnedListsCache() {
    try {
      const raw = localStorage.getItem(OWNED_LISTS_CACHE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveOwnedListsCache(lists) {
    try {
      localStorage.setItem(OWNED_LISTS_CACHE_KEY, JSON.stringify(Array.isArray(lists) ? lists : []));
    } catch {
      // ignore quota errors
    }
  }

  function getCategoryListBadge(categoryName) {
    const clean = String(categoryName || "").trim().toLowerCase();
    if (!clean) return null;
    const profile = getActiveProfile?.();
    if (!profile) return null;
    const map = buildCategoryListBadgeMap(loadOwnedListsCache(), loadFollowedLists(), profile);
    return map.get(clean) || null;
  }

  async function toggleFollowListApi(slugOrId) {
    const resp = await apiFetch(`/v1/lists/${encodeURIComponent(slugOrId)}/follow`, {
      method: "POST",
      body: {},
      requireAuth: true,
    });
    if (!resp.ok) return null;
    return resp.json().catch(() => null);
  }

  let isSyncingCategoryLists = false;

  async function syncCategoriesToCloudLists({
    silent = true,
    includePrivateProfile = false,
    onlyCategoryName = null,
    visibility = null,
    isNsfw = null,
    description = null,
  } = {}) {
    if (isSyncingCategoryLists || state.incognitoMode) return [];
    if (!hasSignedInGlcAccount()) return [];
    const profile = getActiveProfile?.();
    if (!profile) return [];
    // Without a category name this is the automatic run, not someone pressing Share.
    if (!onlyCategoryName && !(isCatalogAutoContributeEnabled() && profileAllowsAutoContribution(profile))) return [];

    isSyncingCategoryLists = true;
    try {
      const works = peekProfileLibrary(profile.profileId);
      const categories = loadProfileCategories(profile.profileId);
      const followedSet = new Set(
        loadFollowedLists()
          .filter((r) => r?.profileId === profile.profileId)
          .map((r) => String(r.categoryName || "").trim().toLowerCase()),
      );
      const ownedCategories = onlyCategoryName
        ? categories
        : categories.filter((c) => !followedSet.has(String(c?.name || "").trim().toLowerCase()));
      const syncable = onlyCategoryName ? works : works.filter((w) => isPublicIndexableWork(w, profile));
      const payloads = buildCategorySyncPayloads(syncable, ownedCategories, profile, {
        includePrivateProfile,
        onlyCategoryName,
        visibility,
        isNsfw,
        description,
      });
      if (!payloads.length) return [];

      const resp = await apiFetch("/v1/me/lists/sync-categories", {
        method: "POST",
        body: { categories: payloads },
        requireAuth: true,
      });
      if (!resp.ok) {
        if (!silent) showToast(`Failed to sync category lists (HTTP ${resp.status})`);
        return [];
      }
      const data = await resp.json().catch(() => ({}));
      const synced = Array.isArray(data.lists) ? data.lists : [];
      if (synced.length > 0) {
        const mergedCache = new Map(loadOwnedListsCache().map((l) => [l.listId, l]));
        for (const item of synced) {
          if (item?.listId) mergedCache.set(item.listId, item);
        }
        saveOwnedListsCache(Array.from(mergedCache.values()));
      }
      return synced;
    } catch {
      return [];
    } finally {
      isSyncingCategoryLists = false;
    }
  }

  let isSyncingFollowedLists = false;

  async function syncFollowedLists({ force = false, silent = true } = {}) {
    if (isSyncingFollowedLists || state.incognitoMode) return { updatedLists: 0, addedTitles: 0 };
    if (!hasSignedInGlcAccount()) return { updatedLists: 0, addedTitles: 0 };
    const profile = getActiveProfile?.();
    if (!profile) return { updatedLists: 0, addedTitles: 0 };

    isSyncingFollowedLists = true;
    let updatedLists = 0;
    let addedTitles = 0;
    try {
      const resp = await apiFetch("/v1/me/lists", {
        method: "GET",
        requireAuth: true,
      });
      if (!resp.ok) return { updatedLists: 0, addedTitles: 0 };
      const data = await resp.json().catch(() => ({}));
      const owned = Array.isArray(data.owned) ? data.owned : [];
      const following = Array.isArray(data.following) ? data.following : [];
      saveOwnedListsCache(owned);

      let localFollowed = loadFollowedLists();
      const cloudFollowMap = new Map();
      for (const f of following) {
        if (f?.listId) cloudFollowMap.set(`id:${f.listId}`, f);
        if (f?.slug) cloudFollowMap.set(`slug:${f.slug}`, f);
      }

      // Refresh cached follower counts & drop stale live bindings unfollowed on Web Hub
      let recordsChanged = false;
      const nextRecords = [];
      for (const rec of localFollowed) {
        if (rec?.profileId !== profile.profileId) {
          nextRecords.push(rec);
          continue;
        }
        const live =
          (rec.listId && cloudFollowMap.get(`id:${rec.listId}`)) ||
          (rec.slug && cloudFollowMap.get(`slug:${rec.slug}`)) ||
          null;
        if (!live) {
          recordsChanged = true;
          continue;
        }
        if (
          live.followerCount !== rec.followerCount ||
          live.itemCount !== rec.itemCount ||
          live.ownerHandle !== rec.ownerHandle
        ) {
          recordsChanged = true;
        }
        nextRecords.push({
          ...rec,
          followerCount: Math.max(0, Number(live.followerCount || 0) || 0),
          itemCount: Math.max(0, Number(live.itemCount || 0) || 0),
          ownerHandle: live.ownerHandle || rec.ownerHandle,
          visibility: live.visibility || rec.visibility,
        });
      }
      localFollowed = nextRecords;
      if (recordsChanged) saveFollowedLists(localFollowed);

      const toRefresh = selectFollowedListsNeedingRefresh(following, localFollowed, profile, {
        force,
      });

      let works = peekProfileLibrary(profile.profileId);
      let worksMutated = false;
      let cats = loadProfileCategories(profile.profileId);
      let catsMutated = false;

      for (const { cloudList, bound } of toRefresh) {
        const detailResp = await apiFetch(`/v1/lists/${encodeURIComponent(cloudList.slug)}`, {
          method: "GET",
          requireAuth: false,
        });
        if (!detailResp.ok) continue;
        const detail = await detailResp.json().catch(() => null);
        if (!detail?.list) continue;

        const targetCatName = bound?.categoryName || detail.list.title;
        const merged = mergeSharedListIntoLibrary(
          { ...detail, list: { ...detail.list, title: targetCatName } },
          works,
          DEFAULT_MSYNC_CLOUD_API_URL,
        );
        if (merged.addedCount > 0 || merged.updatedCount > 0) {
          works = merged.works;
          worksMutated = true;
          addedTitles += merged.addedCount;
        }
        if (
          !cats.some(
            (c) => String(c?.name || "").trim().toLowerCase() === merged.categoryName.toLowerCase(),
          )
        ) {
          cats = [
            ...cats,
            { id: `cat-${Date.now()}-${updatedLists}`, name: merged.categoryName, order: cats.length },
          ];
          catsMutated = true;
        }
        const normalizedRec = normalizeFollowedListRecord(
          detail.list,
          merged.categoryName,
          profile.profileId,
        );
        if (normalizedRec) {
          localFollowed = upsertFollowedListRecord(localFollowed, normalizedRec);
          recordsChanged = true;
        }
        updatedLists += 1;
      }

      if (recordsChanged) saveFollowedLists(localFollowed);
      if (catsMutated) saveProfileCategories(profile.profileId, cats);
      if (worksMutated && typeof ctx.setLibrary === "function") {
        ctx.setLibrary(works);
        ctx.scheduleSyncPush?.();
      }
      if (worksMutated || catsMutated || recordsChanged || owned.length > 0) {
        if (state.activeView === "library") {
          ctx.renderLibrary?.();
        } else {
          state.libraryDirty = true;
        }
      }

      if (!silent) {
        showToast(
          addedTitles > 0
            ? `Synced followed lists — +${addedTitles} new title(s) added!`
            : "Followed lists are up to date.",
        );
      } else if (addedTitles > 0) {
        showToast(`Followed lists updated (+${addedTitles} new title${addedTitles === 1 ? "" : "s"})`);
      }

      return { updatedLists, addedTitles };
    } catch {
      return { updatedLists, addedTitles };
    } finally {
      isSyncingFollowedLists = false;
    }
  }

  async function unfollowCategoryList(categoryName) {
    const clean = String(categoryName || "").trim();
    if (!clean) return false;
    const profile = getActiveProfile?.();
    if (!profile) return false;

    const records = loadFollowedLists();
    const match = records.find(
      (r) =>
        r?.profileId === profile.profileId &&
        String(r.categoryName || "").trim().toLowerCase() === clean.toLowerCase(),
    );
    if (!match) return false;

    if (hasSignedInGlcAccount() && (match.slug || match.listId)) {
      try {
        const res = await toggleFollowListApi(match.slug || match.listId);
        // Endpoint toggles follow; if it flipped to true due to stale state, toggle back to false
        if (res && res.following === true) {
          await toggleFollowListApi(match.slug || match.listId);
        }
      } catch {
        // still unbind locally so user isn't stuck
      }
    }

    const next = removeFollowedListRecord(records, profile.profileId, clean);
    saveFollowedLists(next);
    ctx.renderLibrary?.();
    showToast(`Unfollowed "${clean}" — your saved titles stay in Library.`);
    return true;
  }

  async function shareCategoryAsList(categoryName) {
    const cleanName = String(categoryName || "").trim();
    if (!cleanName) return null;
    if (!hasSignedInGlcAccount()) {
      showToast("Sign in with GL Account to share categories as lists.");
      startGlcOAuthSignIn?.();
      return null;
    }
    const profile = getActiveProfile?.();
    if (!profile) return null;

    const isPrivProf = isPrivateOrNsfwProfile(profile);
    if (isPrivProf) {
      const ok = window.confirm(
        `Category "${cleanName}" belongs to a Hidden/NSFW profile. Share it as an 18+ list anyway?`,
      );
      if (!ok) return null;
    }

    const visChoice = window.prompt(
      `Choose visibility for "${cleanName}":\n- unlisted (anyone with the link)\n- public (visible on Community Lists)\n- private (only you)`,
      "unlisted",
    );
    if (visChoice === null) return null;
    const normVis = visChoice.trim().toLowerCase();
    const visibility =
      normVis === "public" || normVis === "private" || normVis === "unlisted" ? normVis : "unlisted";

    showToast(`Syncing "${cleanName}" to Komikumo Lists…`);

    // Resolve any titles in this category that do not yet have a canonical cloudWorkId
    const currentWorks = peekProfileLibrary(profile.profileId);
    let updatedAny = false;
    const nextWorks = currentWorks.map((w) => ({ ...w }));
    for (let i = 0; i < nextWorks.length; i++) {
      const w = nextWorks[i];
      const inCat = (w.categories || []).some(
        (c) => String(c || "").trim().toLowerCase() === cleanName.toLowerCase(),
      );
      if (!inCat || w.cloudWorkId) continue;
      try {
        const resolved = await resolveCloudWork(w);
        if (resolved?.workId) {
          nextWorks[i].cloudWorkId = resolved.workId;
          updatedAny = true;
        }
      } catch {
        // skip unresolved work
      }
    }
    if (updatedAny && typeof ctx.setLibrary === "function") {
      ctx.setLibrary(nextWorks);
    }

    const synced = await syncCategoriesToCloudLists({
      silent: false,
      includePrivateProfile: isPrivProf,
      onlyCategoryName: cleanName,
      visibility,
      isNsfw: isPrivProf ? true : undefined,
    });
    const list = synced[0];
    if (!list?.slug) {
      showToast(`Could not publish "${cleanName}" — ensure it has at least one catalog-matched title.`);
      return null;
    }

    ctx.renderLibrary?.();
    const shareUrl = `${DEFAULT_HUB_ORIGIN}/l/${encodeURIComponent(list.slug)}`;
    const followerSuffix = list.followerCount > 0 ? ` · ${list.followerCount} followers` : "";
    try {
      await navigator.clipboard?.writeText(shareUrl);
      showToast(`List "${list.title}" (${visibility}${followerSuffix}) link copied: ${shareUrl}`);
    } catch {
      window.prompt(`Share link for "${list.title}" (${visibility}):`, shareUrl);
    }
    return list;
  }

  async function importSharedList(rawSlugOrUrl, { follow = true } = {}) {
    const slug = parseSharedListSlug(rawSlugOrUrl);
    if (!slug) {
      showToast("Invalid Komikumo List link or slug.");
      return null;
    }
    const profile = getActiveProfile?.();
    if (!profile) return null;

    showToast("Loading shared list…");
    try {
      const resp = await apiFetch(`/v1/lists/${encodeURIComponent(slug)}`, {
        method: "GET",
        requireAuth: false,
      });
      if (!resp.ok) {
        showToast(
          resp.status === 404
            ? "Shared list not found or is private."
            : `Failed to load shared list (HTTP ${resp.status}).`,
        );
        return null;
      }
      const detail = await resp.json();
      if (detail?.list?.isNsfw) {
        const ok = window.confirm(
          `"${detail.list.title}" is marked 18+ NSFW by @${detail.list.ownerHandle || "reader"}. Import it into your active profile?`,
        );
        if (!ok) return null;
      }

      const existingWorks = peekProfileLibrary(profile.profileId);
      const merged = mergeSharedListIntoLibrary(detail, existingWorks, DEFAULT_MSYNC_CLOUD_API_URL);

      const existingCats = loadProfileCategories(profile.profileId);
      if (
        !existingCats.some(
          (c) => String(c?.name || "").trim().toLowerCase() === merged.categoryName.toLowerCase(),
        )
      ) {
        saveProfileCategories(profile.profileId, [
          ...existingCats,
          { id: `cat-${Date.now()}`, name: merged.categoryName, order: existingCats.length },
        ]);
      }

      if (typeof ctx.setLibrary === "function") {
        ctx.setLibrary(merged.works);
      }

      let isFollowingLive = false;
      let followerCount = Math.max(0, Number(detail?.list?.followerCount || 0) || 0);
      if (follow && hasSignedInGlcAccount() && detail?.list && !detail.list.isOwner) {
        if (detail.list.isFollowing) {
          isFollowingLive = true;
        } else {
          const followRes = await toggleFollowListApi(detail.list.slug || slug).catch(() => null);
          if (followRes?.following) {
            isFollowingLive = true;
            followerCount = Math.max(0, Number(followRes.followerCount ?? followerCount) || 0);
          }
        }
        if (isFollowingLive) {
          const rec = normalizeFollowedListRecord(
            { ...detail.list, followerCount },
            merged.categoryName,
            profile.profileId,
          );
          if (rec) {
            saveFollowedLists(upsertFollowedListRecord(loadFollowedLists(), rec));
          }
        }
      }

      state.selectedCategory = merged.categoryName;
      ctx.switchView?.("library");
      ctx.renderLibrary?.();
      ctx.scheduleSyncPush?.();
      showToast(
        isFollowingLive
          ? `Following "${merged.categoryName}" (@${detail.list.ownerHandle} · ${followerCount} followers) — ${merged.addedCount} new, ${merged.updatedCount} tagged. Auto-updates on sync!`
          : `Loaded "${merged.categoryName}" (${merged.addedCount} new, ${merged.updatedCount} tagged) — ready without installing sources!`,
      );
      return merged;
    } catch (err) {
      showToast(`Failed to import list: ${err?.message || "network error"}`);
      return null;
    }
  }

  function scheduleLibraryCatalogContribution(delayMs = 2500) {
    if (!isCatalogAutoContributeEnabled() || state.incognitoMode) return;
    if (contribTimer) clearTimeout(contribTimer);
    contribTimer = setTimeout(() => {
      contribTimer = null;
      contributeLibraryToCatalog({ force: false, silent: true }).catch(() => {});
    }, Math.max(250, Number(delayMs) || 2500));
  }

  function renderCatalogContribSwitch() {
    $("btn-toggle-catalog-contrib")?.setAttribute("aria-checked", String(isCatalogAutoContributeEnabled()));
  }

  /** Whether the catalog server may hear about this title without anyone asking for it. */
  function mayLookUpAutomatically(work) {
    const profile = getActiveProfile?.();
    return (
      !state.incognitoMode &&
      isCatalogAutoContributeEnabled() &&
      profileAllowsAutoContribution(profile) &&
      isPublicIndexableWork(work, profile)
    );
  }

  function setSocialPanelAwaitingTap(awaiting) {
    const ask = $("detail-social-ask");
    if (ask) ask.hidden = !awaiting;
    const live = $("detail-social-live");
    if (live) live.hidden = awaiting;
  }

  async function loadWorkSocialPanel(work, { requested = false } = {}) {
    const wrap = $("detail-social-wrap");
    const listEl = $("detail-social-comments");
    const statusEl = $("detail-social-status");
    const authHint = $("detail-social-auth-hint");
    const composer = $("detail-social-composer");
    if (!wrap || !listEl) return;

    activeDetailCloudWork = null;
    pendingDetailWork = work;
    if (!isPublicIndexableWork(work, getActiveProfile?.())) {
      wrap.hidden = true;
      return;
    }

    wrap.hidden = false;
    // Looking up ratings sends this title's details, so without a yes, or in incognito, it waits for a tap.
    if (!requested && !mayLookUpAutomatically(work)) {
      setSocialPanelAwaitingTap(true);
      return;
    }
    setSocialPanelAwaitingTap(false);
    if (statusEl) statusEl.textContent = "Loading community ratings & comments…";
    listEl.innerHTML = "";
    const signedIn = hasSignedInGlcAccount();
    if (authHint) authHint.hidden = signedIn;
    if (composer) composer.hidden = !signedIn;

    try {
      const summary = await resolveCloudWork(work);
      if (pendingDetailWork !== work) return;
      if (!summary) {
        $("detail-social-stars").innerHTML = "";
        $("detail-social-rating-summary").textContent = "No ratings yet";
        if (statusEl) statusEl.textContent = NOT_IN_CATALOG_MESSAGE;
        return;
      }
      activeDetailCloudWork = summary;
      renderRatingStars($("detail-social-stars"), summary.workId, summary);
      const reload = async () => {
        const comments = await fetchComments(summary.workId, { sort: detailSort });
        if (pendingDetailWork !== work) return;
        if (statusEl) {
          statusEl.textContent = `${comments.length} comment(s)`;
        }
        renderCommentsList(listEl, summary.workId, comments, reload);
      };
      await reload();
    } catch {
      if (pendingDetailWork !== work) return;
      if (statusEl) statusEl.textContent = "Community Hub offline right now.";
    }
  }

  async function submitDetailComment() {
    if (!activeDetailCloudWork?.workId) {
      showToast("Wait for community section to finish loading.");
      return;
    }
    const input = $("detail-social-input");
    const spoiler = $("detail-social-spoiler");
    const body = input?.value?.trim() || "";
    if (!body) return;
    try {
      await postComment(activeDetailCloudWork.workId, {
        body,
        isSpoiler: Boolean(spoiler?.checked),
      });
      if (input) input.value = "";
      if (spoiler) spoiler.checked = false;
      showToast("Comment posted!");
      const comments = await fetchComments(activeDetailCloudWork.workId, { sort: detailSort });
      renderCommentsList($("detail-social-comments"), activeDetailCloudWork.workId, comments, async () => {
        const fresh = await fetchComments(activeDetailCloudWork.workId, { sort: detailSort });
        renderCommentsList($("detail-social-comments"), activeDetailCloudWork.workId, fresh, () => {});
      });
    } catch (err) {
      showToast(err.message);
    }
  }

  // The library entry carries the tags that mark a title as adult; the open chapter doesn't.
  function findLibraryWorkByTitle(title) {
    const profileId = getActiveProfile?.()?.profileId;
    const works = profileId ? peekProfileLibrary(profileId) : [];
    return (Array.isArray(works) ? works : []).find((w) => w?.canonicalTitle === title) || null;
  }

  async function openReaderChapterComments() {
    const modal = $("modal-chapter-comments");
    const titleEl = $("chapter-comments-title");
    const subEl = $("chapter-comments-sub");
    const listEl = $("chapter-comments-list");
    const authHint = $("chapter-comments-auth-hint");
    const composer = $("chapter-comments-composer");
    if (!modal || !listEl) return;

    const meta = state.reader?.meta || {};
    const seriesTitle = meta.seriesTitle || state.reader?.title || "Chapter";
    const activeWork = state.detailWork && state.detailWork.canonicalTitle === seriesTitle
      ? state.detailWork
      : findLibraryWorkByTitle(seriesTitle) || { canonicalTitle: seriesTitle, isNsfw: Boolean(meta.isNsfw) };
    if (!isPublicIndexableWork(activeWork, getActiveProfile?.())) {
      showToast("Community comments are disabled for Private Vault / NSFW entries.");
      return;
    }
    const chapterNum =
      meta.chapterNumber != null && Number.isFinite(Number(meta.chapterNumber))
        ? Number(meta.chapterNumber)
        : null;

    if (titleEl) {
      titleEl.textContent =
        chapterNum != null ? `Chapter ${chapterNum} Comments` : "Chapter Comments";
    }
    if (subEl) subEl.textContent = seriesTitle;
    listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">Loading comments…</div>`;
    const signedIn = hasSignedInGlcAccount();
    if (authHint) authHint.hidden = signedIn;
    if (composer) composer.hidden = !signedIn;
    modal.classList.add("open");
    activeChapterCtx = null;

    try {
      const summary = await resolveCloudWork(activeWork);
      if (!summary) {
        listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">${NOT_IN_CATALOG_MESSAGE}</div>`;
        return;
      }
      activeChapterCtx = { workId: summary.workId, chapterNumber: chapterNum };
      const reload = async () => {
        const comments = await fetchComments(summary.workId, {
          chapterNumber: chapterNum,
          sort: chapterSort,
        });
        renderCommentsList(listEl, summary.workId, comments, reload);
      };
      await reload();
    } catch {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">Could not load comments right now.</div>`;
    }
  }

  async function submitChapterComment() {
    if (!activeChapterCtx?.workId) return;
    const input = $("chapter-comments-input");
    const spoiler = $("chapter-comments-spoiler");
    const body = input?.value?.trim() || "";
    if (!body) return;
    try {
      await postComment(activeChapterCtx.workId, {
        body,
        chapterNumber: activeChapterCtx.chapterNumber,
        isSpoiler: Boolean(spoiler?.checked),
      });
      if (input) input.value = "";
      if (spoiler) spoiler.checked = false;
      showToast("Comment posted!");
      await openReaderChapterComments();
    } catch (err) {
      showToast(err.message);
    }
  }

  function bindSocialEvents() {
    renderCatalogContribSwitch();
    $("btn-toggle-catalog-contrib")?.addEventListener("click", () => {
      const next = !isCatalogAutoContributeEnabled();
      const saved = setCatalogAutoContributeEnabled(next);
      renderCatalogContribSwitch();
      if (!saved) {
        showToast(
          next
            ? "Storage is full, so this could not be turned on."
            : "Storage is full. Smart Library Normalization is off until you close the app.",
        );
        return;
      }
      showToast(
        next
          ? "Smart Library Normalization is on. Details of your titles are sent to Komikumo."
          : "Smart Library Normalization is off. It no longer sends anything.",
      );
      if (next) {
        scheduleLibraryCatalogContribution(500);
      }
    });

    $("btn-detail-social-load")?.addEventListener("click", () => {
      if (pendingDetailWork) loadWorkSocialPanel(pendingDetailWork, { requested: true }).catch(() => {});
    });
    $("btn-detail-social-post")?.addEventListener("click", submitDetailComment);
    $("btn-detail-social-signin")?.addEventListener("click", () => {
      $("modal-work-detail")?.classList.remove("open");
      startGlcOAuthSignIn?.();
    });
    document.querySelectorAll("[data-detail-social-sort]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        detailSort = btn.dataset.detailSocialSort === "top" ? "top" : "new";
        document.querySelectorAll("[data-detail-social-sort]").forEach((b) => {
          b.setAttribute("aria-pressed", String(b.dataset.detailSocialSort === detailSort));
        });
        if (activeDetailCloudWork?.workId) {
          const comments = await fetchComments(activeDetailCloudWork.workId, { sort: detailSort }).catch(() => []);
          renderCommentsList($("detail-social-comments"), activeDetailCloudWork.workId, comments, () => {});
        }
      });
    });

    $("btn-reader-comments")?.addEventListener("click", openReaderChapterComments);
    $("btn-close-chapter-comments")?.addEventListener("click", () => {
      $("modal-chapter-comments")?.classList.remove("open");
    });
    $("modal-chapter-comments")?.addEventListener("click", (ev) => {
      if (ev.target === $("modal-chapter-comments")) {
        $("modal-chapter-comments").classList.remove("open");
      }
    });
    $("btn-chapter-comments-post")?.addEventListener("click", submitChapterComment);
    $("btn-chapter-comments-signin")?.addEventListener("click", () => {
      $("modal-chapter-comments")?.classList.remove("open");
      startGlcOAuthSignIn?.();
    });
    document.querySelectorAll("[data-chapter-social-sort]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        chapterSort = btn.dataset.chapterSocialSort === "top" ? "top" : "new";
        document.querySelectorAll("[data-chapter-social-sort]").forEach((b) => {
          b.setAttribute("aria-pressed", String(b.dataset.chapterSocialSort === chapterSort));
        });
        if (activeChapterCtx?.workId) {
          await openReaderChapterComments();
        }
      });
    });
  }

  return {
    loadWorkSocialPanel,
    openReaderChapterComments,
    fetchWorkDetails,
    mayLookUpAutomatically,
    syncCloudChapters,
    contributeLibraryToCatalog,
    scheduleLibraryCatalogContribution,
    renderCatalogContribSwitch,
    syncCategoriesToCloudLists,
    syncFollowedLists,
    unfollowCategoryList,
    getCategoryListBadge,
    shareCategoryAsList,
    importSharedList,
    bindSocialEvents,
  };
}
