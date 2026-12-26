/**
 * Shared runtime constants, pure formatting/sanitization helpers, and Tauri/Browser HTTP adapter.
 */
export const VIEW_TITLES = {
  home: "Home",
  library: "Library",
  browse: "Browse",
  search: "Search",
  reader: "Reader",
};

export const APP_VERSION = "0.9.15";
export const GLC_PKCE_SESSION_KEY = "msync.v1.glcPkcePending";

export function getAndroidBridge() {
  return typeof window !== "undefined" ? window.__MSYNC_ANDROID_BRIDGE__ || null : null;
}

export function bytesToBase64(uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8Array.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const clean = String(base64 || "");
  if (!clean) return new Uint8Array(0);
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function guessImageMime(name) {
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

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeSafeImageUrl(rawUrl) {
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

export function bindingKey(b) {
  return [b.provider || "", b.sourceId ?? "", b.mangaId ?? "", b.seriesId ?? "", b.url || ""].join("|");
}

/**
 * Returns true when the active profile has an empty library and zero configured reading sources
 * (portable plugins, Android APK extensions, or self-hosted server providers), so onboarding and
 * empty-state CTAs guide the user straight to adding their first source.
 */
export function shouldGuideToAddSource({
  workCount = 0,
  pluginCount = 0,
  apkCount = 0,
  hasServerProvider = false,
} = {}) {
  return (
    Number(workCount) <= 0 &&
    Number(pluginCount) <= 0 &&
    Number(apkCount) <= 0 &&
    !hasServerProvider
  );
}

/**
 * Extracts a safe reading-source URL from clipboard text (plain URL, URL embedded in a shared
 * message, or a tachiyomi:// / msync:// / komikumo:// add-repo deep link). Returns "" if no valid URL is found.
 */
export function extractClipboardSourceUrl(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return "";
  const match = text.match(/\b(?:https?|opds|webdav|tachiyomi|msync|komikumo):\/\/[^\s<>"'`]+/i);
  if (!match) return "";
  const candidate = match[0].replace(/[),.;!?]+$/, "");
  if (/^(?:tachiyomi|msync|komikumo):\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      const inner = parsed.searchParams.get("url");
      if (inner && /^https?:\/\//i.test(inner.trim())) {
        return inner.trim();
      }
    } catch {
      return "";
    }
    return "";
  }
  if (/^(?:https?|opds|webdav):\/\//i.test(candidate)) {
    return candidate;
  }
  return "";
}

export const APK_EXT_OPT_IN_KEY = "msync_apk_ext_opt_in_v1";

export function isApkExtensionsSupported() {
  try {
    return Boolean(
      typeof window !== "undefined" &&
        typeof window.__MSYNC_ANDROID_BRIDGE__?.isApkExtensionsSupported === "function" &&
        window.__MSYNC_ANDROID_BRIDGE__.isApkExtensionsSupported() &&
        typeof window.__MSYNC_ANDROID_BRIDGE__?.apkExtCall === "function",
    );
  } catch {
    return false;
  }
}

export function isApkExtensionsOptedIn() {
  if (!isApkExtensionsSupported()) return false;
  try {
    return window.localStorage?.getItem(APK_EXT_OPT_IN_KEY) === "1";
  } catch {
    return false;
  }
}

export function setApkExtensionsOptedIn(enabled) {
  try {
    if (enabled) {
      window.localStorage?.setItem(APK_EXT_OPT_IN_KEY, "1");
    } else {
      window.localStorage?.removeItem(APK_EXT_OPT_IN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getOnlineProviderBinding(work) {
  const bindings = Array.isArray(work?.sourceBindings) ? work.sourceBindings : [];
  const direct = bindings.find(
    (b) =>
      b.provider === "msync_creator" ||
      b.provider === "suwayomi" ||
      b.provider === "komga" ||
      b.provider === "msync_plugin",
  );
  if (direct) return direct;
  if (isApkExtensionsOptedIn()) {
    const apkExplicit = bindings.find((b) => b.provider === "android_apk" && b.sourceId);
    if (apkExplicit) return apkExplicit;
    const mihonLegacy = bindings.find((b) => Number(b?.sourceId) > 0 && !b?.provider && b?.url);
    if (mihonLegacy) {
      return {
        ...mihonLegacy,
        provider: "android_apk",
        sourceId: String(mihonLegacy.sourceId),
        mangaId: mihonLegacy.url,
      };
    }
  }
  return null;
}

const pendingAndroidFetches = new Map();
let androidFetchSeq = 0;

function ensureAndroidBridgeCallback() {
  if (typeof window === "undefined") return;
  if (typeof window.__MSYNC_ANDROID_RESOLVE__ === "function") return;
  window.__MSYNC_ANDROID_RESOLVE__ = (reqId, ok, payloadJson) => {
    const entry = pendingAndroidFetches.get(reqId);
    if (!entry) return;
    pendingAndroidFetches.delete(reqId);
    clearTimeout(entry.timer);
    if (ok) {
      try {
        entry.resolve(JSON.parse(payloadJson));
      } catch (err) {
        entry.reject(new Error(`Invalid native Android response: ${err.message}`));
      }
    } else {
      entry.reject(new Error(String(payloadJson || "Native Android fetch failed")));
    }
  };
}

const pendingAndroidExtCalls = new Map();
let androidExtSeq = 0;

function ensureAndroidExtCallback() {
  if (typeof window === "undefined") return;
  if (typeof window.__MSYNC_ANDROID_EXT_RESOLVE__ === "function") return;
  window.__MSYNC_ANDROID_EXT_RESOLVE__ = (reqId, ok, payloadJson) => {
    const entry = pendingAndroidExtCalls.get(reqId);
    if (!entry) return;
    pendingAndroidExtCalls.delete(reqId);
    clearTimeout(entry.timer);
    if (ok) {
      try {
        entry.resolve(JSON.parse(payloadJson));
      } catch (err) {
        entry.reject(new Error(`Invalid APK extension response: ${err.message}`));
      }
    } else {
      entry.reject(new Error(String(payloadJson || "APK extension call failed")));
    }
  };
}

export function invokeAndroidApkExt(action, payload = {}, timeoutMs = 60000) {
  if (!isApkExtensionsSupported()) {
    return Promise.reject(new Error("APK extensions are only available in Komikumo Exp Full APK."));
  }
  ensureAndroidExtCallback();
  const reqId = `ax_${++androidExtSeq}_${Date.now().toString(36)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingAndroidExtCalls.delete(reqId)) {
        reject(new Error(`APK extension timed out (${action})`));
      }
    }, timeoutMs);
    pendingAndroidExtCalls.set(reqId, { resolve, reject, timer });
    try {
      window.__MSYNC_ANDROID_BRIDGE__.apkExtCall(reqId, String(action), JSON.stringify(payload || {}));
    } catch (err) {
      if (pendingAndroidExtCalls.delete(reqId)) {
        clearTimeout(timer);
        reject(err);
      }
    }
  });
}

const pendingAndroidCfSolvers = new Map();
let androidCfSeq = 0;

export function isAndroidCloudflareSolverSupported() {
  return Boolean(
    typeof window !== "undefined" &&
      typeof window.__MSYNC_ANDROID_BRIDGE__?.openCloudflareSolver === "function",
  );
}

export function openAndroidCloudflareSolver(url) {
  if (!isAndroidCloudflareSolverSupported()) {
    return Promise.reject(new Error("Interactive Cloudflare WebView solver is available in Komikumo Exp."));
  }
  if (typeof window.__MSYNC_ANDROID_CF_RESOLVE__ !== "function") {
    window.__MSYNC_ANDROID_CF_RESOLVE__ = (reqId, ok, message) => {
      const entry = pendingAndroidCfSolvers.get(reqId);
      if (!entry) return;
      pendingAndroidCfSolvers.delete(reqId);
      if (ok) entry.resolve(String(message || "Solved"));
      else entry.reject(new Error(String(message || "Cancelled")));
    };
  }
  const reqId = `cf_${++androidCfSeq}_${Date.now().toString(36)}`;
  return new Promise((resolve, reject) => {
    pendingAndroidCfSolvers.set(reqId, { resolve, reject });
    try {
      window.__MSYNC_ANDROID_BRIDGE__.openCloudflareSolver(reqId, String(url || ""));
    } catch (err) {
      pendingAndroidCfSolvers.delete(reqId);
      reject(err);
    }
  });
}

export function isNativeAndroidRuntime() {
  return Boolean(
    typeof window !== "undefined" &&
      typeof window.__MSYNC_ANDROID_BRIDGE__?.nativeFetch === "function",
  );
}

export function isNativeDesktopRuntime() {
  return Boolean(
    typeof window !== "undefined" &&
      (window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke),
  );
}

export function isNativeAppRuntime() {
  return isNativeDesktopRuntime() || isNativeAndroidRuntime();
}

function invokeAndroidNativeFetch(req) {
  ensureAndroidBridgeCallback();
  const reqId = `af_${++androidFetchSeq}_${Date.now().toString(36)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingAndroidFetches.delete(reqId)) {
        reject(new Error("Native Android HTTP request timed out"));
      }
    }, 65_000);
    pendingAndroidFetches.set(reqId, { resolve, reject, timer });
    try {
      window.__MSYNC_ANDROID_BRIDGE__.nativeFetch(reqId, JSON.stringify(req));
    } catch (err) {
      pendingAndroidFetches.delete(reqId);
      clearTimeout(timer);
      reject(err);
    }
  });
}

export function decodeNativeFetchResponse(resp) {
  const rawBytes = base64ToBytes(resp.bodyBase64 || "");
  const headers = new Headers();
  if (resp.headers && typeof resp.headers === "object") {
    for (const [k, v] of Object.entries(resp.headers)) {
      if (v != null && String(v).trim() !== "") {
        headers.set(k, String(v));
      }
    }
  }
  if (resp.contentType && !headers.has("content-type")) {
    headers.set("content-type", resp.contentType);
  }
  let decodedText = null;
  const getText = () => {
    if (decodedText === null) {
      decodedText = new TextDecoder().decode(rawBytes);
    }
    return decodedText;
  };
  return {
    ok: resp.status >= 200 && resp.status < 300,
    status: resp.status,
    headers,
    text: async () => getText(),
    json: async () => JSON.parse(getText()),
    arrayBuffer: async () =>
      rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
    blob: async () => new Blob([rawBytes], { type: resp.contentType || "application/octet-stream" }),
  };
}

export function getRuntimeHttpFetch() {
  const tauriInvoke =
    typeof window !== "undefined"
      ? window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke
      : null;
  const hasAndroidBridge = isNativeAndroidRuntime();
  if (typeof tauriInvoke !== "function" && !hasAndroidBridge) {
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
    const req = { url: String(url), method, headers, bodyBase64 };
    const resp =
      typeof tauriInvoke === "function"
        ? await tauriInvoke("msync_native_fetch", { req })
        : await invokeAndroidNativeFetch(req);
    return decodeNativeFetchResponse(resp);
  };
}

/**
 * Wraps an HTTP fetch function so browser-side Portable Plugin and page-image requests can route
 * through a user's personal HTTPS CORS Relay Worker without touching GLC Drive/OIDC or native HTTP.
 */
export function createRelayAwareHttpFetch({ baseFetch, relayConfig, isNativeTauri = false }) {
  const relayUrl = String(relayConfig?.url || "").trim().replace(/\/+$/, "");
  const enabled = Boolean(relayConfig?.enabled) && relayUrl.toLowerCase().startsWith("https://");
  if (!enabled || isNativeTauri) {
    return baseFetch;
  }
  const relayOrigin = (() => {
    try {
      return new URL(relayUrl).origin;
    } catch {
      return "";
    }
  })();
  const relayToken = String(relayConfig?.token || "").trim();

  return async (url, init = {}) => {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return baseFetch(url, init);
    }
    const host = parsed.hostname.toLowerCase();
    // Never relay non-HTTPS, localhost, same-origin relay, or Komikumo/GLC first-party endpoints
    if (
      parsed.protocol !== "https:" ||
      parsed.origin === relayOrigin ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".glcode.id") ||
      host === "glcode.id" ||
      host.endsWith(".komikumo.com") ||
      host === "komikumo.com"
    ) {
      return baseFetch(url, init);
    }

    const targetHeaders = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          targetHeaders[k] = v;
        });
      } else {
        Object.assign(targetHeaders, init.headers);
      }
    }

    const relayHeaders = {};
    if (relayToken) relayHeaders.Authorization = `Bearer ${relayToken}`;
    if (targetHeaders["Content-Type"] || targetHeaders["content-type"]) {
      relayHeaders["Content-Type"] = targetHeaders["Content-Type"] || targetHeaders["content-type"];
    }
    if (targetHeaders.Accept || targetHeaders.accept) {
      relayHeaders.Accept = targetHeaders.Accept || targetHeaders.accept;
    }
    if (Object.keys(targetHeaders).length > 0) {
      relayHeaders["X-MSync-Target-Headers"] = JSON.stringify(targetHeaders);
    }

    const proxiedUrl = `${relayUrl}/?url=${encodeURIComponent(parsed.toString())}`;
    return baseFetch(proxiedUrl, {
      ...init,
      headers: relayHeaders,
    });
  };
}

