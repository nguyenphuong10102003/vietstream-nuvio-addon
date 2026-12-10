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
      console.log('[K20] Direct rong/bi chan, chuyen sang proxy VN:', url);
      const raw = await fetchHtmlWithFreeVnProxy(url, this.cfg.referer);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (err) {
      console.warn('[K20] Loi parse JSON qua proxy VN:', err.message);
    }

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
    return {
      nativeId: String(meta.id || ''),
      slug: encodeNativeId(nativeType, meta.id),
      type,
      name: meta.name,
      originalName: meta.name,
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
    if (extra.search) suffix = `/search=${encodeURIComponent(extra.search)}.json`;
    else if (parseInt(extra.skip, 10) > 0) suffix = `/skip=${parseInt(extra.skip, 10)}.json`;
    else suffix = '.json';

    const data = await this.requestJson(`${this.baseUrl}/catalog/${reqType}/${catalogId}${suffix}`);
    return ((data && data.metas) || []).map((meta) => this.normalizeMeta(meta, reqType));
  }

  async searchType(query, type) {
    if (!query) return [];
    return (await cached(`k20:search:${type}:${query}`, 10 * 60 * 1000, async () => {
      const list = type === 'movie' ? ['animevietsub-movie'] : ['animevietsub-series'];
      const results = await Promise.allSettled(
        list.map((catalogId) => this.fetchCatalog(type, catalogId, { search: query }))
      );
      return this.mergeItems(results);
    })) || [];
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
    const queries = [title, originalTitle].filter(Boolean);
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
      // Dừng sớm nếu đã tìm thấy kết quả khớp tên
      const quickMatch = this.matchCandidates(allHits, { title, originalTitle, year, type: mediaType, season });
      if (quickMatch.length) break;
    }

    // CHỈ lấy các kết quả thực sự khớp tên phim, tuyệt đối không lấy bừa hits[0]
    const candidates = this.matchCandidates(allHits, { title, originalTitle, year, type: mediaType, season });
    if (!candidates.length) {
      console.log('[K20] Khong tim thay anime khop ten:', title, originalTitle || '');
      return [];
    }

    for (const candidate of candidates.slice(0, 2)) {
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