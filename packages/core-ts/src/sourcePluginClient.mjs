/**
 * Portable Non-APK Source Plugin Client (BYOR Signed Repositories + Sans-I/O JSON/HTML Plugins).
 *
 * All cryptographic verification (Ed25519 repo index signatures, SHA-256 plugin bundle hashes),
 * HTTPS-only / SSRF / allowedHosts sandboxing, NSFW profile isolation, HTML CSS selector parsing,
 * tag & chapter normalization, and Cloudflare challenge detection execute inside Rust (`msync-core`
 * via WASM / UniFFI / NAPI). This client only performs the host HTTP fetch requested by Rust.
 */

function unwrap(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!parsed.ok) {
    const err = new Error(parsed.error || "MSync source plugin operation failed");
    if (parsed.errorCode) err.code = parsed.errorCode;
    throw err;
  }
  return parsed.data;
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
   * Validates a local or fetched `.msync-src.json` plugin bundle string inside Rust.
   */
  verifyPluginBundleJson(bundleJson, expectedSha256Hex = null) {
    return unwrap(
      this.bridge.verifySourcePluginBundle(
        JSON.stringify({
          bundleJson: String(bundleJson),
          expectedSha256Hex: expectedSha256Hex ? String(expectedSha256Hex).trim() : null,
        }),
      ),
    );
  }

  /**
   * Executes a sans-I/O plugin action (`search`, `chapters`, or `pages`):
   * 1. Rust validates NSFW policy, manifest, HTTPS-only, SSRF, and host allowlist and builds the request.
   * 2. Host fetches the request URL via `httpFetch` (Browser fetch or CORS-free Tauri `msync_native_fetch`).
   * 3. Rust checks for Cloudflare/Turnstile challenges, parses JSON or CSS selectors, normalizes tags/chapters,
   *    and re-validates every extracted URL against `allowedHosts`.
   */
  async executeAction({ bundle, allowNsfw = false, action }) {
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