export function getPluginHttpFetch(relayConfig) {
  return createRelayAwareHttpFetch({
    baseFetch: getRuntimeHttpFetch(),
    relayConfig,
    isNativeTauri: isNativeAppRuntime(),
  });
}

export function detectDeviceDownloadRecommendation({
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent || "" : "",
  platform = typeof navigator !== "undefined" ? navigator.platform || "" : "",
  maxTouchPoints = typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0,
  isNativeTauri = isNativeDesktopRuntime(),
  isNativeAndroid = isNativeAndroidRuntime(),
} = {}) {
  if (isNativeAndroid) {
    return {
      os: "android",
      osLabel: "Android",
      isNativeApp: true,
      hasNativeApp: true,
      appName: "Komikumo Exp",
      ctaLabel: "Running Native App",
      downloadUrl: "https://komikumo.com/download",
      note: "Native Android HTTP is active — no browser CORS limits apply.",
    };
  }
  if (isNativeTauri) {
    return {
      os: "desktop",
      osLabel: "Desktop",
      isNativeApp: true,
      hasNativeApp: true,
      appName: "Komikumo Desktop",
      ctaLabel: "Running Native App",
      downloadUrl: "https://github.com/glc-works/komikumo/releases/latest",
      note: "Native HTTP is active — no browser CORS limits apply.",
    };
  }
  const ua = String(userAgent || "").toLowerCase();
  const plat = String(platform || "").toLowerCase();
  const isIpadDesktopUa = (plat.includes("mac") || ua.includes("macintosh")) && Number(maxTouchPoints) > 1;

  if (ua.includes("android")) {
    return {
      os: "android",
      osLabel: "Android",
      isNativeApp: false,
      hasNativeApp: true,
      appName: "Komikumo & Komikumo Exp",
      ctaLabel: "Download for Android",
      downloadUrl: "https://komikumo.com/download",
      note: "Choose Komikumo (full Mihon + APK extensions) or Komikumo Exp (CORS-free casual UI).",
    };
  }
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ipod") || isIpadDesktopUa) {
    return {
      os: "ios",
      osLabel: "iOS / iPadOS",
      isNativeApp: false,
      hasNativeApp: false,
      appName: "Komikumo for Desktop & Android",
      ctaLabel: "See Apps for Desktop & Android",
      downloadUrl: "https://komikumo.com/download",
      note: "Safari on iOS blocks some third-party manga sites. Add Komikumo to Home Screen for offline CBZ & synced tracking, or read unrestricted on Desktop / Android.",
    };
  }
  if (ua.includes("windows") || plat.includes("win")) {
    return {
      os: "windows",
      osLabel: "Windows",
      isNativeApp: false,
      hasNativeApp: true,
      appName: "Komikumo Desktop for Windows",
      ctaLabel: "Download for Windows",
      downloadUrl: "https://github.com/glc-works/komikumo/releases/latest",
      note: "Komikumo Desktop uses native HTTP — read portable plugins & images with zero browser CORS errors.",
    };
  }
  if (ua.includes("mac os") || ua.includes("macintosh") || plat.includes("mac")) {
    return {
      os: "macos",
      osLabel: "macOS",
      isNativeApp: false,
      hasNativeApp: true,
      appName: "Komikumo Desktop for macOS",
      ctaLabel: "Download for macOS",
      downloadUrl: "https://github.com/glc-works/komikumo/releases/latest",
      note: "Komikumo Desktop uses native HTTP — read portable plugins & images with zero browser CORS errors.",
    };
  }
  if (ua.includes("linux") || plat.includes("linux") || ua.includes("x11")) {
    return {
      os: "linux",
      osLabel: "Linux",
      isNativeApp: false,
      hasNativeApp: true,
      appName: "Komikumo Desktop for Linux",
      ctaLabel: "Download for Linux",
      downloadUrl: "https://github.com/glc-works/komikumo/releases/latest",
      note: "Komikumo Desktop uses native HTTP — read portable plugins & images with zero browser CORS errors.",
    };
  }
  return {
    os: "other",
    osLabel: "your device",
    isNativeApp: false,
    hasNativeApp: true,
    appName: "Komikumo App",
    ctaLabel: "Download Komikumo App",
    downloadUrl: "https://komikumo.com/download",
    note: "Install the native Komikumo app for Android, Windows, macOS, or Linux to bypass browser CORS limits.",
  };
}

