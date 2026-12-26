/**
 * Open-Standard Source Formats & Tier 4 Sandboxed JS Runner for MSync Core.
 *
 * Supports:
 * 1. OPDS 1.2 (Atom XML + OPDS-PSE page streaming) & OPDS 2.0 (Readium JSON)
 * 2. RSS 2.0 & Atom 1.0 Webcomic Feeds (enclosures, Media RSS, inline HTML images)
 * 3. Remote WebDAV Archive Sources (PROPFIND directory browsing + .cbz/.zip extraction)
 * 4. Local/Remote PDF Comic Page Extraction (embedded JPEG/PNG stream reader)
 * 5. Tier 4 Sandboxed JS Plugins (`js_sandbox`, sans-I/O, strict global shadowing & SSRF allowlist)
 */

const IMAGE_EXT_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
const ARCHIVE_EXT_RE = /\.(cbz|zip)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const OPDS_PSE_REL = "http://vaemendis.net/opds-pse/ns";
const OPDS_ACQ_PREFIX = "http://opds-spec.org/acquisition";
const OPDS_IMAGE_REL = "http://opds-spec.org/image";
const OPDS_THUMB_REL = "http://opds-spec.org/image/thumbnail";

export const MAX_JS_SANDBOX_SCRIPT_BYTES = 256 * 1024;
export const MAX_ARCHIVE_BYTES = 150 * 1024 * 1024;

export function naturalCompare(a, b) {
  const pa = String(a || "").toLowerCase().match(/(\d+|\D+)/g) || [];
  const pb = String(b || "").toLowerCase().match(/(\d+|\D+)/g) || [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]) ? BigInt(pa[i]) : null;
    const nb = /^\d+$/.test(pb[i]) ? BigInt(pb[i]) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    }
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

export function guessImageMime(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".avif")) return "image/avif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  return "image/jpeg";
}

function decodeXmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripHtml(str) {
  return decodeXmlEntities(String(str || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveTemplateUrl(baseUrl, candidate) {
  const trimmed = String(candidate || "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  const hasBraces = trimmed.includes("{") || trimmed.includes("}");
  const escaped = hasBraces ? trimmed.replace(/\{/g, "%7B").replace(/\}/g, "%7D") : trimmed;
  try {
    const resolved = new URL(escaped, baseUrl).toString();
    return hasBraces ? resolved.replace(/%7B/gi, "{").replace(/%7D/gi, "}") : resolved;
  } catch {
    return trimmed;
  }
}

function isLinkLocalOrMetadataIp(host) {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) {
    const parts = lower.split(".").map((n) => Number(n));
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 169 && b === 254) return true;
    if (a === 0 || a >= 224) return true;
    return false;
  }
  if (lower.includes(":")) {
    if (lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
      return true;
    }
    if (lower.startsWith("::ffff:")) {
      return isLinkLocalOrMetadataIp(lower.slice("::ffff:".length));
    }
  }
  return false;
}

function isPrivateIpLiteral(host) {
  const lower = host.toLowerCase();
  // IPv4 literal
  if (/^\d+\.\d+\.\d+\.\d+$/.test(lower)) {
    const parts = lower.split(".").map((n) => Number(n));
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && (b & 0xc0) === 64) return true;
    if (a >= 224) return true;
    return false;
  }
  // IPv6 literal
  if (lower.includes(":")) {
    const clean = lower.replace(/^\[|\]$/g, "");
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) return true;
    if (clean.startsWith("::ffff:")) {
      const mapped = clean.slice("::ffff:".length);
      if (isPrivateIpLiteral(mapped)) return true;
    }
  }
  return false;
}

function isLanOrLocalHost(host) {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLinkLocalOrMetadataIp(clean)) return false;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".lan") ||
    clean.endsWith(".home.arpa")
  ) {
    return true;
  }
  return isPrivateIpLiteral(clean);
}

export function validateSandboxedHttpsUrl(rawUrl, allowedHosts = null) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\u0000-\u001f\\]/.test(trimmed)) {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`URL scheme must be https: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded credentials in URL are not allowed");
  }
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateIpLiteral(host)
  ) {
    throw new Error(`Blocked private/loopback/local host: ${host}`);
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const ok = allowedHosts.some((p) => {
      const clean = String(p || "").trim().replace(/\.+$/, "").toLowerCase();
      return clean && (host === clean || host.endsWith(`.${clean}`));
    });
    if (!ok) {
      throw new Error(`Host '${host}' is not in allowedHosts`);
    }
  }
  return host;
}

/**
 * Validates URLs for user-configured self-hosted OPDS and WebDAV servers.
 * Permits cleartext `http://` ONLY on private LAN / localhost / `.local` addresses,
 * blocks cloud metadata / link-local endpoints (`169.254.x.x`, `fe80::`) on all schemes,
 * and requires `https://` for all public hosts.
 */
export function validateSelfHostedUrl(rawUrl, allowedHosts = null) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || /[\u0000-\u001f\\]/.test(trimmed)) {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Malformed URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported URL scheme: ${trimmed}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Embedded credentials in URL are not allowed");
  }
  const host = parsed.hostname.replace(/\.+$/, "").toLowerCase();
  if (!host || isLinkLocalOrMetadataIp(host)) {
    throw new Error(`Blocked link-local or cloud metadata host: ${host}`);
  }
  if (parsed.protocol === "http:" && !isLanOrLocalHost(host)) {
    throw new Error(`Cleartext http:// is only allowed for private LAN or localhost servers: ${trimmed}`);
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const ok = allowedHosts.some((p) => {
      const clean = String(p || "").trim().replace(/\.+$/, "").toLowerCase();
      return clean && (host === clean || host.endsWith(`.${clean}`));
    });
    if (!ok) {
      throw new Error(`Host '${host}' is not in allowedHosts`);
    }
  }
  return host;
}

function parseXmlAttrs(attrStr) {
  const attrs = {};
  const re = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr || "")) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function extractTagBlocks(xml, localTag) {
  const blocks = [];
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localTag}\\b([^>]*)>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTag}>`,
    "gi",
  );
  let m;
  while ((m = re.exec(xml)) !== null) {
    blocks.push({ attrs: parseXmlAttrs(m[1]), inner: m[2] });
  }
  return blocks;
}

function extractFirstTagText(xml, localTag) {
  const blocks = extractTagBlocks(xml, localTag);
  if (!blocks.length) return null;
  return decodeXmlEntities(blocks[0].inner).trim();
}

function extractSelfOrOpenTags(xml, localTag) {
  const tags = [];
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localTag}\\b([^>]*?)(?:\\/?)>`, "gi");
  let m;
  while ((m = re.exec(xml)) !== null) {
    tags.push(parseXmlAttrs(m[1]));
  }
  return tags;
}

// ---------------------------------------------------------------------------
// Unified Format Auto-Detector
// ---------------------------------------------------------------------------

