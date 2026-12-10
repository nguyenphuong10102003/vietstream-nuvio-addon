'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText } = require('../utils');
const { CONFIG } = require('../config');
const { fetchHtmlWithFreeVnProxy } = require('../vn-proxy-fetcher');

const K20_SERIES_CATALOGS = [
  'animevietsub-series',
  'animevietsub-latest',
  'animevietsub-completed',
  'animevietsub-hh3d'
];

const K20_MOVIE_CATALOGS = ['animevietsub-movie'];

const PAGE_SIZE = 60;
const BATCH_PAGES = 5; // Quét song song 5 trang mỗi đợt
const MAX_SAFE_PAGES = 150; // Giới hạn an toàn tối đa 9.000 phim/danh mục

function encodeNativeId(type, id) {
  return Buffer.from(JSON.stringify({ type, id }), 'utf8').toString('base64url');
}

function decodeNativeId(value) {
  try {
    const decoded = JSON.parse(Buffer.from(String(value || ''), 'base64url').toString('utf8'));
    if (!decoded || !['movie', 'series', 'anime'].includes(decoded.type) || !decoded.id) return null;
    return { type: decoded.type, id: String(decoded.id) };
  } catch {
    return null;
  }
}

function episodeNumber(video, index) {
  return parseEpNum(video && video.title) || parseInt(video && video.episode, 10) || index + 1;
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugToTitle(nativeId) {
  return String(nativeId || '')
    .replace(/^animevietsub:/i, '')
    .replace(/-a\d+$/i, '')
    .replace(/-/g, ' ')
    .trim();
}

class K20Provider extends BaseProvider {
  get headers() {
    return {
      'User-Agent': CONFIG.userAgent,
      Referer: this.cfg.referer,
      Accept: 'application/json, text/plain, */*'
    };
  }

  get baseUrl() {
    return String(this.cfg.apiUrl || '').replace(/\/+$/, '');
  }

  async requestJson(url, opts = {}) {
    const direct = await this.request(url, opts);
    if (direct && (!Array.isArray(direct.metas) || direct.metas.length > 0)) {
      return direct;
    }

    try {
      const raw = await fetchHtmlWithFreeVnProxy(url, this.cfg.referer);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (_) {}

    return direct || null;
  }

  catalogEntries(type) {
    if (type === 'movie') {
      return K20_MOVIE_CATALOGS.map((id) => ({ reqType: 'movie', catalogId: id }));
    }
    return K20_SERIES_CATALOGS.map((id) => ({ reqType: 'series', catalogId: id }));
  }

  normalizeMeta(meta, fallbackType) {
    const rawType = meta.type === 'anime' ? 'series' : meta.type;
    const type = rawType === 'series' ? 'series' : rawType === 'movie' ? 'movie' : fallbackType;
    const nativeType = meta.type || fallbackType;
    const nativeId = String(meta.id || '');
    const romajiFromSlug = slugToTitle(nativeId);

    return {
      nativeId,
      slug: encodeNativeId(nativeType, meta.id),
      type,
      name: meta.name,
      originalName: romajiFromSlug || meta.name,
      _normName: normalizeText(meta.name),
      _normSlug: normalizeText(romajiFromSlug),
      year: parseEpNum(meta.releaseInfo),
      poster: meta.poster,
      background: meta.background || meta.poster,
      description: meta.description || '',
      releaseInfo: meta.releaseInfo
    };
  }

  toMeta(item) {
    return {
      id: `${this.prefix}${item.slug}`,
      type: item.type,
      name: item.name,
      poster: item.poster,
      posterShape: 'poster',
      background: item.background,
      description: item.description,
      releaseInfo: item.releaseInfo || (item.year ? String(item.year) : undefined),
      year: item.year || undefined
    };
  }

  async fetchCatalog(reqType, catalogId, extra = {}) {
    let suffix = '';
    if (parseInt(extra.skip, 10) > 0) suffix = `/skip=${parseInt(extra.skip, 10)}.json`;
    else suffix = '.json';

    const data = await this.requestJson(`${this.baseUrl}/catalog/${reqType}/${catalogId}${suffix}`);
    return ((data && data.metas) || []).map((meta) => this.normalizeMeta(meta, reqType));
  }

  // Quét sạch toàn bộ các trang của 1 catalog cho đến khi hết phim
  async crawlEntireCatalog(reqType, catalogId) {
    const allItems = [];
    const seenIds = new Set();

    for (let startPage = 0; startPage < MAX_SAFE_PAGES; startPage += BATCH_PAGES) {
      const batchTasks = [];
      for (let offset = 0; offset < BATCH_PAGES; offset++) {
        const page = startPage + offset;
        const skip = page * PAGE_SIZE;
        batchTasks.push(this.fetchCatalog(reqType, catalogId, skip > 0 ? { skip } : {}));
      }

      const results = await Promise.allSettled(batchTasks);
      let reachedEnd = false;

      for (const res of results) {
        if (res.status !== 'fulfilled') {
          reachedEnd = true;
          continue;
        }
        const items = res.value || [];
        if (items.length === 0) {
          reachedEnd = true;
          continue;
        }
        let addedInPage = 0;
        for (const item of items) {
          if (item.nativeId && !seenIds.has(item.nativeId)) {
            seenIds.add(item.nativeId);
            allItems.push(item);
            addedInPage++;
          }
        }
        // Nếu trang ít hơn PAGE_SIZE hoặc toàn phim trùng trang cũ -> đã chạm đáy
        if (items.length < PAGE_SIZE || addedInPage === 0) {
          reachedEnd = true;
        }
      }

      if (reachedEnd) break;
    }

    return allItems;
  }

  // Dựng chỉ mục toàn bộ kho phim của K20 (cache 6 tiếng)
  async getCatalogIndex(type) {
    const isMovie = type === 'movie';
    return (
      (await cached(`k20:full-index:${isMovie ? 'movie' : 'series'}`, 6 * 60 * 60 * 1000, async () => {
        const catalogs = isMovie ? K20_MOVIE_CATALOGS : K20_SERIES_CATALOGS;
        const reqType = isMovie ? 'movie' : 'series';

        const results = await Promise.allSettled(
          catalogs.map((catId) => this.crawlEntireCatalog(reqType, catId))
        );

        const merged = this.mergeItems(results);
        console.log(`[K20] Da quet TOAN BO kho ${reqType}: ${merged.length} bo anime.`);
        return merged;
      })) || []
    );
  }

  async searchType(query, type) {
    if (!query) return [];
    const index = await this.getCatalogIndex(type);
    const qNorm = normalizeText(query);
    if (!qNorm) return [];

    const tokens = qNorm.split(' ').filter((w) => w.length >= 2);
    if (!tokens.length) return [];

    const scored = [];
    for (const item of index) {
      let score = 0;
      if (item._normName === qNorm || item._normSlug === qNorm) {
        score += 100;
      } else if (item._normName.includes(qNorm) || item._normSlug.includes(qNorm)) {
        score += 60;
      } else {
        let matchedTokens = 0;
        for (const tk of tokens) {
          if (item._normName.includes(tk) || item._normSlug.includes(tk)) matchedTokens++;
        }
        if (matchedTokens === tokens.length) score += 40;
        else if (matchedTokens > 0 && matchedTokens / tokens.length >= 0.6) score += matchedTokens * 10;
      }

      if (score > 0) scored.push({ item, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map((s) => s.item);
  }

  async search(query) {
    if (!query) return [];
    const [movies, series] = await Promise.all([
      this.searchType(query, 'movie'),
      this.searchType(query, 'series')
    ]);
    return [...movies, ...series];
  }

  mergeItems(results) {
    const seen = new Set();
    const merged = [];
    for (const result of results) {
      if (result.status !== 'fulfilled') continue;
      for (const item of result.value || []) {
        const key = `${item.type}:${item.nativeId}`;
        if (!item.nativeId || seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }

  async listCatalog(kind, extra = {}) {
    const type = kind === 'series' ? 'series' : 'movie';
    if (extra.search) return (await this.searchType(extra.search, type)).map((item) => this.toMeta(item));

    const entries = this.catalogEntries(type);
    const first = await this.fetchCatalog(entries[0].reqType, entries[0].catalogId, extra);
    if (entries.length === 1) return first.map((item) => this.toMeta(item));

    const restResults = await Promise.allSettled(
      entries.slice(1).map((e) => this.fetchCatalog(e.reqType, e.catalogId, extra))
    );
    return this.mergeItems([{ status: 'fulfilled', value: first }, ...restResults]).map((item) => this.toMeta(item));
  }

  async resolveStream({ title, originalTitle, year, type = 'movie', season = 1, episode = 1 } = {}) {
    const mediaType = type === 'series' ? 'series' : 'movie';
    const shortTerms = [title, originalTitle]
      .filter(Boolean)
      .map((t) => t.split(/[:\-–(]/)[0].trim())
      .filter((t) => t.length >= 3);

    const queries = [...new Set([originalTitle, title, ...shortTerms].filter(Boolean))];
    const allHits = [];
    const seen = new Set();

    for (const q of queries) {
      const hits = await this.searchType(q, mediaType);
      for (const h of hits) {
        if (!seen.has(h.slug)) {
          seen.add(h.slug);
          allHits.push(h);
        }
      }
      if (allHits.length) break;
    }

    if (!allHits.length) {
      console.log('[K20] Khong tim thay trong toan kho:', queries.join(' | '));
      return [];
    }

    for (const candidate of allHits.slice(0, 2)) {
      const streams = await this.streamsFromSlug(candidate.slug, mediaType, season, episode);
      if (streams.length) return streams;
    }
    return [];
  }

  async detail(slug) {
    const native = decodeNativeId(slug);
    if (!native) return null;
    return cached(`k20:detail:${native.type}:${native.id}`, 60 * 60 * 1000, async () => {
      const data = await this.requestJson(
        `${this.baseUrl}/meta/${native.type}/${encodeURIComponent(native.id)}.json`
      );
      const meta = data && data.meta;
      if (!meta) return null;

      const nativeVideos = Array.isArray(meta.videos) ? meta.videos : [];
      const videos = nativeVideos.map((video, index) => {
        const ep = episodeNumber(video, index);
        const season = parseInt(video.season, 10) || 1;
        return {
          id: `${this.prefix}${slug}:${season}:${ep}`,
          title: video.title || `Tập ${ep}`,
          season,
          episode: ep,
          released: video.released
        };
      });

      const normalizedType = native.type === 'movie' ? 'movie' : 'series';

      return {
        slug,
        nativeId: native.id,
        nativeType: native.type,
        name: meta.name,
        originalName: meta.name,
        year: parseEpNum(meta.releaseInfo),
        type: normalizedType,
        quality: 'Auto',
        lang: '',
        poster: meta.poster,
        background: meta.background || meta.poster,
        description: meta.description || '',
        genres: meta.genres,
        runtime: meta.runtime,
        servers: [],
        videos: videos.length ? videos : undefined,
        nativeVideos
      };
    });
  }

  pickNativeVideo(detail, season, episode) {
    if (detail.type !== 'series' || !detail.nativeVideos.length) return detail.nativeId;
    const targetSeason = parseInt(season, 10) || 1;
    const targetEpisode = parseInt(episode, 10) || 1;

    let match = detail.nativeVideos.find((video, index) => {
      const videoSeason = parseInt(video.season, 10) || 1;
      return videoSeason === targetSeason && episodeNumber(video, index) === targetEpisode;
    });
    if (!match) {
      match = detail.nativeVideos.find((video, index) => episodeNumber(video, index) === targetEpisode);
    }
    if (!match && targetEpisode <= detail.nativeVideos.length) match = detail.nativeVideos[targetEpisode - 1];
    return match && match.id ? String(match.id) : null;
  }

  mapStream(stream, detail, episode) {
    if (!stream || !stream.url) return null;
    const label = `${stream.name || ''} ${stream.title || ''}`;
    const audio = detectAudio(label, 'Vietsub');
    const quality = qualityFromText(label, 'Auto');
    const behaviorHints = stream.behaviorHints ? { ...stream.behaviorHints } : { notWebReady: false };
    const mapped = {
      name: `K20\n${quality} · ${audio}`,
      title: stream.title || (detail.type === 'series' ? `Tập ${episode}` : detail.name),
      url: stream.url,
      behaviorHints,
      subtitles: Array.isArray(stream.subtitles) ? stream.subtitles : undefined
    };
    Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
    return mapped;
  }

  async streamsFromSlug(slug, type, season, episode) {
    const detail = await this.detail(slug);
    if (!detail) return [];
    const nativeVideoId = this.pickNativeVideo(detail, season, episode);
    if (!nativeVideoId) return [];

    const reqType = detail.nativeType || detail.type;
    const data = await this.requestJson(
      `${this.baseUrl}/stream/${reqType}/${encodeURIComponent(nativeVideoId)}.json`
    );
    return ((data && data.streams) || [])
      .map((stream) => this.mapStream(stream, detail, episode))
      .filter(Boolean);
  }
}

// Tự động nạp sẵn toàn bộ chỉ mục sau khi server khởi động 4 giây
setTimeout(() => {
  if (CONFIG.providers && CONFIG.providers.k20 && CONFIG.providers.k20.enabled) {
    const k20 = new K20Provider(CONFIG.providers.k20);
    k20.getCatalogIndex('series').catch(() => {});
    k20.getCatalogIndex('movie').catch(() => {});
  }
}, 4000);

module.exports = {
  K20Provider,
  K20_SERIES_CATALOGS,
  K20_MOVIE_CATALOGS,
  encodeNativeId,
  decodeNativeId,
  episodeNumber
};