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
const ANIMEVIETSUB_ORIGIN = 'https://animevietsub.nl';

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

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

// Bóc danh sách phim và slug từ HTML trang tìm kiếm animevietsub.nl
function parseAnimeVietsubSearchHtml(html, fallbackType = 'series') {
  if (!html) return [];
  const items = [];
  const seen = new Set();

  // Tìm tất cả thẻ <a href=".../phim/<slug>-a<id>/...">
  const linkRegex = /<a\b[^>]*href=["'](?:https?:\/\/[^"']+)?\/phim\/([a-z0-9-]+-a\d+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const rawSlug = match[1];
    if (seen.has(rawSlug)) continue;

    const fullTag = match[0];
    const innerHtml = match[2];

    const titleAttr = fullTag.match(/\btitle=["']([^"']+)["']/i);
    const altAttr = innerHtml.match(/\balt=["']([^"']+)["']/i);
    const h2Match = innerHtml.match(/<(?:h2|h3|strong|span)[^>]*>([\s\S]*?)<\/(?:h2|h3|strong|span)>/i);

    const rawTitle = decodeHtmlEntities(
      (titleAttr && titleAttr[1]) ||
      (h2Match && h2Match[1].replace(/<[^>]+>/g, '')) ||
      (altAttr && altAttr[1]) ||
      slugToTitle(rawSlug)
    );

    if (!rawTitle || /^(xem phim|chi tiet|tap \d+)$/i.test(normalizeText(rawTitle))) continue;

    const posterMatch = innerHtml.match(/<img\b[^>]*\b(?:data-src|src)=["']([^"']+)["']/i);
    const poster = posterMatch ? posterMatch[1] : '';

    seen.add(rawSlug);
    const nativeId = `animevietsub:${rawSlug}`;
    const romajiFromSlug = slugToTitle(nativeId);

    items.push({
      nativeId,
      slug: encodeNativeId(fallbackType, nativeId),
      type: fallbackType,
      name: rawTitle,
      originalName: romajiFromSlug || rawTitle,
      _normName: normalizeText(rawTitle),
      _normSlug: normalizeText(romajiFromSlug),
      year: 0,
      poster,
      background: poster,
      description: 'Nguồn: AnimeVietsub (K20)'
    });
  }

  return items;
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

  async fetchCatalog(reqType, catalogId) {
    const data = await this.requestJson(`${this.baseUrl}/catalog/${reqType}/${catalogId}.json`);
    return ((data && data.metas) || []).map((meta) => this.normalizeMeta(meta, reqType));
  }

  // Lấy nhanh ~100 phim mới nhất từ catalog K20 để ưu tiên kiểm tra trước
  async getHotCatalogCache(type) {
    const isMovie = type === 'movie';
    return (
      (await cached(`k20:hot:${isMovie ? 'movie' : 'series'}`, 30 * 60 * 1000, async () => {
        const catalogs = isMovie ? K20_MOVIE_CATALOGS : K20_SERIES_CATALOGS;
        const reqType = isMovie ? 'movie' : 'series';
        const results = await Promise.allSettled(catalogs.map((catId) => this.fetchCatalog(reqType, catId)));
        return this.mergeItems(results);
      })) || []
    );
  }

  // Tìm kiếm trực tiếp trên trang gốc animevietsub.nl để lấy slug chuẩn xác cho mọi bộ anime
  async searchAnimeVietsubSite(query, type = 'series') {
    const qClean = String(query || '').trim();
    if (!qClean) return [];

    return (
      (await cached(`k20:avs-search:${type}:${normalizeText(qClean)}`, 60 * 60 * 1000, async () => {
        const keywordSlug = encodeURIComponent(qClean).replace(/%20/g, '+');
        const urls = [
          `${ANIMEVIETSUB_ORIGIN}/tim-kiem/${keywordSlug}/`,
          `${ANIMEVIETSUB_ORIGIN}/?s=${keywordSlug}`
        ];

        for (const searchUrl of urls) {
          try {
            const html = await fetchHtmlWithFreeVnProxy(searchUrl, `${ANIMEVIETSUB_ORIGIN}/`);
            const parsed = parseAnimeVietsubSearchHtml(html, type);
            if (parsed.length > 0) {
              console.log(`[K20] Tim thay ${parsed.length} ket qua tren AnimeVietsub cho "${qClean}"`);
              return parsed;
            }
          } catch (err) {
            console.warn('[K20] Loi tim kiem AnimeVietsub:', err.message);
          }
        }
        return [];
      })) || []
    );
  }

  scoreAndFilter(items, query) {
    const qNorm = normalizeText(query);
    if (!qNorm) return items;
    const tokens = qNorm.split(' ').filter((w) => w.length >= 2);
    if (!tokens.length) return [];

    const scored = [];
    for (const item of items) {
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

  async searchType(query, type) {
    if (!query) return [];

    // Bước 1: Kiểm tra ngay trong danh sách phim mới cập nhật của K20 (0ms)
    const hotItems = await this.getHotCatalogCache(type);
    const hotMatches = this.scoreAndFilter(hotItems, query);
    if (hotMatches.length > 0) return hotMatches;

    // Bước 2: Tìm trực tiếp trên AnimeVietsub.nl cho các bộ cũ hơn (như Frieren, Uzaki-chan...)
    const siteItems = await this.searchAnimeVietsubSite(query, type);
    const siteMatches = this.scoreAndFilter(siteItems, query);
    return siteMatches.length > 0 ? siteMatches : siteItems;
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
    const first = await this.fetchCatalog(entries[0].reqType, entries[0].catalogId);
    if (entries.length === 1) return first.map((item) => this.toMeta(item));

    const restResults = await Promise.allSettled(
      entries.slice(1).map((e) => this.fetchCatalog(e.reqType, e.catalogId))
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
      console.log('[K20] Khong tim thay anime:', queries.join(' | '));
      return [];
    }

    for (const candidate of allHits.slice(0, 3)) {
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

module.exports = {
  K20Provider,
  K20_SERIES_CATALOGS,
  K20_MOVIE_CATALOGS,
  encodeNativeId,
  decodeNativeId,
  episodeNumber
};