export function detectOpenFormat(url, body = "", contentType = "") {
  const text = String(body || "").trimStart();
  const ct = String(contentType || "").toLowerCase();
  const head = text.slice(0, 4096);

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object") {
        if (obj.payloadJson && obj.signatureHex) return "msync_signed_repo";
        if (obj.kind === "js_sandbox" && obj.manifest && obj.script) return "js_sandbox";
        if (
          obj.metadata &&
          typeof obj.metadata === "object" &&
          (Array.isArray(obj.publications) ||
            Array.isArray(obj.navigation) ||
            Array.isArray(obj.groups) ||
            Array.isArray(obj.readingOrder))
        ) {
          return "opds_2_0";
        }
      }
    } catch {
      // fall through
    }
  }

  if (/<(?:[a-z0-9_-]+:)?multistatus\b/i.test(head)) {
    return "webdav_multistatus";
  }

  if (/<feed\b/i.test(head)) {
    if (
      ct.includes("opds-catalog") ||
      /opds-spec\.org|opds-catalog|opds-pse/i.test(head)
    ) {
      return "opds_1_2";
    }
    return "atom_1_0";
  }

  if (/<rss\b|<rdf:rdf\b/i.test(head)) {
    return "rss_2_0";
  }

  if (/^(webdavs?|davs?):\/\//i.test(String(url || "").trim())) {
    return "webdav_multistatus";
  }

  return "unknown";
}

// ---------------------------------------------------------------------------
// 1. OPDS 1.2 (Atom XML + OPDS-PSE) & OPDS 2.0 (Readium JSON)
// ---------------------------------------------------------------------------

export function parseOpds12Xml(xml, baseUrl) {
  const withoutEntries = String(xml || "").replace(/<entry\b[\s\S]*?<\/entry>/gi, "");
  const title = extractFirstTagText(withoutEntries, "title") || "OPDS Catalog";

  let searchTemplate = null;
  let nextHref = null;
  for (const attrs of extractSelfOrOpenTags(withoutEntries, "link")) {
    const rel = (attrs.rel || "").toLowerCase();
    const href = attrs.href || "";
    if (!href) continue;
    const resolved = resolveTemplateUrl(baseUrl, href);
    if (rel === "next" && !nextHref) nextHref = resolved;
    if (rel === "search" && !searchTemplate && /\{searchterms\}/i.test(resolved)) {
      searchTemplate = resolved;
    }
  }

  const entries = [];
  for (const block of extractTagBlocks(xml, "entry")) {
    const entryTitle = extractFirstTagText(block.inner, "title");
    if (!entryTitle) continue;
    const id = extractFirstTagText(block.inner, "id") || entryTitle;
    const authorBlock = extractTagBlocks(block.inner, "author")[0];
    const author = authorBlock ? extractFirstTagText(authorBlock.inner, "name") : null;
    const rawSummary = extractFirstTagText(block.inner, "summary") || extractFirstTagText(block.inner, "content");
    const summary = rawSummary ? stripHtml(rawSummary) : null;

    let thumb = null;
    let fullImage = null;
    let subsectionHref = null;
    let pseHref = null;
    let pseCount = 0;
    let acquisitionHref = null;
    let acquisitionType = null;

    for (const attrs of extractSelfOrOpenTags(block.inner, "link")) {
      const rel = (attrs.rel || "").toLowerCase();
      const type = (attrs.type || "").toLowerCase();
      const href = attrs.href || "";
      if (!href) continue;
      const resolved = resolveTemplateUrl(baseUrl, href);

      if (rel === OPDS_PSE_REL || rel.includes("opds-pse")) {
        pseHref = resolved;
        const countKey = Object.keys(attrs).find((k) => k === "count" || k.endsWith(":count"));
        pseCount = Math.max(0, parseInt(attrs[countKey] || "0", 10) || 0);
      } else if (rel === OPDS_THUMB_REL) {
        thumb = resolved;
      } else if (rel === OPDS_IMAGE_REL) {
        fullImage = resolved;
      } else if (rel.startsWith(OPDS_ACQ_PREFIX)) {
        const isArchive = type.includes("cbz") || type.includes("zip") || ARCHIVE_EXT_RE.test(resolved);
        if (!acquisitionHref || isArchive) {
          acquisitionHref = resolved;
          acquisitionType = type;
        }
      } else if (type.includes("profile=opds-catalog") || rel === "subsection") {
        if (!subsectionHref) subsectionHref = resolved;
      }
    }

    entries.push({
      id,
      title: entryTitle,
      author,
      summary,
      thumbnailUrl: thumb || fullImage,
      subsectionHref,
      pseHref,
      pseCount,
      acquisitionHref,
      acquisitionType,
      manifestHref: null,
    });
  }

  return { title, searchTemplate, nextHref, entries, readingOrderImageUrls: [] };
}

function localizedText(val) {
  if (typeof val === "string") return val.trim();
  if (val && typeof val === "object") {
    const first = Object.values(val).find((v) => typeof v === "string" && v.trim());
    return first ? first.trim() : "";
  }
  return "";
}

function normalizeRels(rel) {
  if (typeof rel === "string") return [rel.trim().toLowerCase()];
  if (Array.isArray(rel)) return rel.map((r) => String(r || "").trim().toLowerCase()).filter(Boolean);
  return [];
}

function extractOpds2Author(author) {
  if (typeof author === "string") return author.trim() || null;
  if (Array.isArray(author)) {
    const joined = author.map(extractOpds2Author).filter(Boolean).join(", ");
    return joined || null;
  }
  if (author && typeof author === "object") {
    return localizedText(author.name) || null;
  }
  return null;
}

