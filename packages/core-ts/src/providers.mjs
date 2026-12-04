/**
 * Abstract content source provider adapters for HarmonyOS NEXT, Browser, and Desktop clients.
 *
 * Supports Suwayomi/Tachidesk (running 1,000+ Keiyoushi APK extensions on a companion server)
 * and Komga (self-hosted CBZ/EPUB server) with full search, chapter/book listing, and page streaming.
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

  async listSources() {
    const url = `${this.baseUrl}/api/v1/source/list`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Suwayomi source list failed: HTTP ${res.status}`);
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map((s) => ({
      id: String(s.id),
      name: String(s.displayName || s.name || s.id),
      lang: String(s.lang || ""),
      isNsfw: Boolean(s.isNsfw),
    }));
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
        mangaId: m.id != null ? String(m.id) : null,
        sourceId: Number(m.sourceId ?? sourceId),
        url: String(m.url ?? `/manga/${m.id}`),
        title: String(m.title ?? ""),
        author: m.author ? String(m.author) : null,
        thumbnailUrl: m.thumbnailUrl
          ? m.thumbnailUrl.startsWith("http")
            ? m.thumbnailUrl
            : `${this.baseUrl}${m.thumbnailUrl}`
          : null,
        genres: Array.isArray(m.genre) ? m.genre : [],
      })),
    };
  }

  async listChapters(mangaId, { onlineFetch = true } = {}) {
    const url = `${this.baseUrl}/api/v1/manga/${encodeURIComponent(mangaId)}/chapters?onlineFetch=${onlineFetch ? "true" : "false"}`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Suwayomi chapter list failed: HTTP ${res.status}`);
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map((ch) => ({
      providerId: this.id,
      mangaId: String(mangaId),
      chapterIndex: Number(ch.index ?? 0),
      name: String(ch.name || `Chapter ${ch.chapterNumber ?? ch.index}`),
      chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : null,
      pageCount: Number(ch.pageCount ?? 0),
      read: Boolean(ch.read),
      scanlator: ch.scanlator ? String(ch.scanlator) : null,
    }));
  }

  async listChapterPages(mangaId, chapterIndex) {
    const url = `${this.baseUrl}/api/v1/manga/${encodeURIComponent(mangaId)}/chapter/${encodeURIComponent(chapterIndex)}`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Suwayomi chapter detail failed: HTTP ${res.status}`);
    const ch = await res.json();
    const count = Math.max(0, Number(ch.pageCount ?? 0));
    const pageUrls = [];
    for (let i = 0; i < count; i++) {
      pageUrls.push(
        `${this.baseUrl}/api/v1/manga/${encodeURIComponent(mangaId)}/chapter/${encodeURIComponent(chapterIndex)}/page/${i}`,
      );
    }
    return {
      name: String(ch.name || `Chapter ${chapterIndex}`),
      pageCount: count,
      pageUrls,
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
        author: Array.isArray(s.booksMetadata?.authors) && s.booksMetadata.authors[0]?.name
          ? String(s.booksMetadata.authors[0].name)
          : null,
        thumbnailUrl: `${this.baseUrl}/api/v1/series/${encodeURIComponent(s.id)}/thumbnail`,
        genres: Array.isArray(s.metadata?.genres) ? s.metadata.genres : [],
        tags: Array.isArray(s.metadata?.tags) ? s.metadata.tags : [],
      })),
    };
  }

  async listBooks(seriesId, size = 500) {
    const url = `${this.baseUrl}/api/v1/series/${encodeURIComponent(seriesId)}/books?size=${size}&sort=metadata.numberSort,asc`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Komga book list failed: HTTP ${res.status}`);
    const payload = await res.json();
    const content = Array.isArray(payload?.content) ? payload.content : [];
    return content.map((b) => ({
      providerId: this.id,
      seriesId: String(seriesId),
      bookId: String(b.id),
      name: String(b.metadata?.title || b.name || `Book ${b.number}`),
      chapterNumber: typeof b.metadata?.numberSort === "number" ? b.metadata.numberSort : null,
      pageCount: Number(b.media?.pagesCount ?? 0),
      read: Boolean(b.readProgress?.completed),
    }));
  }

  async listBookPages(bookId) {
    const url = `${this.baseUrl}/api/v1/books/${encodeURIComponent(bookId)}/pages`;
    const res = await this.httpFetch(url, { method: "GET", headers: this._headers() });
    if (!res.ok) throw new Error(`Komga pages failed: HTTP ${res.status}`);
    const pages = await res.json();
    const list = Array.isArray(pages) ? pages : [];
    return {
      bookId: String(bookId),
      pageCount: list.length,
      pageUrls: list.map(
        (p) => `${this.baseUrl}/api/v1/books/${encodeURIComponent(bookId)}/pages/${encodeURIComponent(p.number)}`,
      ),
    };
  }
}
