/**
 * Personal BYO CORS & Hotlink Relay for MSync Web PWA (Cloudflare Worker).
 *
 * Deploy to your own Cloudflare account so browser-based MSync Web PWA can fetch
 * Portable Plugin catalogs, chapters, and Referer-protected page images without
 * hitting browser CORS restrictions.
 *
 * Security invariants:
 * - HTTPS target URLs only; blocks localhost, RFC1918 private IPs, link-local/metadata IPs, and .local/.internal.
 * - Optional Bearer token auth (`env.RELAY_SECRET`) using constant-time comparison.
 * - Strips browser cookies/credentials before forwarding upstream.
 */

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);
const FORWARDABLE_TARGET_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "referer",
  "origin",
  "user-agent",
  "x-requested-with",
]);
const MAX_REDIRECTS = 5;
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 25 * 1024 * 1024;
const DEFAULT_ALLOWED_ORIGINS = [
  "https://app.komikumo.com",
  "https://msync-app.glcode.id",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const configured = String(env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowList = configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS;
  const allowOrigin = allowList.includes("*")
    ? "*"
    : allowList.includes(origin)
      ? origin
      : allowList[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, X-MSync-Target-Headers",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a || ""));
  const bb = enc.encode(String(b || ""));
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export function isBlockedHostname(hostname) {
  const host = String(hostname || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  // IPv4 private / loopback / link-local / metadata / CGNAT
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // IPv6 loopback, ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped
  if (host.includes(":")) {
    if (
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("::ffff:")
    ) {
      return true;
    }
  }
  return false;
}

export function validateTargetUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return { ok: false, error: "Invalid target URL" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Target URL must use https://" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedded credentials in target URL are forbidden" };
  }
  if (isBlockedHostname(parsed.hostname)) {
    return { ok: false, error: "Private or local hostnames are blocked (SSRF guard)" };
  }
  return { ok: true, url: parsed };
}

function buildUpstreamHeaders(request) {
  const out = new Headers();
  const contentType = request.headers.get("Content-Type");
  if (contentType) out.set("Content-Type", contentType);
  const accept = request.headers.get("Accept");
  if (accept) out.set("Accept", accept);

  const customRaw = request.headers.get("X-MSync-Target-Headers");
  if (customRaw) {
    try {
      const parsed = JSON.parse(customRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const lower = String(k).toLowerCase();
          if (FORWARDABLE_TARGET_HEADERS.has(lower) && typeof v === "string" && v.length <= 2048) {
            out.set(k, v);
          }
        }
      }
    } catch {
      // ignore invalid header JSON
    }
  }
  if (!out.has("User-Agent")) {
    out.set("User-Agent", "Komikumo-Relay/1.0 (+https://app.komikumo.com)");
  }
  return out;
}

export default {
  async fetch(request, env = {}) {
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === "/health") {
      const authRequired = Boolean(env?.RELAY_SECRET);
      const auth = request.headers.get("Authorization") || "";
      if (authRequired && auth) {
        if (!timingSafeEqual(auth, `Bearer ${env.RELAY_SECRET}`)) {
          return new Response(JSON.stringify({ ok: false, error: "Unauthorized relay token" }), {
            status: 401,
            headers: { ...cors, "Content-Type": "application/json" },
          });
        }
      }
      return new Response(
        JSON.stringify({
          ok: true,
          service: "msync-cors-relay",
          authRequired,
          authVerified: authRequired ? Boolean(auth) : true,
        }),
        { status: 200, headers: { ...cors, "Content-Type": "application/json" } },
      );
    }

    if (env?.RELAY_SECRET) {
      const auth = request.headers.get("Authorization") || "";
      const expected = `Bearer ${env.RELAY_SECRET}`;
      if (!timingSafeEqual(auth, expected)) {
        return new Response(JSON.stringify({ ok: false, error: "Unauthorized relay token" }), {
          status: 401,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
    }

    if (!ALLOWED_METHODS.has(request.method.toUpperCase())) {
      return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
        status: 405,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const rawTarget = reqUrl.searchParams.get("url");
    const validated = validateTargetUrl(rawTarget);
    if (!validated.ok) {
      return new Response(JSON.stringify({ ok: false, error: validated.error }), {
        status: 400,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const upstreamHeaders = buildUpstreamHeaders(request);
    let currentUrl = validated.url.toString();
    let bodyBuf = null;
    if (request.method === "POST") {
      bodyBuf = await request.arrayBuffer();
      if (bodyBuf.byteLength > MAX_REQUEST_BODY_BYTES) {
        return new Response(JSON.stringify({ ok: false, error: "Request payload exceeds limit" }), {
          status: 413,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }
    }

    // Manually follow redirects so every hop is re-checked by the SSRF guard
    let upstreamRes = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      upstreamRes = await fetch(currentUrl, {
        method: hop === 0 ? request.method : "GET",
        headers: upstreamHeaders,
        body: hop === 0 && bodyBuf ? bodyBuf : undefined,
        redirect: "manual",
      });
      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        const loc = upstreamRes.headers.get("Location");
        if (!loc) break;
        const nextUrl = new URL(loc, currentUrl).toString();
        const hopCheck = validateTargetUrl(nextUrl);
        if (!hopCheck.ok) {
          return new Response(JSON.stringify({ ok: false, error: `Blocked redirect: ${hopCheck.error}` }), {
            status: 403,
            headers: { ...cors, "Content-Type": "application/json" },
          });
        }
        currentUrl = hopCheck.url.toString();
        continue;
      }
      break;
    }

    const declaredLen = Number(upstreamRes.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_RESPONSE_BODY_BYTES) {
      return new Response(JSON.stringify({ ok: false, error: "Upstream response exceeds size limit" }), {
        status: 502,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    }

    const outHeaders = new Headers(cors);
    for (const h of ["content-type", "cache-control", "etag", "last-modified", "retry-after"]) {
      const val = upstreamRes.headers.get(h);
      if (val) outHeaders.set(h, val);
    }
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  },
};
