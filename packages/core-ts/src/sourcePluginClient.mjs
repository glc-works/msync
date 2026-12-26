/**
 * Portable Non-APK Source Plugin Client (BYOR Signed Repositories + Sans-I/O JSON/HTML Plugins).
 *
 * All cryptographic verification (Ed25519 repo index signatures, SHA-256 plugin bundle hashes),
 * HTTPS-only / SSRF / allowedHosts sandboxing, NSFW profile isolation, HTML CSS selector parsing,
 * tag & chapter normalization, and Cloudflare challenge detection execute inside Rust (`msync-core`
 * via WASM / UniFFI / NAPI). This client only performs the host HTTP fetch requested by Rust.
 */

import {
  JsSandboxPluginRunner,
  validateJsSandboxBundle,
  detectOpenFormat,
  parseOpdsFeed,
  OpdsProvider,
  parseRssOrAtomWebcomic,
  RssWebcomicProvider,
  parseWebDavPropfindXml,
  WebDavArchiveProvider,
  validateSandboxedHttpsUrl,
  validateSelfHostedUrl,
} from "./openFormats.mjs";

function unwrap(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!parsed.ok) {
    const err = new Error(parsed.error || "MSync source plugin operation failed");
    if (parsed.errorCode) err.code = parsed.errorCode;
    throw err;
  }
  return parsed.data;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexUtf8(text) {
  const bytes = new TextEncoder().encode(String(text));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

function parseHttpsHost(rawUrl, label = "URL") {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https:// (got ${parsed.protocol})`);
  }
  return parsed.hostname.toLowerCase();
}

function slugHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function encodeOpdsTarget(entry) {
  if (entry.subsectionHref) return `opds-sub::${entry.subsectionHref}`;
  if (entry.pseHref && entry.pseCount > 0) return `opds-pse::${entry.pseCount}::${entry.pseHref}`;
  if (entry.manifestHref) return `opds-manifest::${entry.manifestHref}`;
  if (entry.acquisitionHref) {
    const isPdf =
      String(entry.acquisitionType || "").toLowerCase().includes("pdf") ||
      /\.pdf(?:\?|$)/i.test(String(entry.acquisitionHref));
    return isPdf ? `opds-pdf::${entry.acquisitionHref}` : `opds-archive::${entry.acquisitionHref}`;
  }
  return "";
}

function decodeOpdsTargetToEntry(target) {
  const s = String(target || "");
  if (s.startsWith("opds-pse::")) {
    const rest = s.slice("opds-pse::".length);
    const sep = rest.indexOf("::");
    return { pseCount: parseInt(rest.slice(0, sep), 10) || 0, pseHref: rest.slice(sep + 2) };
  }
  if (s.startsWith("opds-manifest::")) {
    return { manifestHref: s.slice("opds-manifest::".length) };
  }
  if (s.startsWith("opds-pdf::")) {
    return { acquisitionHref: s.slice("opds-pdf::".length), acquisitionType: "application/pdf" };
  }
  if (s.startsWith("opds-archive::")) {
    return { acquisitionHref: s.slice("opds-archive::".length) };
  }
  return {};
}

export class SourcePluginClient {
  constructor({ bridge, httpFetch = globalThis.fetch?.bind(globalThis) } = {}) {
    if (!bridge) {
      throw new Error("SourcePluginClient requires a MsyncCoreBridge instance");
    }
    if (typeof httpFetch !== "function") {
      throw new Error("SourcePluginClient requires an httpFetch function");
    }
    this.bridge = bridge;
    this.httpFetch = httpFetch;
  }

