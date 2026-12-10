'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText, slugify } = require('../utils');

function normalizeMovieItem(item, fallbackType = 'movie') {
  const episodesText = String(item.current_episode || item.episode_current || '');
  const isSeries =
    item.type === 'series' ||
    item.type === 'hoathinh' ||
    item.type === 'tvshows' ||
    (parseEpNum(item.total_episodes) > 1) ||
    /tập\s*\d+/i.test(episodesText);

  return {
    slug: item.slug,
    name: item.name,
    originalName: item.original_name || item.origin_name || item.name,
    year: parseEpNum(item.year || (item.category && item.category['3'] && item.category['3'].list && item.category['3'].list[0] && item.category['3'].list[0].name)),
    type: isSeries ? 'series' : fallbackType,
    poster: item.thumb_url || item.poster_url || '',
    background: item.poster_url || item.thumb_url || '',
    quality: item.quality || 'HD',
    lang: item.language || 'Vietsub',
    episodeCurrent: episodesText,
    description: item.description || item.content || ''
  };
}

class NguonCProvider extends BaseProvider {
  get baseUrl() {
    return String(this.cfg.apiUrl || 'https://phim.nguonc.com').replace(/\/+$/, '');
  }

  toMeta(item) {
    return {
      id: `${this.prefix}${item.slug}`,
      type: item.type,
      name: item.name,
      poster: item.poster,
      posterShape: 'poster',
      background: item.background || item.poster,
      description: item.description,
      releaseInfo: item.year ? String(item.year) : undefined,
      year: item.year || undefined
    };
  }

  async search(query) {
    if (!query) return [];
    const key = `nguonc:search:${slugify(query)}`;
    return (
      (await cached(key, 30 * 60 * 1000, async () => {
        const url = `${this.baseUrl}/api/films/search?keyword=${encodeURIComponent(query)}`;
        const data = await this.request(url);
        const items = (data && data.items) || [];
        return items.map((item) => normalizeMovieItem(item));
      })) || []
    );
  }

  async listCatalog(kind, extra = {}) {
    if (extra.search) {
      const results = await this.search(extra.search);
      return results
        .filter((item) => !kind || item.type === kind)
        .map((item) => this.toMeta(item));
    }

    const page = Math.floor((parseInt(extra.skip, 10) || 0) / 20) + 1;
    const categorySlug = kind === 'series' ? 'phim-bo' : 'phim-le';
    const url = `${this.baseUrl}/api/films/danh-sach/${categorySlug}?page=${page}`;
    const data = await this.request(url);
    const items = (data && data.items) || [];
    return items.map((item) => this.toMeta(normalizeMovieItem(item, kind)));
  }

  async detail(slug) {
    if (!slug) return null;
    return cached(`nguonc:detail:${slug}`, 60 * 60 * 1000, async () => {
      const url = `${this.baseUrl}/api/film/${encodeURIComponent(slug)}`;
      const data = await this.request(url);
      const movie = data && data.movie;
      if (!movie) return null;

      const servers = Array.isArray(movie.episodes) ? movie.episodes : [];
      const firstServerItems = (servers[0] && servers[0].items) || [];
      const isSeries = firstServerItems.length > 1 || /tập\s*\d+/i.test(String(movie.current_episode || ''));

      const videos = isSeries
        ? firstServerItems.map((ep, idx) => {
            const epNum = parseEpNum(ep.name) || idx + 1;
            return {
              id: `${this.prefix}${slug}:1:${epNum}`,
              title: ep.name ? `Tập ${ep.name}` : `Tập ${epNum}`,
              season: 1,
              episode: epNum
            };
          })
        : undefined;

      return {
        slug: movie.slug || slug,
        name: movie.name,
        originalName: movie.original_name || movie.name,
        year: parseEpNum(movie.year),
        type: isSeries ? 'series' : 'movie',
        quality: movie.quality || 'HD',
        lang: movie.language || 'Vietsub',
        poster: movie.thumb_url || movie.poster_url || '',
        background: movie.poster_url || movie.thumb_url || '',
        description: movie.description || '',
        servers,
        videos
      };
    });
  }

  async streamsFromSlug(slug, type, season, episode) {
    const detail = await this.detail(slug);
    if (!detail || !Array.isArray(detail.servers)) return [];

    const targetEp = parseInt(episode, 10) || 1;
    const streams = [];

    for (const server of detail.servers) {
      const serverName = server.server_name || 'NguonC';
      const audio = detectAudio(serverName, detail.lang || 'Vietsub');
      const items = Array.isArray(server.items) ? server.items : [];

      let targetItem = null;
      if (detail.type === 'movie' || items.length === 1) {
        targetItem = items[0];
      } else {
        targetItem =
          items.find((it, idx) => (parseEpNum(it.name) || idx + 1) === targetEp) ||
          items[targetEp - 1];
      }

      if (!targetItem) continue;
      const streamUrl = targetItem.m3u8 || targetItem.embed;
      if (!streamUrl) continue;

      const isDirectM3u8 = Boolean(targetItem.m3u8);
      const quality = qualityFromText(`${serverName} ${detail.quality}`, '1080p');

      const mapped = {
        name: `NguonC\n${quality} · ${audio}`,
        title: `${detail.name}${detail.type === 'series' ? ` • Tập ${targetEp}` : ''} (${serverName})`,
        url: streamUrl,
        behaviorHints: {
          notWebReady: !isDirectM3u8
        }
      };
      Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
      streams.push(mapped);
    }

    return streams;
  }
}

module.exports = { NguonCProvider };