export function parseOpds20Json(raw, baseUrl) {
  const root = typeof raw === "string" ? JSON.parse(raw) : raw;
  const title = localizedText(root?.metadata?.title) || "OPDS Catalog";

  let searchTemplate = null;
  let nextHref = null;
  for (const link of Array.isArray(root?.links) ? root.links : []) {
    if (!link?.href) continue;
    const rels = normalizeRels(link.rel);
    const resolved = resolveTemplateUrl(baseUrl, link.href);
    if (rels.includes("next") && !nextHref) nextHref = resolved;
    if (rels.includes("search") && !searchTemplate) {
      searchTemplate = resolved
        .replace(/\{\?query\}/gi, "?query={searchTerms}")
        .replace(/\{query\}/gi, "{searchTerms}");
    }
  }

  const readingOrderImageUrls = [];
  for (const item of Array.isArray(root?.readingOrder) ? root.readingOrder : []) {
    if (!item?.href) continue;
    const type = String(item.type || "").toLowerCase();
    if (type.startsWith("image/") || IMAGE_EXT_RE.test(item.href)) {
      readingOrderImageUrls.push(resolveTemplateUrl(baseUrl, item.href));
    }
  }

  const entries = [];
  const pushPublication = (pub) => {
    const meta = pub?.metadata;
    if (!meta) return;
    const pubTitle = localizedText(meta.title);
    if (!pubTitle) return;
    const id = String(meta.identifier || pubTitle);
    const author = extractOpds2Author(meta.author);
    const summary = localizedText(meta.description) || null;
    const images = Array.isArray(pub.images) ? pub.images : [];
    const thumb = images[0]?.href ? resolveTemplateUrl(baseUrl, images[0].href) : null;

    let pseHref = null;
    let pseCount = 0;
    let acquisitionHref = null;
    let acquisitionType = null;
    let manifestHref = null;

    for (const l of Array.isArray(pub.links) ? pub.links : []) {
      if (!l?.href) continue;
      const type = String(l.type || "").toLowerCase();
      const rels = normalizeRels(l.rel);
      const resolved = resolveTemplateUrl(baseUrl, l.href);

      if (rels.some((r) => r.includes("opds-pse"))) {
        pseHref = resolved;
        pseCount = Math.max(0, Number(l.properties?.numberOfItems ?? l.numberOfItems ?? 0) || 0);
      } else if (type.includes("divina+json") || type.includes("webpub+json")) {
        manifestHref = resolved;
      } else if (rels.some((r) => r.startsWith(OPDS_ACQ_PREFIX) || r === "acquisition")) {
        const isArchive = type.includes("cbz") || type.includes("zip") || ARCHIVE_EXT_RE.test(resolved);
        if (!acquisitionHref || isArchive) {
          acquisitionHref = resolved;
          acquisitionType = type;
        }
      }
    }

    entries.push({
      id,
      title: pubTitle,
      author,
      summary,
      thumbnailUrl: thumb,
      subsectionHref: null,
      pseHref,
      pseCount,
      acquisitionHref,
      acquisitionType,
      manifestHref,
    });
  };

  for (const p of Array.isArray(root?.publications) ? root.publications : []) pushPublication(p);
  for (const g of Array.isArray(root?.groups) ? root.groups : []) {
    for (const p of Array.isArray(g?.publications) ? g.publications : []) pushPublication(p);
    for (const n of Array.isArray(g?.navigation) ? g.navigation : []) {
      if (n?.href && n?.title) {
        const resolved = resolveTemplateUrl(baseUrl, n.href);
        entries.push({ id: resolved, title: String(n.title), subsectionHref: resolved });
      }
    }
  }
  if (!entries.length) {
    for (const n of Array.isArray(root?.navigation) ? root.navigation : []) {
      if (n?.href && n?.title) {
        const resolved = resolveTemplateUrl(baseUrl, n.href);
        entries.push({ id: resolved, title: String(n.title), subsectionHref: resolved });
      }
    }
  }

  return { title, searchTemplate, nextHref, entries, readingOrderImageUrls };
}

export function parseOpdsFeed(body, baseUrl) {
  const trimmed = String(body || "").trimStart();
  return trimmed.startsWith("{") ? parseOpds20Json(trimmed, baseUrl) : parseOpds12Xml(body, baseUrl);
}

export function pickOpdsAutoDescendLink(feed) {
  const entries = Array.isArray(feed?.entries) ? feed.entries : [];
  if (!entries.length) return null;
  const allNavOnly = entries.every(
    (e) =>
      Boolean(e.subsectionHref) &&
      !e.pseHref &&
      !e.acquisitionHref &&
      !e.manifestHref &&
      !e.thumbnailUrl,
  );
  if (!allNavOnly) return null;
  const preferred = [
    "all series",
    "series",
    "all books",
    "all comics",
    "all manga",
    "comics",
    "manga",
    "new",
    "latest",
    "recent",
    "all",
  ];
  for (const kw of preferred) {
    const exact = entries.find((e) => String(e.title || "").trim().toLowerCase() === kw);
    if (exact?.subsectionHref) return exact.subsectionHref;
    const partial = entries.find((e) => String(e.title || "").toLowerCase().includes(kw));
    if (partial?.subsectionHref) return partial.subsectionHref;
  }
  return null;
}