  /**
   * Unified 1-field source/repo resolver: accepts signed `index.json` plugin repos,
   * OPDS 1.2/2.0 catalogs, RSS 2.0/Atom 1.0 webcomic feeds, and WebDAV archive directories
   * (`https://`, `webdavs://`, `davs://`, plus private LAN `http://`, `webdav://`, `dav://`
   * for self-hosted OPDS/WebDAV servers).
   */
  async fetchAndDetectSourceOrRepo({
    indexUrl,
    expectedSigningKeyHex = null,
    extraAllowedHosts = [],
    allowNsfw = false,
  }) {
    const rawInput = String(indexUrl || "").trim();
    const isExplicitDav = /^(webdavs?|davs?):\/\//i.test(rawInput);
    const cleanUrl = rawInput
      .replace(/^(webdavs|davs):\/\//i, "https://")
      .replace(/^(webdav|dav):\/\//i, "http://");
    const isHttpLan = /^http:\/\//i.test(cleanUrl);
    const repoHost =
      isExplicitDav || isHttpLan
        ? validateSelfHostedUrl(cleanUrl)
        : validateSandboxedHttpsUrl(cleanUrl);

    const buildOpenSourceResult = ({ format, kind, pluginId, title, website, bundle, signingKeyLabel, feedUrl }) => {
      const sha = slugHash(`${kind}:${feedUrl}`);
      const manifest = bundle.manifest;
      const entry = {
        manifest,
        kind,
        pluginUrl: feedUrl,
        sha256Hex: sha,
      };
      const repo = {
        repoId: `${format}:${slugHash(feedUrl)}`,
        name: title,
        website: website || feedUrl,
        signingKeyHex: signingKeyLabel,
        updatedAtMs: Date.now(),
        plugins: [entry],
        format,
      };
      const autoInstallPlugin = {
        manifest,
        kind,
        sha256Hex: sha,
        bundle,
        installedAtMs: Date.now(),
        repoIndexUrl: feedUrl,
        pluginUrl: feedUrl,
      };
      return { indexUrl: feedUrl, repoHost, format, repo, autoInstallPlugin };
    };

    const buildOpdsResult = (parsed = null) => {
      const title = parsed?.title || repoHost;
      const pluginId = `opds.${repoHost}.${slugHash(cleanUrl)}`;
      const manifest = {
        pluginId,
        name: title,
        lang: "all",
        version: "1.0",
        abiVersion: 1,
        isNsfw: false,
        allowedHosts: [repoHost],
      };
      return buildOpenSourceResult({
        format: "opds_feed",
        kind: "opds_catalog",
        pluginId,
        title: `${title} (OPDS)`,
        website: new URL(cleanUrl).origin,
        signingKeyLabel: "opds-open",
        feedUrl: cleanUrl,
        bundle: {
          kind: "opds_catalog",
          manifest,
          feedUrl: cleanUrl,
          title,
          searchTemplate: parsed?.searchTemplate || null,
        },
      });
    };

    const probeWebDav = async () => {
      const davUrl = cleanUrl.endsWith("/") ? cleanUrl : `${cleanUrl}/`;
      const propfindBody =
        '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>';
      const res = await this.httpFetch(davUrl, {
        method: "PROPFIND",
        headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
        body: propfindBody,
      });
      if (res.status !== 401 && !res.ok && res.status !== 207) {
        throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
      }
      const xml = res.status === 401 ? "" : await res.text();
      if (xml && detectOpenFormat(davUrl, xml) !== "webdav_multistatus") {
        throw new Error("Endpoint did not return a WebDAV multistatus response");
      }
      const seg = davUrl.replace(/\/+$/, "").split("/").pop();
      const title = seg && seg !== repoHost ? `${repoHost} / ${decodeURIComponent(seg)}` : repoHost;
      const pluginId = `webdav.${repoHost}.${slugHash(davUrl)}`;
      const manifest = {
        pluginId,
        name: title,
        lang: "all",
        version: "1.0",
        abiVersion: 1,
        isNsfw: false,
        allowedHosts: [repoHost],
      };
      return buildOpenSourceResult({
        format: "webdav_remote",
        kind: "webdav_archive",
        pluginId,
        title: `${title} (WebDAV)`,
        website: davUrl,
        signingKeyLabel: "webdav-open",
        feedUrl: davUrl,
        bundle: { kind: "webdav_archive", manifest, baseUrl: davUrl, title },
      });
    };

    if (isExplicitDav) {
      return probeWebDav();
    }

    let res;
    let rawText = "";
    let contentType = "";
    let fetchError = null;
    const looksLikeOpds = /\/opds|\.(opds|atom)(?:\?|$)/i.test(cleanUrl);
    try {
      res = await this.httpFetch(cleanUrl, {
        method: "GET",
        headers: {
          Accept:
            "application/json, application/opds+json, application/atom+xml, application/rss+xml, application/xml, text/xml, */*",
        },
      });
      if (res.status === 401 && looksLikeOpds) {
        // Allow password-protected OPDS servers to onboard so user can set credentials in Account/Login
        return buildOpdsResult(null);
      }
      if (!res.ok) {
        throw new Error(`Fetch failed: HTTP ${res.status}`);
      }
      contentType = res.headers?.get?.("content-type") || "";
      rawText = await res.text();
    } catch (err) {
      fetchError = err;
    }

    if (!fetchError) {
      const detected = detectOpenFormat(cleanUrl, rawText, contentType);
      if (detected === "opds_1_2" || detected === "opds_2_0") {
        const parsed = parseOpdsFeed(rawText, cleanUrl);
        return buildOpdsResult(parsed);
      }

      if (isHttpLan) {
        throw new Error("Cleartext http:// on LAN is only supported for OPDS catalogs and WebDAV folders.");
      }

      if (detected === "msync_signed_repo") {
        const signedIndex = JSON.parse(rawText);
        const repoAllowedHosts = Array.from(
          new Set([repoHost, ...(Array.isArray(extraAllowedHosts) ? extraAllowedHosts : [])].filter(Boolean)),
        );
        const verified = unwrap(
          this.bridge.verifySourceRepoIndex(
            JSON.stringify({
              signedIndex,
              expectedSigningKeyHex: expectedSigningKeyHex ? String(expectedSigningKeyHex).trim() : null,
              repoAllowedHosts,
              allowNsfw: Boolean(allowNsfw),
            }),
          ),
        );
        return {
          indexUrl: cleanUrl,
          repoHost,
          format: "msync_signed",
          repo: { ...verified, format: "msync_signed" },
          autoInstallPlugin: null,
        };
      }

      if (detected === "rss_2_0" || detected === "atom_1_0") {
        const parsed = parseRssOrAtomWebcomic(rawText, cleanUrl);
        const title = parsed.title || repoHost;
        const hosts = [repoHost];
        if (parsed.siteUrl) {
          try {
            const siteHost = validateSandboxedHttpsUrl(parsed.siteUrl);
            if (!hosts.includes(siteHost)) hosts.push(siteHost);
          } catch {
            // keep feed host only
          }
        }
        const pluginId = `rss.${repoHost}.${slugHash(cleanUrl)}`;
        const manifest = {
          pluginId,
          name: title,
          lang: "all",
          version: "1.0",
          abiVersion: 1,
          isNsfw: false,
          allowedHosts: hosts,
        };
        return buildOpenSourceResult({
          format: "rss_feed",
          kind: "rss_webcomic",
          pluginId,
          title: `${title} (RSS)`,
          website: parsed.siteUrl || cleanUrl,
          signingKeyLabel: "rss-open",
          feedUrl: cleanUrl,
          bundle: {
            kind: "rss_webcomic",
            manifest,
            feedUrl: cleanUrl,
            title,
            siteUrl: parsed.siteUrl || null,
          },
        });
      }

      if (detected === "js_sandbox") {
        const verified = this.verifyPluginBundleJson(rawText, null);
        return buildOpenSourceResult({
          format: "msync_signed",
          kind: "js_sandbox",
          pluginId: verified.manifest.pluginId,
          title: verified.manifest.name,
          website: verified.bundle.baseUrl,
          signingKeyLabel: "js-sandbox",
          feedUrl: cleanUrl,
          bundle: verified.bundle,
        });
      }
    }

    // Fallback WebDAV PROPFIND check
    try {
      return await probeWebDav();
    } catch {
      throw fetchError || new Error("URL did not match a signed plugin repo, OPDS catalog, RSS/Atom feed, or WebDAV folder.");
    }
  }

  /**
   * Downloads and cryptographically verifies a separate third-party BYOR plugin repository index
   * (`index.json` signed with Ed25519).
   */
  async fetchAndVerifyRepo({
    indexUrl,
    expectedSigningKeyHex = null,
    extraAllowedHosts = [],
    allowNsfw = false,
  }) {
    const repoHost = parseHttpsHost(indexUrl, "Repository index URL");
    const res = await this.httpFetch(indexUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Repository index fetch failed: HTTP ${res.status}`);
    }
    const rawText = await res.text();
    let signedIndex;
    try {
      signedIndex = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Repository index is not valid JSON: ${err.message}`);
    }

    const repoAllowedHosts = Array.from(
      new Set([repoHost, ...(Array.isArray(extraAllowedHosts) ? extraAllowedHosts : [])].filter(Boolean)),
    );
    const verified = unwrap(
      this.bridge.verifySourceRepoIndex(
        JSON.stringify({
          signedIndex,
          expectedSigningKeyHex: expectedSigningKeyHex ? String(expectedSigningKeyHex).trim() : null,
          repoAllowedHosts,
          allowNsfw: Boolean(allowNsfw),
        }),
      ),
    );
    return {
      indexUrl: String(indexUrl).trim(),
      repoHost,
      repo: verified,
    };
  }

  /**
   * Downloads a `.msync-src.json` plugin bundle and verifies its exact SHA-256 digest and manifest
   * schema inside Rust before returning the validated bundle.
   */
  async fetchAndVerifyPluginBundle({ pluginUrl, expectedSha256Hex = null }) {
    parseHttpsHost(pluginUrl, "Plugin bundle URL");
    const res = await this.httpFetch(pluginUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Plugin bundle fetch failed: HTTP ${res.status}`);
    }
    const bundleJson = await res.text();
    return this.verifyPluginBundleJson(bundleJson, expectedSha256Hex);
  }

  /**
   * Validates a local or fetched `.msync-src.json` plugin bundle string inside Rust (Tiers 1–3)
   * or Tier 4 `js_sandbox` validator, while preserving optional HTTPS-validated `auth` declaration.
   */
  verifyPluginBundleJson(bundleJson, expectedSha256Hex = null) {
    const rawStr = String(bundleJson);
    let parsedMaybe = null;
    try {
      parsedMaybe = JSON.parse(rawStr);
    } catch {
      parsedMaybe = null;
    }

    if (parsedMaybe && parsedMaybe.kind === "js_sandbox") {
      validateJsSandboxBundle(parsedMaybe);
      const actualSha256 = sha256HexUtf8(rawStr);
      const expectedNorm = expectedSha256Hex ? String(expectedSha256Hex).trim().toLowerCase() : "";
      if (expectedNorm && actualSha256 !== expectedNorm) {
        throw new Error(
          `Plugin bundle SHA-256 mismatch: expected ${expectedNorm}, got ${actualSha256}`,
        );
      }
      const authConfig = extractSafePluginAuthConfig(parsedMaybe, parsedMaybe.manifest);
      return {
        manifest: parsedMaybe.manifest,
        kind: "js_sandbox",
        sha256Hex: actualSha256,
        bundle: parsedMaybe,
        ...(authConfig ? { authConfig } : {}),
      };
    }

    const verified = unwrap(
      this.bridge.verifySourcePluginBundle(
        JSON.stringify({
          bundleJson: rawStr,
          expectedSha256Hex: expectedSha256Hex ? String(expectedSha256Hex).trim() : null,
        }),
      ),
    );
    try {
      const parsed = parsedMaybe || JSON.parse(rawStr);
      const authConfig = extractSafePluginAuthConfig(parsed, verified?.manifest);
      if (authConfig) {
        verified.authConfig = authConfig;
      }
    } catch {
      // Rust already validated JSON; ignore optional auth parse errors
    }
    return verified;
  }

  /**
   * Executes a sans-I/O plugin action (`search`, `chapters`, or `pages`):
   * - Tier 4 `js_sandbox` executes inside `JsSandboxPluginRunner`.
   * - Open formats (`opds_catalog`, `rss_webcomic`, `webdav_archive`) execute via native adapters.
   * - Tiers 1–3 execute inside Rust (`msync-core`) with host `httpFetch`.
   */
  async executeAction({ bundle, allowNsfw = false, action }) {
    const isJsOrOpenFormat =
      bundle?.kind === "js_sandbox" ||
      bundle?.kind === "opds_catalog" ||
      bundle?.kind === "rss_webcomic" ||
      bundle?.kind === "webdav_archive";
    if (isJsOrOpenFormat && bundle?.manifest?.isNsfw && !allowNsfw) {
      const err = new Error(`NSFW source '${bundle.manifest.pluginId}' is blocked by active profile policy`);
      err.code = "NSFW_BLOCKED";
      throw err;
    }
    if (bundle?.kind === "js_sandbox") {
      return JsSandboxPluginRunner.executeAction({
        bundle,
        action,
        allowNsfw,
        httpFetch: this.httpFetch,
      });
    }
    if (bundle?.kind === "opds_catalog") {
      const opds = new OpdsProvider({ feedUrl: bundle.feedUrl, authHeader: bundle.authHeader || null, httpFetch: this.httpFetch });
      if (bundle.searchTemplate) opds.searchTemplate = bundle.searchTemplate;
      if (action?.action === "chapters") {
        const target = String(action.mangaId || "");
        if (target.startsWith("opds-sub::")) {
          const subFeed = await opds.fetchFeedWithAutoDescent(target.slice("opds-sub::".length), 1);
          return {
            chapters: subFeed.entries
              .map((entry, idx) => {
                const chTarget = encodeOpdsTarget(entry);
                return chTarget
                  ? { id: chTarget, url: chTarget, name: entry.title, chapterNumber: subFeed.entries.length - idx }
                  : null;
              })
              .filter(Boolean),
          };
        }
        return { chapters: [{ id: target, url: target, name: bundle.title || "Volume 1", chapterNumber: 1 }] };
      }
      if (action?.action === "pages") {
        const entry = decodeOpdsTargetToEntry(action.chapterId || "");
        const pages = await opds.listPages(entry);
        return { pages: { chapterId: String(action.chapterId || ""), ...pages } };
      }
      const feed = await opds.search(action?.query || "");
      return {
        page: {
          hasNextPage: Boolean(feed.nextHref),
          items: feed.entries
            .map((entry) => {
              const id = encodeOpdsTarget(entry);
              if (!id) return null;
              return {
                id,
                url: id,
                title: entry.title,
                author: entry.author || null,
                thumbnailUrl: entry.thumbnailUrl || null,
                canonicalTags: [],
              };
            })
            .filter(Boolean),
        },
      };
    }
    if (bundle?.kind === "rss_webcomic") {
      const rss = new RssWebcomicProvider({ feedUrl: bundle.feedUrl, httpFetch: this.httpFetch });
      if (action?.action === "chapters") {
        const feed = await rss.getFeed();
        return {
          chapters: feed.episodes.map((ep, idx) => ({
            id: ep.id,
            url: ep.link || ep.id,
            name: ep.title,
            chapterNumber: feed.episodes.length - idx,
            scanlator: ep.author || null,
          })),
        };
      }
      if (action?.action === "pages") {
        const pages = await rss.listEpisodePages(String(action.chapterId || ""));
        return { pages: { chapterId: String(action.chapterId || ""), pageUrls: pages.pageUrls || [] } };
      }
      const feed = await rss.getFeed();
      const q = String(action?.query || "").trim().toLowerCase();
      const hit =
        !q ||
        feed.title.toLowerCase().includes(q) ||
        feed.episodes.some((e) => e.title.toLowerCase().includes(q));
      return {
        page: {
          hasNextPage: false,
          items: hit
            ? [
                {
                  id: "rss-series::root",
                  url: feed.siteUrl || bundle.feedUrl,
                  title: feed.title,
                  author: feed.episodes[0]?.author || "Webcomic Feed",
                  thumbnailUrl: feed.iconUrl || null,
                  canonicalTags: ["webcomic"],
                },
              ]
            : [],
        },
      };
    }
    if (bundle?.kind === "webdav_archive") {
      const dav = new WebDavArchiveProvider({ baseUrl: bundle.baseUrl, authHeader: bundle.authHeader || null, httpFetch: this.httpFetch });
      if (action?.action === "chapters") {
        const chapters = await dav.listChapters(String(action.mangaId || bundle.baseUrl));
        return {
          chapters: chapters.map((ch, idx) => ({
            id: ch.isPdf ? `webdav-pdf::${ch.href}` : ch.isArchive ? ch.href : `webdav-img::${ch.href}`,
            url: ch.href,
            name: ch.name,
            chapterNumber: idx + 1,
          })),
        };
      }
      if (action?.action === "pages") {
        const cid = String(action.chapterId || "");
        const isImgDir = cid.startsWith("webdav-img::");
        const isPdf = cid.startsWith("webdav-pdf::") || /\.pdf(?:\?|$)/i.test(cid);
        const href = isImgDir
          ? cid.slice("webdav-img::".length)
          : cid.startsWith("webdav-pdf::")
            ? cid.slice("webdav-pdf::".length)
            : cid;
        const pages = await dav.listChapterPages({ href, isArchive: !isImgDir, isPdf });
        return { pages: { chapterId: cid, ...pages } };
      }
      const series = await dav.listSeries();
      const q = String(action?.query || "").trim().toLowerCase();
      return {
        page: {
          hasNextPage: false,
          items: series
            .filter((s) => !q || s.title.toLowerCase().includes(q))
            .map((s) => ({
              id: s.href,
              url: s.href,
              title: s.title,
              author: "WebDAV Archive",
              thumbnailUrl: null,
              canonicalTags: [],
            })),
        },
      };
    }

    const reqSpec = unwrap(
      this.bridge.buildSourcePluginRequest(
        JSON.stringify({
          bundle,
          allowNsfw: Boolean(allowNsfw),
          action,
        }),
      ),
    );

    const res = await this.httpFetch(reqSpec.url, {
      method: reqSpec.method || "GET",
      headers: reqSpec.headers || {},
      ...(reqSpec.body != null ? { body: reqSpec.body } : {}),
    });
    const body = await res.text();

    return unwrap(
      this.bridge.parseSourcePluginResponse(
        JSON.stringify({
          bundle,
          action,
          requestUrl: reqSpec.url,
          status: res.status,
          body,
        }),
      ),
    );
  }

  async search({
    bundle,
    allowNsfw = false,
    query = "",
    page = 1,
    sort = null,
    status = null,
    genre = null,
    hideLocked = null,
  }) {
    const action = {
      action: "search",
      query: String(query || ""),
      page: Math.max(1, Number(page) || 1),
      ...(sort ? { sort: String(sort) } : {}),
      ...(status ? { status: String(status) } : {}),
      ...(genre ? { genre: String(genre) } : {}),
      ...(hideLocked != null ? { hideLocked: Boolean(hideLocked) } : {}),
    };
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action,
    });
    return out.page;
  }

  async latest({ bundle, allowNsfw = false, page = 1, hideLocked = null }) {
    return this.search({
      bundle,
      allowNsfw,
      query: "",
      page,
      sort: "latest",
      hideLocked,
    });
  }

  async chapters({ bundle, allowNsfw = false, mangaId }) {
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action: { action: "chapters", mangaId: String(mangaId || "") },
    });
    return out.chapters;
  }

  async pages({ bundle, allowNsfw = false, chapterId }) {
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action: { action: "pages", chapterId: String(chapterId || "") },
    });
    return out.pages;
  }
}

const ALLOWED_PLUGIN_AUTH_TYPES = new Set(["webview_cookie", "bearer_token", "basic_auth"]);

export function extractSafePluginAuthConfig(rawBundle, manifest = null) {
  if (!rawBundle || typeof rawBundle !== "object") return null;
  const rawAuth =
    (rawBundle.manifest && typeof rawBundle.manifest === "object" && rawBundle.manifest.auth) ||
    rawBundle.auth ||
    null;
  if (!rawAuth || typeof rawAuth !== "object") return null;
  const type = String(rawAuth.type || "").trim().toLowerCase();
  if (!ALLOWED_PLUGIN_AUTH_TYPES.has(type)) return null;

  let loginUrl = null;
  if (typeof rawAuth.loginUrl === "string" && rawAuth.loginUrl.trim()) {
    try {
      const parsed = new URL(rawAuth.loginUrl.trim());
      if (parsed.protocol === "https:") {
        const hosts = Array.isArray(manifest?.allowedHosts) ? manifest.allowedHosts : [];
        if (!hosts.length || isHostAllowedForPluginAuth(parsed.toString(), hosts)) {
          loginUrl = parsed.toString();
        }
      }
    } catch {
      loginUrl = null;
    }
  }

  const rawHeader = typeof rawAuth.headerName === "string" ? rawAuth.headerName.trim() : "";
  const headerName =
    rawHeader && /^[A-Za-z0-9-]+$/.test(rawHeader) && rawHeader.length <= 64 ? rawHeader : null;

  return {
    type,
    ...(loginUrl ? { loginUrl } : {}),
    ...(headerName ? { headerName } : {}),
  };
}

export function isHostAllowedForPluginAuth(requestUrl, allowedHosts) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return false;
  let parsed;
  try {
    parsed = new URL(String(requestUrl || "").trim());
  } catch {
    return false;
  }
  if (parsed.protocol === "http:") {
    try {
      validateSelfHostedUrl(parsed.toString(), allowedHosts);
      return true;
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((allowed) => {
    const clean = String(allowed || "").trim().toLowerCase().replace(/\.$/, "");
    if (!clean) return false;
    return host === clean || host.endsWith(`.${clean}`);
  });
}

function encodeBase64Utf8(str) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function buildPluginAuthHeaders(authEntry, authConfig = null) {
  if (!authEntry || typeof authEntry !== "object") return {};
  const type = String(authEntry.type || authConfig?.type || "").trim().toLowerCase();
  if (type === "webview_cookie" || type === "cookie") {
    const cookie = String(authEntry.cookie || "").trim();
    return cookie ? { Cookie: cookie } : {};
  }
  if (type === "bearer_token" || type === "bearer") {
    const token = String(authEntry.token || "").trim();
    if (!token) return {};
    const headerName =
      (authEntry.headerName && /^[A-Za-z0-9-]+$/.test(authEntry.headerName) && authEntry.headerName) ||
      authConfig?.headerName ||
      "Authorization";
    if (headerName.toLowerCase() === "authorization" && !/^bearer\s+/i.test(token)) {
      return { Authorization: `Bearer ${token}` };
    }
    return { [headerName]: token };
  }
  if (type === "basic_auth" || type === "basic") {
    const user = String(authEntry.username || "").trim();
    const pass = String(authEntry.password || "");
    if (!user && !pass) return {};
    return { Authorization: `Basic ${encodeBase64Utf8(`${user}:${pass}`)}` };
  }
  return {};
}

export function wrapFetchWithPluginAuth(baseFetch, { allowedHosts = [], authEntry = null, authConfig = null } = {}) {
  const extraHeaders = buildPluginAuthHeaders(authEntry, authConfig);
  const keys = Object.keys(extraHeaders);
  if (!keys.length) return baseFetch;
  return async (url, init = {}) => {
    if (!isHostAllowedForPluginAuth(url, allowedHosts)) {
      return baseFetch(url, init);
    }
    const mergedHeaders = { ...(init?.headers || {}), ...extraHeaders };
    return baseFetch(url, { ...init, headers: mergedHeaders });
  };
}
