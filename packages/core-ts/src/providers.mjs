/**
 * Abstract content source provider adapters for HarmonyOS NEXT, Browser, and Desktop clients.
 *
 * v1 supports Suwayomi (running all 1,000+ Keiyoushi APK extensions on a companion server)
 * and Komga (self-hosted CBZ/EPUB server). v2 adds on-device WASM/JS plugins via `msync-core`.
 */
export class SuwayomiProvider {
  constructor({ baseUrl, authHeader = null, httpFetch }) {
    this.id = "suwayomi";
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.authHeader = authHeader;
    this.httpFetch = httpFetch;
  }

  _headers() {
    const h = { Accept: "application/json" };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async searchManga(sourceId, query, page = 1) {
    const url = `${this.baseUrl}/api/v1/source/${encodeURIComponent(sourceId)}/search?searchTerm=${encodeURIComponent(query)}&pageNum=${page}`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Suwayomi search failed: HTTP ${res.status}`);
    const payload = await res.json();
    const list = Array.isArray(payload?.mangaList) ? payload.mangaList : [];
    return {
      hasNextPage: Boolean(payload?.hasNextPage),
      items: list.map((m) => ({
        providerId: this.id,
        sourceId: Number(m.sourceId ?? sourceId),
        url: String(m.url ?? `/manga/${m.id}`),
        title: String(m.title ?? ""),
        thumbnailUrl: m.thumbnailUrl ? `${this.baseUrl}${m.thumbnailUrl}` : null,
        genres: Array.isArray(m.genre) ? m.genre : [],
      })),
    };
  }
}

export class KomgaProvider {
  constructor({ baseUrl, authHeader = null, httpFetch }) {
    this.id = "komga";
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.authHeader = authHeader;
    this.httpFetch = httpFetch;
  }

  _headers() {
    const h = { Accept: "application/json" };
    if (this.authHeader) h.Authorization = this.authHeader;
    return h;
  }

  async searchSeries(query, page = 0, size = 25) {
    const url = `${this.baseUrl}/api/v1/series?search=${encodeURIComponent(query)}&page=${page}&size=${size}`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Komga search failed: HTTP ${res.status}`);
    const payload = await res.json();
    const content = Array.isArray(payload?.content) ? payload.content : [];
    return {
      hasNextPage: !payload?.last,
      items: content.map((s) => ({
        providerId: this.id,
        seriesId: String(s.id),
        title: String(s.metadata?.title || s.name || ""),
        thumbnailUrl: `${this.baseUrl}/api/v1/series/${encodeURIComponent(s.id)}/thumbnail`,
        genres: Array.isArray(s.metadata?.genres) ? s.metadata.genres : [],
        tags: Array.isArray(s.metadata?.tags) ? s.metadata.tags : [],
      })),
    };
  }
}