export class OpdsProvider {
  constructor({ feedUrl, authHeader = null, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    this.id = "opds";
    this.feedUrl = String(feedUrl || "").trim();
    this.authHeader = authHeader || null;
    this.httpFetch = httpFetch;
    this.searchTemplate = null;
  }

  _headers() {
    const h = {
      Accept:
        "application/opds+json, application/atom+xml;profile=opds-catalog, application/atom+xml, application/xml, application/json, */*",
    };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async fetchFeed(url = this.feedUrl) {
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`OPDS feed fetch failed: HTTP ${res.status}`);
    const body = await res.text();
    const parsed = parseOpdsFeed(body, url);
    if (parsed.searchTemplate) this.searchTemplate = parsed.searchTemplate;
    return parsed;
  }

  async fetchFeedWithAutoDescent(startUrl = this.feedUrl, maxDepth = 2) {
    let current = await this.fetchFeed(startUrl);
    const visited = new Set([startUrl]);
    for (let depth = 0; depth < maxDepth; depth++) {
      const next = pickOpdsAutoDescendLink(current);
      if (!next || visited.has(next)) break;
      visited.add(next);
      current = await this.fetchFeed(next);
    }
    return current;
  }

  async search(query = "") {
    const q = String(query || "").trim();
    if (q && this.searchTemplate) {
      const url = this.searchTemplate.replace(/\{searchterms\}/gi, encodeURIComponent(q));
      return this.fetchFeed(url);
    }
    const feed = await this.fetchFeedWithAutoDescent(this.feedUrl);
    if (!q) return feed;
    const lower = q.toLowerCase();
    return {
      ...feed,
      nextHref: null,
      entries: feed.entries.filter(
        (e) => e.title.toLowerCase().includes(lower) || (e.author || "").toLowerCase().includes(lower),
      ),
    };
  }

  async listPages(entry) {
    if (entry.pseHref && entry.pseCount > 0) {
      const pageUrls = [];
      for (let i = 0; i < entry.pseCount; i++) {
        pageUrls.push(entry.pseHref.replace(/\{pagenumber\}/gi, String(i)));
      }
      return { kind: "urls", pageCount: pageUrls.length, pageUrls };
    }
    if (entry.manifestHref) {
      const manifest = await this.fetchFeed(entry.manifestHref);
      return {
        kind: "urls",
        pageCount: manifest.readingOrderImageUrls.length,
        pageUrls: manifest.readingOrderImageUrls,
      };
    }
    if (entry.acquisitionHref) {
      const res = await this.httpFetch(entry.acquisitionHref, { method: "GET", headers: this._headers() });
      if (!res.ok) throw new Error(`OPDS archive download failed: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
        throw new Error("OPDS archive exceeds 150 MiB safety limit");
      }
      const isPdf =
        String(entry.acquisitionType || "").toLowerCase().includes("pdf") ||
        PDF_EXT_RE.test(String(entry.acquisitionHref).split("?")[0]);
      const pages = isPdf ? extractPdfComicPages(bytes) : await extractZipComicPages(bytes);
      return { kind: "archive_pages", pageCount: pages.length, pages };
    }
    return { kind: "urls", pageCount: 0, pageUrls: [] };
  }
}

// ---------------------------------------------------------------------------
// 2. RSS 2.0 & Atom 1.0 Webcomic Feeds
// ---------------------------------------------------------------------------

const NOISE_IMAGE_RE = /(?:gravatar|avatar|emoji|favicon|sprite|badge|pixel|tracking|1x1|analytics|\/icons?\/|\/logo|share-|social-)/i;

export function extractCleanComicImagesFromHtml(html, pageUrl) {
  const cleaned = String(html || "")
    .replace(/<(header|footer|nav|aside|script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ");
  const seen = new Set();
  const pageUrls = [];
  const imgRe = /<img\b([^>]*?)>/gi;
  let m;
  while ((m = imgRe.exec(cleaned)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const raw = (attrs["data-src"] || attrs.src || "").trim();
    if (!raw || /^data:/i.test(raw)) continue;
    const w = parseInt(attrs.width || "", 10);
    const h = parseInt(attrs.height || "", 10);
    if ((Number.isFinite(w) && w > 0 && w <= 48) || (Number.isFinite(h) && h > 0 && h <= 48)) {
      continue;
    }
    const resolved = resolveTemplateUrl(pageUrl, raw);
    if (!/^https?:\/\//i.test(resolved)) continue;
    if (/\.svg(?:\?|$)/i.test(resolved)) continue;
    if (NOISE_IMAGE_RE.test(resolved)) continue;
    if (!seen.has(resolved)) {
      seen.add(resolved);
      pageUrls.push(resolved);
    }
  }
  return pageUrls;
}

function extractImagesFromFeedItem(innerXml, baseUrl) {
  const seen = new Set();
  const urls = [];
  const pushUrl = (raw) => {
    const clean = String(raw || "").trim();
    if (!clean || /^data:/i.test(clean)) return;
    const resolved = resolveTemplateUrl(baseUrl, clean);
    if (/^https?:\/\//i.test(resolved) && !seen.has(resolved)) {
      seen.add(resolved);
      urls.push(resolved);
    }
  };

  for (const attrs of extractSelfOrOpenTags(innerXml, "enclosure")) {
    const type = (attrs.type || "").toLowerCase();
    if (type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.url || "")) {
      pushUrl(attrs.url);
    }
  }
  for (const attrs of extractSelfOrOpenTags(innerXml, "link")) {
    if ((attrs.rel || "").toLowerCase() === "enclosure") {
      const type = (attrs.type || "").toLowerCase();
      if (type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.href || "")) {
        pushUrl(attrs.href);
      }
    }
  }
  const mediaRe = /<media:content\b([^>]*?)(?:\/?)>/gi;
  let mm;
  while ((mm = mediaRe.exec(innerXml)) !== null) {
    const attrs = parseXmlAttrs(mm[1]);
    const medium = (attrs.medium || "").toLowerCase();
    const type = (attrs.type || "").toLowerCase();
    if (medium === "image" || type.startsWith("image/") || IMAGE_EXT_RE.test(attrs.url || "")) {
      pushUrl(attrs.url);
    }
  }

  for (const tag of ["encoded", "content", "description", "summary"]) {
    for (const block of extractTagBlocks(innerXml, tag)) {
      const decoded = decodeXmlEntities(block.inner);
      const imgRe = /<img\b([^>]*?)>/gi;
      let im;
      while ((im = imgRe.exec(decoded)) !== null) {
        const attrs = parseXmlAttrs(im[1]);
        pushUrl(attrs["data-src"] || attrs.src);
      }
    }
  }

  if (!urls.length) {
    const thumbRe = /<media:thumbnail\b([^>]*?)(?:\/?)>/gi;
    let tm;
    while ((tm = thumbRe.exec(innerXml)) !== null) {
      const attrs = parseXmlAttrs(tm[1]);
      pushUrl(attrs.url);
    }
  }

  return urls;
}

export function parseRssOrAtomWebcomic(xml, feedUrl) {
  const channel = extractTagBlocks(xml, "channel")[0];
  if (channel) {
    const headerXml = channel.inner.replace(/<item\b[\s\S]*?<\/item>/gi, "");
    const title = extractFirstTagText(headerXml, "title") || "Webcomic Feed";
    const rawSite = extractFirstTagText(headerXml, "link");
    const siteUrl = rawSite ? resolveTemplateUrl(feedUrl, rawSite) : null;
    const imgBlock = extractTagBlocks(headerXml, "image")[0];
    const iconUrl = imgBlock ? resolveTemplateUrl(siteUrl || feedUrl, extractFirstTagText(imgBlock.inner, "url") || "") : null;

    const episodes = [];
    for (const item of extractTagBlocks(channel.inner, "item")) {
      const epTitle = extractFirstTagText(item.inner, "title") || `Episode ${episodes.length + 1}`;
      const rawLink = extractFirstTagText(item.inner, "link");
      const link = rawLink ? resolveTemplateUrl(siteUrl || feedUrl, rawLink) : null;
      const id = extractFirstTagText(item.inner, "guid") || link || epTitle;
      const author = extractFirstTagText(item.inner, "creator") || extractFirstTagText(item.inner, "author") || null;
      const publishedAt = extractFirstTagText(item.inner, "pubDate") || null;
      const imageUrls = extractImagesFromFeedItem(item.inner, link || siteUrl || feedUrl);
      episodes.push({ id, title: epTitle, link, author, publishedAt, imageUrls });
    }
    return {
      format: "rss_2_0",
      title,
      siteUrl,
      iconUrl: iconUrl || episodes[0]?.imageUrls?.[0] || null,
      episodes,
    };
  }

  const feed = extractTagBlocks(xml, "feed")[0] || { inner: xml };
  const headerXml = feed.inner.replace(/<entry\b[\s\S]*?<\/entry>/gi, "");
  const title = extractFirstTagText(headerXml, "title") || "Webcomic Feed";
  const altLink = extractSelfOrOpenTags(headerXml, "link").find(
    (a) => !a.rel || a.rel.toLowerCase() === "alternate",
  );
  const siteUrl = altLink?.href ? resolveTemplateUrl(feedUrl, altLink.href) : null;
  const rawIcon = extractFirstTagText(headerXml, "icon") || extractFirstTagText(headerXml, "logo");
  const iconUrl = rawIcon ? resolveTemplateUrl(siteUrl || feedUrl, rawIcon) : null;

  const episodes = [];
  for (const entry of extractTagBlocks(feed.inner, "entry")) {
    const epTitle = extractFirstTagText(entry.inner, "title") || `Episode ${episodes.length + 1}`;
    const epLink = extractSelfOrOpenTags(entry.inner, "link").find(
      (a) => !a.rel || a.rel.toLowerCase() === "alternate",
    );
    const link = epLink?.href ? resolveTemplateUrl(siteUrl || feedUrl, epLink.href) : null;
    const id = extractFirstTagText(entry.inner, "id") || link || epTitle;
    const authorBlock = extractTagBlocks(entry.inner, "author")[0];
    const author = authorBlock ? extractFirstTagText(authorBlock.inner, "name") : null;
    const publishedAt = extractFirstTagText(entry.inner, "published") || extractFirstTagText(entry.inner, "updated") || null;
    const imageUrls = extractImagesFromFeedItem(entry.inner, link || siteUrl || feedUrl);
    episodes.push({ id, title: epTitle, link, author, publishedAt, imageUrls });
  }

  return {
    format: "atom_1_0",
    title,
    siteUrl,
    iconUrl: iconUrl || episodes[0]?.imageUrls?.[0] || null,
    episodes,
  };
}

export class RssWebcomicProvider {
  constructor({ feedUrl, httpFetch = globalThis.fetch?.bind(globalThis), cacheTtlMs = 60_000 }) {
    this.id = "rss_webcomic";
    this.feedUrl = String(feedUrl || "").trim();
    this.httpFetch = httpFetch;
    this.cacheTtlMs = Math.max(0, Number(cacheTtlMs) || 60_000);
    this._cachedFeed = null;
    this._cachedFeedAtMs = 0;
  }

  async getFeed({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._cachedFeed && now - this._cachedFeedAtMs < this.cacheTtlMs) {
      return this._cachedFeed;
    }
    const res = await this.httpFetch(this.feedUrl, {
      method: "GET",
      headers: { Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" },
    });
    if (!res.ok) throw new Error(`RSS/Atom fetch failed: HTTP ${res.status}`);
    const xml = await res.text();
    const parsed = parseRssOrAtomWebcomic(xml, this.feedUrl);
    this._cachedFeed = parsed;
    this._cachedFeedAtMs = now;
    return parsed;
  }

  async listEpisodePages(episodeId) {
    const feed = await this.getFeed();
    const ep = feed.episodes.find((e) => e.id === episodeId);
    if (!ep) return { episodeId, pageUrls: [] };
    if (ep.imageUrls.length > 0) {
      return { episodeId, title: ep.title, pageUrls: ep.imageUrls };
    }
    if (!ep.link) return { episodeId, title: ep.title, pageUrls: [] };
    const res = await this.httpFetch(ep.link, { method: "GET", headers: { Accept: "text/html, */*" } });
    if (!res.ok) return { episodeId, title: ep.title, pageUrls: [] };
    const html = await res.text();
    const pageUrls = extractCleanComicImagesFromHtml(html, ep.link);
    return { episodeId, title: ep.title, pageUrls };
  }
}

// ---------------------------------------------------------------------------
// 3. Remote WebDAV Archive Source + Pure-JS ZIP/CBZ Extractor
// ---------------------------------------------------------------------------

function normalizeDavPath(rawPath) {
  let decoded = rawPath || "";
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  return decoded.replace(/\/+$/, "") || "/";
}

export function parseWebDavPropfindXml(xml, baseUrl) {
  let basePath = "/";
  try {
    basePath = normalizeDavPath(new URL(baseUrl).pathname);
  } catch {
    basePath = "/";
  }

  const entries = [];
  for (const resp of extractTagBlocks(xml, "response")) {
    const rawHref = extractFirstTagText(resp.inner, "href");
    if (!rawHref) continue;
    const href = resolveTemplateUrl(baseUrl, rawHref);
    let entryPath = "/";
    try {
      entryPath = normalizeDavPath(new URL(href).pathname);
    } catch {
      entryPath = normalizeDavPath(rawHref);
    }
    if (entryPath === basePath) continue;

    const isCollection = /<(?:[a-z0-9_-]+:)?collection\b/i.test(resp.inner);
    const contentLength = Number(extractFirstTagText(resp.inner, "getcontentlength") || 0) || 0;
    const contentType = extractFirstTagText(resp.inner, "getcontenttype") || null;
    const lastModified = extractFirstTagText(resp.inner, "getlastmodified") || null;
    const displayName = extractFirstTagText(resp.inner, "displayname");
    const seg = entryPath.split("/").filter(Boolean).pop() || "";
    const name = displayName || seg;
    if (!name || name.startsWith(".")) continue;

    entries.push({
      href,
      name,
      isCollection,
      isComicArchive: !isCollection && ARCHIVE_EXT_RE.test(name),
      isPdf: !isCollection && PDF_EXT_RE.test(name),
      isImage: !isCollection && IMAGE_EXT_RE.test(name),
      contentLength,
      contentType,
      lastModified,
    });
  }

  return entries.sort((a, b) => {
    if (a.isCollection !== b.isCollection) return a.isCollection ? -1 : 1;
    return naturalCompare(a.name, b.name);
  });
}

async function inflateRawBytes(compressed) {
  if (typeof DecompressionStream !== "undefined") {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(compressed);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }
  // Fallback for older Node without global DecompressionStream
  const zlib = await import("node:zlib");
  return new Uint8Array(zlib.inflateRawSync(compressed));
}

export async function extractZipComicPages(zipBytes) {
  const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/CBZ archive: End of Central Directory not found");
  }

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8");

  const records = [];
  for (let i = 0; i < cdEntries; i++) {
    if (cdOffset + 46 > bytes.byteLength || view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (
      !name.endsWith("/") &&
      !name.startsWith("__MACOSX/") &&
      !name.includes("..") &&
      IMAGE_EXT_RE.test(name)
    ) {
      records.push({ name, method, compSize, localHeaderOffset });
    }
  }

  records.sort((a, b) => naturalCompare(a.name, b.name));

  const pages = [];
  for (const rec of records) {
    const lh = rec.localHeaderOffset;
    if (lh + 30 > bytes.byteLength || view.getUint32(lh, true) !== 0x04034b50) continue;
    const lhNameLen = view.getUint16(lh + 26, true);
    const lhExtraLen = view.getUint16(lh + 28, true);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + rec.compSize);
    let pageBytes;
    if (rec.method === 0) {
      pageBytes = new Uint8Array(slice);
    } else if (rec.method === 8) {
      pageBytes = await inflateRawBytes(slice);
    } else {
      continue;
    }
    pages.push({
      name: rec.name,
      mime: guessImageMime(rec.name),
      bytes: pageBytes,
    });
  }
  return pages;
}

export class WebDavArchiveProvider {
  constructor({ baseUrl, authHeader = null, httpFetch = globalThis.fetch?.bind(globalThis) }) {
    this.id = "webdav_archive";
    const normalized = String(baseUrl || "")
      .trim()
      .replace(/^webdavs:\/\//i, "https://")
      .replace(/^davs:\/\//i, "https://")
      .replace(/^webdav:\/\//i, "http://")
      .replace(/^dav:\/\//i, "http://");
    this.baseUrl = normalized.endsWith("/") ? normalized : `${normalized}/`;
    this.authHeader = authHeader || null;
    this.httpFetch = httpFetch;
  }

  _headers(extra = {}) {
    const h = { ...extra };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async propfind(dirUrl = this.baseUrl) {
    const clean = dirUrl.endsWith("/") ? dirUrl : `${dirUrl}/`;
    const body =
      '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/><d:getcontentlength/><d:getcontenttype/><d:getlastmodified/></d:prop></d:propfind>';
    const res = await this.httpFetch(clean, {
      method: "PROPFIND",
      headers: this._headers({
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      }),
      body,
    });
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
    }
    const xml = await res.text();
    return parseWebDavPropfindXml(xml, clean);
  }

  async listSeries() {
    const entries = await this.propfind(this.baseUrl);
    return entries
      .filter((e) => e.isCollection || e.isComicArchive || e.isPdf)
      .map((e) => ({
        providerId: this.id,
        id: e.href,
        href: e.href,
        title: e.isCollection ? e.name : e.name.replace(ARCHIVE_EXT_RE, "").replace(PDF_EXT_RE, ""),
        isArchive: e.isComicArchive,
        isPdf: e.isPdf,
      }));
  }

  async listChapters(seriesHref) {
    if (ARCHIVE_EXT_RE.test(seriesHref)) {
      const name = decodeURIComponent(seriesHref.split("/").pop() || "Chapter 1").replace(ARCHIVE_EXT_RE, "");
      return [{ id: seriesHref, href: seriesHref, name, isArchive: true, isPdf: false }];
    }
    if (PDF_EXT_RE.test(seriesHref)) {
      const name = decodeURIComponent(seriesHref.split("/").pop() || "Document 1").replace(PDF_EXT_RE, "");
      return [{ id: seriesHref, href: seriesHref, name, isArchive: true, isPdf: true }];
    }
    const entries = await this.propfind(seriesHref);
    const chapters = entries
      .filter((e) => e.isComicArchive || e.isPdf)
      .map((e) => ({
        id: e.href,
        href: e.href,
        name: e.name.replace(ARCHIVE_EXT_RE, "").replace(PDF_EXT_RE, ""),
        isArchive: true,
        isPdf: e.isPdf,
      }));
    if (entries.some((e) => e.isImage)) {
      chapters.push({
        id: `images::${seriesHref}`,
        href: seriesHref,
        name: "Loose Images",
        isArchive: false,
        isPdf: false,
      });
    }
    return chapters;
  }

  async listChapterPages(chapter) {
    if (!chapter.isArchive) {
      const entries = await this.propfind(chapter.href);
      const pageUrls = entries.filter((e) => e.isImage).map((e) => e.href);
      return { kind: "urls", pageCount: pageUrls.length, pageUrls };
    }
    const res = await this.httpFetch(chapter.href, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`WebDAV archive fetch failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
      throw new Error("WebDAV archive exceeds 150 MiB safety limit");
    }
    const isPdf = Boolean(chapter.isPdf) || PDF_EXT_RE.test(String(chapter.href || "").split("?")[0]);
    const pages = isPdf ? extractPdfComicPages(bytes) : await extractZipComicPages(bytes);
    return { kind: "archive_pages", pageCount: pages.length, pages };
  }
}

// ---------------------------------------------------------------------------
// 4. Local/Remote PDF Comic Page Extractor (Zero-Copy Uint8Array Stream Scanner)
// ---------------------------------------------------------------------------

const STREAM_MARKER = new Uint8Array([0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]); // "stream"
const ENDSTREAM_MARKER = new Uint8Array([0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d]); // "endstream"
const MIN_COMIC_PAGE_BYTES = 4096;

function indexOfBytes(haystack, needle, fromIndex = 0) {
  const nLen = needle.length;
  const limit = haystack.byteLength - nLen;
  const first = needle[0];
  outer: for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < nLen; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Extracts embedded JPEG and PNG comic page streams directly from a PDF `Uint8Array` without
 * allocating a full-file string copy. Filters out tiny (<4 KiB) EXIF/XMP JPEG thumbnails when
 * full comic pages are present.
 */
export function extractPdfComicPages(pdfBytes) {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  if (bytes.byteLength < 8) {
    throw new Error("Invalid PDF file: too short");
  }
  if (
    bytes[0] !== 0x25 || // %
    bytes[1] !== 0x50 || // P
    bytes[2] !== 0x44 || // D
    bytes[3] !== 0x46 || // F
    bytes[4] !== 0x2d    // -
  ) {
    throw new Error("Invalid PDF header: missing %PDF- signature");
  }

  const rawPages = [];
  let cursor = 5;
  while (cursor < bytes.byteLength) {
    const streamIdx = indexOfBytes(bytes, STREAM_MARKER, cursor);
    if (streamIdx < 0) break;
    // Skip matches inside "endstream" or arbitrary ASCII words
    if (streamIdx > 0) {
      const prev = bytes[streamIdx - 1];
      if ((prev >= 0x41 && prev <= 0x5a) || (prev >= 0x61 && prev <= 0x7a)) {
        cursor = streamIdx + STREAM_MARKER.length;
        continue;
      }
    }
    let dataStart = streamIdx + STREAM_MARKER.length;
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) {
      dataStart += 2;
    } else if (bytes[dataStart] === 0x0a) {
      dataStart += 1;
    } else {
      cursor = dataStart;
      continue;
    }

    const endIdx = indexOfBytes(bytes, ENDSTREAM_MARKER, dataStart);
    if (endIdx < 0) break;
    let dataEnd = endIdx;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) dataEnd--;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd--;
    cursor = endIdx + ENDSTREAM_MARKER.length;

    if (dataEnd - dataStart < 16) continue;

    // JPEG magic FF D8 FF
    if (bytes[dataStart] === 0xff && bytes[dataStart + 1] === 0xd8 && bytes[dataStart + 2] === 0xff) {
      rawPages.push({
        ext: "jpg",
        mime: "image/jpeg",
        bytes: bytes.slice(dataStart, dataEnd),
      });
      continue;
    }

    // PNG magic 89 50 4E 47
    if (
      bytes[dataStart] === 0x89 &&
      bytes[dataStart + 1] === 0x50 &&
      bytes[dataStart + 2] === 0x4e &&
      bytes[dataStart + 3] === 0x47
    ) {
      rawPages.push({
        ext: "png",
        mime: "image/png",
        bytes: bytes.slice(dataStart, dataEnd),
      });
    }
  }

  const fullPages = rawPages.filter((p) => p.bytes.byteLength >= MIN_COMIC_PAGE_BYTES);
  const selected = fullPages.length > 0 ? fullPages : rawPages;

  return selected.map((p, idx) => ({
    index: idx,
    name: `page_${String(idx + 1).padStart(4, "0")}.${p.ext}`,
    mime: p.mime,
    bytes: p.bytes,
  }));
}

// ---------------------------------------------------------------------------
// 5. Tier 4 Sandboxed JS Plugin Runner (`js_sandbox`)
// ---------------------------------------------------------------------------

const FORBIDDEN_JS_ESCAPE_RE =
  /(?:\b(?:__proto__|constructor|prototype|getPrototypeOf|setPrototypeOf|eval|Function|importScripts|XMLHttpRequest|WebSocket|EventSource|Proxy|Reflect|postMessage|globalThis|self|window|document|localStorage|sessionStorage|indexedDB|caches|BroadcastChannel)\b|\brequire\s*\(|\bimport\s*\()/;

export const DEFAULT_JS_SANDBOX_TIMEOUT_MS = 2_000;

export function validateJsSandboxBundle(bundle) {
  if (!bundle || typeof bundle !== "object" || bundle.kind !== "js_sandbox") {
    throw new Error("Bundle kind must be 'js_sandbox'");
  }
  const m = bundle.manifest;
  if (!m || !String(m.pluginId || "").trim() || !String(m.name || "").trim()) {
    throw new Error("Invalid js_sandbox manifest: pluginId and name required");
  }
  if (!Array.isArray(m.allowedHosts) || m.allowedHosts.length === 0) {
    throw new Error("Invalid js_sandbox manifest: allowedHosts required");
  }
  if (m.abiVersion != null && Number(m.abiVersion) !== 1) {
    throw new Error(`Unsupported plugin ABI version ${m.abiVersion}`);
  }
  validateSandboxedHttpsUrl(bundle.baseUrl, m.allowedHosts);
  const script = String(bundle.script || "");
  if (!script.trim()) {
    throw new Error("Sandboxed JS script must be non-empty");
  }
  const byteLen = new TextEncoder().encode(script).byteLength;
  if (byteLen > MAX_JS_SANDBOX_SCRIPT_BYTES) {
    throw new Error(`Sandboxed JS script exceeds ${MAX_JS_SANDBOX_SCRIPT_BYTES / 1024} KiB limit`);
  }
  const forbidden = script.match(FORBIDDEN_JS_ESCAPE_RE);
  if (forbidden) {
    throw new Error(`Sandboxed JS script contains forbidden escape token: '${forbidden[0].trim()}'`);
  }
  // Reject computed property escapes on primitive/function literals (e.g. ""["con"+"structor"])
  if (/(?:["'`]\s*\[|\(\s*\)\s*\[|\bfromCharCode\b)/.test(script)) {
    throw new Error("Sandboxed JS script contains disallowed dynamic property access");
  }
  return true;
}

function buildSandboxWrapperSource(script, fnName, ctxJson) {
  const shadowedParams = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "importScripts",
    "indexedDB",
    "caches",
    "BroadcastChannel",
    "navigator",
    "storage",
    "postMessage",
    "onmessage",
    "close",
    "require",
    "process",
    "globalThis",
    "window",
    "self",
    "document",
    "localStorage",
    "sessionStorage",
    "Function",
    "Deno",
    "Bun",
  ];
  const undefinedArgs = shadowedParams.map(() => "undefined").join(", ");
  return `
    (function(${shadowedParams.join(", ")}) {
      "use strict";
      var exports = {};
      var module = { exports: exports };
      ${script}
      var __target = (typeof ${fnName} === "function")
        ? ${fnName}
        : (typeof plugin !== "undefined" && plugin && typeof plugin.${fnName} === "function")
          ? plugin.${fnName}
          : (module.exports && typeof module.exports.${fnName} === "function")
            ? module.exports.${fnName}
            : (exports && typeof exports.${fnName} === "function")
              ? exports.${fnName}
              : null;
      if (!__target) {
        throw new Error("Missing sandboxed JS entrypoint: ${fnName}");
      }
      var __out = __target(JSON.parse(${JSON.stringify(ctxJson)}));
      return JSON.stringify(__out === undefined ? null : __out);
    })(${undefinedArgs});
  `;
}

function getNodeVmSync() {
  if (typeof process !== "undefined" && process.versions?.node && typeof process.getBuiltinModule === "function") {
    try {
      return process.getBuiltinModule("node:vm");
    } catch {
      return null;
    }
  }
  return null;
}

function invokeSandboxedJsSync(script, fnName, ctx, timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS) {
  const ctxJson = JSON.stringify(ctx);
  const source = buildSandboxWrapperSource(script, fnName, ctxJson);
  const vm = getNodeVmSync();
  if (vm) {
    const sandbox = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    const raw = vm.runInContext(source, sandbox, { timeout: timeoutMs });
    return raw ? JSON.parse(raw) : null;
  }
  throw new Error("Sandboxed JS requires an isolated Web Worker or Node VM runtime");
}

async function invokeSandboxedJsInWebWorker(script, fnName, ctxJson, timeoutMs) {
  const workerSource = `
    "use strict";
    var __postMessage = self.postMessage.bind(self);
    (function() {
      var blocked = [
        "fetch",
        "XMLHttpRequest",
        "WebSocket",
        "EventSource",
        "importScripts",
        "indexedDB",
        "caches",
        "BroadcastChannel",
        "navigator",
        "storage",
        "postMessage"
      ];
      for (var i = 0; i < blocked.length; i++) {
        var name = blocked[i];
        try {
          Object.defineProperty(self, name, {
            value: undefined,
            configurable: false,
            writable: false
          });
        } catch (_) {
          try { delete self[name]; } catch (__) {}
        }
      }
      try {
        Object.freeze(Object.prototype);
        Object.freeze(Array.prototype);
        Object.freeze(Function.prototype);
      } catch (_) {}
    })();
    self.onmessage = function() {
      try {
        var res = ${buildSandboxWrapperSource(script, fnName, ctxJson)}
        __postMessage({ ok: true, raw: res });
      } catch (err) {
        __postMessage({ ok: false, error: err && err.message ? String(err.message) : String(err) });
      }
    };
  `;
  const blob = new Blob([workerSource], { type: "application/javascript" });
  const blobUrl = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const worker = new Worker(blobUrl);
    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(blobUrl);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Sandboxed JS '${fnName}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    worker.onmessage = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (ev.data?.ok) {
        try {
          resolve(ev.data.raw ? JSON.parse(ev.data.raw) : null);
        } catch (err) {
          reject(err);
        }
      } else {
        reject(new Error(ev.data?.error || `Sandboxed JS '${fnName}' failed`));
      }
    };
    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev?.message || `Sandboxed JS '${fnName}' worker error`));
    };
    worker.postMessage(null);
  });
}