export function isLikelyBrowserCorsOrNetworkError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  if (!msg) return false;
  return (
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed") ||
    msg.includes("cors") ||
    msg.includes("http 403") ||
    msg.includes("cloudflare") ||
    msg.includes("opaque")
  );
}

export function isAndroidBiometricAvailable() {
  try {
    const b = getAndroidBridge();
    return Boolean(b && typeof b.isBiometricAvailable === "function" && b.isBiometricAvailable());
  } catch {
    return false;
  }
}

export function getAndroidDistributionFlavor() {
  try {
    const b = getAndroidBridge();
    return b && typeof b.getDistributionFlavor === "function" ? String(b.getDistributionFlavor() || "") : "";
  } catch {
    return "";
  }
}

const pendingBiometricResolvers = new Map();
let biometricReqSeq = 0;

function ensureAndroidBiometricCallback() {
  if (typeof window === "undefined") return;
  if (typeof window.__MSYNC_ANDROID_BIO_RESOLVE__ === "function") return;
  window.__MSYNC_ANDROID_BIO_RESOLVE__ = (reqId, ok, message) => {
    const entry = pendingBiometricResolvers.get(reqId);
    if (!entry) return;
    pendingBiometricResolvers.delete(reqId);
    entry.resolve({ ok: Boolean(ok), message: String(message || "") });
  };
}

