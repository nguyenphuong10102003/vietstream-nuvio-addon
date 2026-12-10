'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText } = require('../utils');
const { CONFIG } = require('../config');

const K20_SERIES_CATALOGS = ['animevietsub-series', 'animevietsub-latest'];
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

class K20Provider extends BaseProvider {
  get headers() {
    return {
      'User-Agent': CONFIG.userAgent,
      Referer: this.cfg.referer,
      Accept: 'application/json, text/plain, */*'
    };
  }

  get baseUrl() {
    return String(this.cfg.apiUrl || 'https://anime.k-20.xyz').replace(/\/+$/, '');
  }

  normalizeMeta(meta, fallbackType) {
    const rawType = meta.type === 'anime' ? 'series' : meta.type;
    const type = rawType === 'series' ? 'series' : rawType === 'movie' ? 'movie' : fallbackType;
    const nativeType = meta.type || fallbackType;
    return {
      nativeId: meta.id,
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

  async fetchCatalog(reqType, catalogId) {
    const data = await this.request(`${this.baseUrl}/catalog/${reqType}/${catalogId}.json`);
    return ((data && data.metas) || []).map((meta) => this.normalizeMeta(meta, reqType));
  }

  async searchType(query, type) {
    const qNorm = normalizeText(query);
    if (!qNorm) return [];

    const catalogs = type === 'movie' ? K20_MOVIE_CATALOGS : K20_SERIES_CATALOGS;
    const results = await Promise.allSettled(catalogs.map((id) => this.fetchCatalog(type, id)));
    const seen = new Set();
    const matched = [];

    for (const res of results) {
      if (res.status !== 'fulfilled') continue;
      for (const item of res.value || []) {
        if (seen.has(item.nativeId)) continue;
        seen.add(item.nativeId);
        const nameNorm = normalizeText(item.name);
        if (nameNorm.includes(qNorm) || qNorm.includes(nameNorm)) {
          matched.push(item);
        }
      }
    }
    return matched;
  }

  async search(query) {
    if (!query) return [];
    const [movies, series] = await Promise.all([
      this.searchType(query, 'movie'),
      this.searchType(query, 'series')
    ]);
    return [...movies, ...series];
  }

  async listCatalog(kind, extra = {}) {
    const type = kind === 'series' ? 'series' : 'movie';
    if (extra.search) return (await this.searchType(extra.search, type)).map((item) => this.toMeta(item));

    const catalogId = type === 'movie' ? K20_MOVIE_CATALOGS[0] : K20_SERIES_CATALOGS[0];
    const items = await this.fetchCatalog(type, catalogId);
    return items.map((item) => this.toMeta(item));
  }

  async detail(slug) {
    const native = decodeNativeId(slug);
    if (!native) return null;
    return cached(`k20:detail:${native.type}:${native.id}`, 60 * 60 * 1000, async () => {
      const data = await this.request(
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

      return {
        slug,
        nativeId: native.id,
        nativeType: native.type,
        name: meta.name,
        originalName: meta.name,
        year: parseEpNum(meta.releaseInfo),
        type: native.type === 'movie' ? 'movie' : 'series',
        poster: meta.poster,
        background: meta.background || meta.poster,
        description: meta.description || '',
        genres: meta.genres,
        runtime: meta.runtime,
        videos: videos.length ? videos : undefined,
        nativeVideos
      };
    });
  }

  async streamsFromSlug(slug, type, season, episode) {
    const detail = await this.detail(slug);
    if (!detail) return [];

    const targetSeason = parseInt(season, 10) || 1;
    const targetEpisode = parseInt(episode, 10) || 1;
    let nativeVideoId = detail.nativeId;

    if (detail.type === 'series' && detail.nativeVideos.length) {
      let match = detail.nativeVideos.find((v, idx) => {
        const s = parseInt(v.season, 10) || 1;
        return s === targetSeason && episodeNumber(v, idx) === targetEpisode;
      });
      if (!match) match = detail.nativeVideos.find((v, idx) => episodeNumber(v, idx) === targetEpisode);
      if (!match && targetEpisode <= detail.nativeVideos.length) match = detail.nativeVideos[targetEpisode - 1];
      if (!match || !match.id) return [];
      nativeVideoId = String(match.id);
    }

    const reqType = detail.nativeType || detail.type;
    const data = await this.request(
      `${this.baseUrl}/stream/${reqType}/${encodeURIComponent(nativeVideoId)}.json`
    );
    return ((data && data.streams) || [])
      .filter((s) => s && s.url)
      .map((s) => {
        const label = `${s.name || ''} ${s.title || ''}`;
        const audio = detectAudio(label, 'Vietsub');
        const quality = qualityFromText(label, 'Auto');
        const mapped = {
          name: `K20\n${quality} · ${audio}`,
          title: s.title || (detail.type === 'series' ? `Tập ${targetEpisode}` : detail.name),
          url: s.url,
          behaviorHints: s.behaviorHints ? { ...s.behaviorHints } : { notWebReady: false },
          subtitles: Array.isArray(s.subtitles) ? s.subtitles : undefined
        };
        Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
        return mapped;
      });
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