async function invokeSandboxedJsAsync(script, fnName, ctx, timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS) {
  const ctxJson = JSON.stringify(ctx);
  // 1. Node runtime: isolated V8 context via node:vm with hard CPU timeout
  if (typeof process !== "undefined" && process.versions?.node) {
    const vm = getNodeVmSync() || (await import("node:vm"));
    const sandbox = vm.createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    });
    const raw = vm.runInContext(buildSandboxWrapperSource(script, fnName, ctxJson), sandbox, {
      timeout: timeoutMs,
    });
    return raw ? JSON.parse(raw) : null;
  }
  // 2. Browser runtime: isolated Blob Web Worker (zero DOM/localStorage) with hard worker.terminate() timeout
  if (
    typeof Worker !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    return invokeSandboxedJsInWebWorker(script, fnName, ctxJson, timeoutMs);
  }
  throw new Error("Sandboxed JS requires an isolated Web Worker or Node VM runtime");
}

function finalizeBuiltRequest(bundle, out) {
  if (!out || typeof out !== "object" || !out.url) {
    throw new Error("Sandboxed JS buildRequest must return an object with 'url'");
  }
  const method = String(out.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") {
    throw new Error(`Unsupported HTTP method '${method}' from JS plugin`);
  }
  const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, out.url);
  validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
  return {
    method,
    url: resolvedUrl,
    headers: { ...(bundle.headers || {}), ...(out.headers || {}) },
    body: out.body != null ? String(out.body) : null,
  };
}