ensureAndroidBiometricCallback();

export function requestAndroidBiometricAuth(title = "Unlock Komikumo Exp", subtitle = "Confirm your identity to continue") {
  const b = getAndroidBridge();
  if (!b || typeof b.authenticateBiometric !== "function") {
    return Promise.resolve({ ok: false, message: "Biometric lock is only available on Komikumo Exp." });
  }
  ensureAndroidBiometricCallback();
  return new Promise((resolve) => {
    const reqId = `bio_${++biometricReqSeq}_${Date.now().toString(36)}`;
    pendingBiometricResolvers.set(reqId, { resolve });
    try {
      b.authenticateBiometric(reqId, String(title), String(subtitle));
    } catch (err) {
      pendingBiometricResolvers.delete(reqId);
      resolve({ ok: false, message: err?.message || "Biometric prompt failed" });
    }
  });
}

export function triggerDownloadBytes(bytes, filename = "msync-export.bin", mimeType = "application/octet-stream") {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const b = getAndroidBridge();
  if (b && typeof b.saveExportFile === "function") {
    b.saveExportFile(filename, mimeType, bytesToBase64(arr));
    return;
  }
  const blob = new Blob([arr], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Parses a safe subset of GitHub release Markdown (headings, bullet lists, paragraphs,
 * **bold**, and inline `code`) into structured blocks for DOM-only rendering with zero innerHTML.
 */
export function parseInlineMarkdownRuns(text) {
  const src = String(text ?? "");
  const runs = [];
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(src)) !== null) {
    if (match.index > lastIndex) {
      runs.push({ kind: "text", text: src.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      runs.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**") && token.endsWith("**")) {
      runs.push({ kind: "strong", text: token.slice(2, -2) });
    } else {
      runs.push({ kind: "text", text: token });
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < src.length) {
    runs.push({ kind: "text", text: src.slice(lastIndex) });
  }
  return runs.length ? runs : [{ kind: "text", text: "" }];
}

export function parseReleaseNotesMarkdown(rawMarkdown) {
  const lines = String(rawMarkdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let listItems = null;
  let paraLines = null;

  const flushList = () => {
    if (listItems && listItems.length) {
      blocks.push({ type: "list", items: listItems });
    }
    listItems = null;
  };
  const flushPara = () => {
    if (paraLines && paraLines.length) {
      blocks.push({ type: "paragraph", runs: parseInlineMarkdownRuns(paraLines.join(" ")) });
    }
    paraLines = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      flushPara();
      continue;
    }
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flushList();
      flushPara();
      blocks.push({
        type: "heading",
        level: headingMatch[1].length,
        runs: parseInlineMarkdownRuns(headingMatch[2].trim()),
      });
      continue;
    }
    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      flushPara();
      if (!listItems) listItems = [];
      listItems.push(parseInlineMarkdownRuns(bulletMatch[1].trim()));
      continue;
    }
    flushList();
    if (!paraLines) paraLines = [];
    paraLines.push(line);
  }
  flushList();
  flushPara();
  return blocks;
}



