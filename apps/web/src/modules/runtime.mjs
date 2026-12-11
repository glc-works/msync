/**
 * Shared runtime constants, pure formatting/sanitization helpers, and Tauri/Browser HTTP adapter.
 */
export const VIEW_TITLES = {
  library: "Library",
  reader: "CBZ Reader",
  migrate: "Migrate",
  sources: "Sources",
  vault: "Vault & Sync",
};

export const GLC_PKCE_SESSION_KEY = "msync.v1.glcPkcePending";

export function bytesToBase64(uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8Array.subarray(i, i + chunkSize));
  }
  return btoa(binary);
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

export function getOnlineProviderBinding(work) {
  return (
    (work.sourceBindings || []).find(
      (b) => b.provider === "suwayomi" || b.provider === "komga" || b.provider === "msync_plugin",
    ) || null
  );
}

export function getRuntimeHttpFetch() {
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
      arrayBuffer: async () =>
        rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
      blob: async () => new Blob([rawBytes], { type: resp.contentType || "application/octet-stream" }),
    };
  };
}