function finalizeParsedSearch(bundle, out) {
  const rawItems = Array.isArray(out?.items) ? out.items : [];
  const items = [];
  for (const item of rawItems) {
    if (!item?.title) continue;
    const rawUrl = item.url || item.id;
    if (!rawUrl) continue;
    const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, rawUrl);
    if (/^https?:\/\//i.test(resolvedUrl)) {
      try {
        validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
      } catch {
        continue;
      }
    }
    let thumb = null;
    if (item.thumbnailUrl) {
      const candidate = resolveTemplateUrl(bundle.baseUrl, item.thumbnailUrl);
      try {
        validateSandboxedHttpsUrl(candidate, bundle.manifest.allowedHosts);
        thumb = candidate;
      } catch {
        thumb = null;
      }
    }
    items.push({
      id: String(item.id || resolvedUrl),
      url: resolvedUrl,
      title: String(item.title),
      author: item.author ? String(item.author) : null,
      thumbnailUrl: thumb,
      canonicalTags: Array.isArray(item.canonicalTags) ? item.canonicalTags.map(String) : [],
    });
  }
  return { hasNextPage: Boolean(out?.hasNextPage), items };
}

function finalizeParsedChapters(bundle, out) {
  const arr = Array.isArray(out) ? out : Array.isArray(out?.chapters) ? out.chapters : [];
  const chapters = [];
  for (const ch of arr) {
    if (!ch?.name) continue;
    const rawUrl = ch.url || ch.id;
    if (!rawUrl) continue;
    const resolvedUrl = resolveTemplateUrl(bundle.baseUrl, rawUrl);
    if (/^https?:\/\//i.test(resolvedUrl)) {
      try {
        validateSandboxedHttpsUrl(resolvedUrl, bundle.manifest.allowedHosts);
      } catch {
        continue;
      }
    }
    chapters.push({
      id: String(ch.id || resolvedUrl),
      url: resolvedUrl,
      name: String(ch.name),
      chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : null,
      scanlator: ch.scanlator ? String(ch.scanlator) : null,
    });
  }
  return chapters;
}

function finalizeParsedPages(bundle, chapterId, requestUrl, out) {
  const rawUrls = Array.isArray(out) ? out : Array.isArray(out?.pageUrls) ? out.pageUrls : [];
  const base = /^https:\/\//i.test(requestUrl) ? requestUrl : bundle.baseUrl;
  const pageUrls = [];
  for (const raw of rawUrls) {
    if (!raw) continue;
    const resolved = resolveTemplateUrl(base, raw);
    validateSandboxedHttpsUrl(resolved, bundle.manifest.allowedHosts);
    if (!pageUrls.includes(resolved)) pageUrls.push(resolved);
  }
  return { chapterId: String(chapterId || ""), pageUrls };
}

export class JsSandboxPluginRunner {
  static buildRequest(bundle, action, allowNsfw = false, { timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS } = {}) {
    if (bundle?.manifest?.isNsfw && !allowNsfw) {
      throw new Error(`NSFW source '${bundle.manifest.pluginId}' is blocked by active profile policy`);
    }
    validateJsSandboxBundle(bundle);
    const ctx = {
      ...(action || {}),
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      allowNsfw: Boolean(allowNsfw),
    };
    const out = invokeSandboxedJsSync(bundle.script, "buildRequest", ctx, timeoutMs);
    return finalizeBuiltRequest(bundle, out);
  }

  static parseSearchResponse(bundle, { body, requestUrl = "", query = "", page = 1, status = 200, timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJsSync(
      bundle.script,
      "parseSearch",
      {
        body: String(body || ""),
        url: requestUrl,
        baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
        query: String(query || ""),
        page: Math.max(1, Number(page) || 1),
        status: Number(status) || 200,
      },
      timeoutMs,
    );
    return finalizeParsedSearch(bundle, out);
  }

  static parseChaptersResponse(bundle, { body, requestUrl = "", mangaId = "", status = 200, timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJsSync(
      bundle.script,
      "parseChapters",
      {
        body: String(body || ""),
        url: requestUrl,
        baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
        mangaId: String(mangaId || ""),
        status: Number(status) || 200,
      },
      timeoutMs,
    );
    return finalizeParsedChapters(bundle, out);
  }

  static parsePagesResponse(bundle, { chapterId = "", body, requestUrl = "", status = 200, timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS }) {
    validateJsSandboxBundle(bundle);
    const out = invokeSandboxedJsSync(
      bundle.script,
      "parsePages",
      {
        body: String(body || ""),
        url: requestUrl,
        baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
        chapterId: String(chapterId || ""),
        status: Number(status) || 200,
      },
      timeoutMs,
    );
    return finalizeParsedPages(bundle, chapterId, requestUrl, out);
  }

  static async executeAction({
    bundle,
    action,
    allowNsfw = false,
    httpFetch = globalThis.fetch?.bind(globalThis),
    timeoutMs = DEFAULT_JS_SANDBOX_TIMEOUT_MS,
  }) {
    if (bundle?.manifest?.isNsfw && !allowNsfw) {
      throw new Error(`NSFW source '${bundle.manifest.pluginId}' is blocked by active profile policy`);
    }
    validateJsSandboxBundle(bundle);
    const reqCtx = {
      ...(action || {}),
      baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
      allowNsfw: Boolean(allowNsfw),
    };
    const reqSpec = finalizeBuiltRequest(
      bundle,
      await invokeSandboxedJsAsync(bundle.script, "buildRequest", reqCtx, timeoutMs),
    );
    const res = await httpFetch(reqSpec.url, {
      method: reqSpec.method,
      headers: reqSpec.headers,
      ...(reqSpec.body != null ? { body: reqSpec.body } : {}),
    });
    const body = await res.text();
    if (action?.action === "chapters") {
      const parsed = await invokeSandboxedJsAsync(
        bundle.script,
        "parseChapters",
        {
          body: String(body || ""),
          url: reqSpec.url,
          baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
          mangaId: String(action.mangaId || ""),
          status: Number(res.status) || 200,
        },
        timeoutMs,
      );
      return { chapters: finalizeParsedChapters(bundle, parsed) };
    }
    if (action?.action === "pages") {
      const parsed = await invokeSandboxedJsAsync(
        bundle.script,
        "parsePages",
        {
          body: String(body || ""),
          url: reqSpec.url,
          baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
          chapterId: String(action.chapterId || ""),
          status: Number(res.status) || 200,
        },
        timeoutMs,
      );
      return { pages: finalizeParsedPages(bundle, action.chapterId || "", reqSpec.url, parsed) };
    }
    const parsed = await invokeSandboxedJsAsync(
      bundle.script,
      "parseSearch",
      {
        body: String(body || ""),
        url: reqSpec.url,
        baseUrl: String(bundle.baseUrl).replace(/\/+$/, ""),
        query: String(action?.query || ""),
        page: Math.max(1, Number(action?.page) || 1),
        status: Number(res.status) || 200,
      },
      timeoutMs,
    );
    return { page: finalizeParsedSearch(bundle, parsed) };
  }
}
