'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText } = require('../utils');
const { CONFIG } = require('../config');
const { fetchHtmlWithFreeVnProxy } = require('../vn-proxy-fetcher');

const PRIMARY_AVS_ORIGIN = 'https://www.animevietsub.zone';
const ANIMEVIETSUB_SHORTLINK = 'https://bit.ly/animevietsubtv';
const K20_API_ORIGIN = 'https://anime.k-20.xyz';

function encodeNativeId(type, slug) {
  return Buffer.from(JSON.stringify({ type, slug }), 'utf8').toString('base64url');
}

function decodeNativeId(value) {
  try {
    const decoded = JSON.parse(Buffer.from(String(value || ''), 'base64url').toString('utf8'));
    if (!decoded || !decoded.slug) return null;
    return {
      type: decoded.type === 'movie' ? 'movie' : 'series',
      slug: String(decoded.slug).replace(/^animevietsub:/i, '')
    };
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

function slugToTitle(slug) {
  return String(slug || '')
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

// Bóc toàn bộ thẻ phim trên trang HTML của animevietsub.zone
function parseAnimeListHtml(html, origin, fallbackType = 'series') {
  if (!html) return [];
  const items = [];
  const seen = new Set();

  // Bắt mọi link dạng /phim/<slug>-a<id>/ hoặc /phim/<slug>/
  const linkRegex = /<a\b[^>]*href=["'](?:https?:\/\/[^"']+)?\/phim\/([a-z0-9-]+?)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = linkRegex.exec(html)) !== null) {
    const slug = match[1];
    if (!slug || seen.has(slug) || slug === 'xem-phim') continue;

    const fullTag = match[0];
    const innerHtml = match[2];

    // Trích xuất tiêu đề từ title attribute, thẻ H2/H3/Title hoặc alt ảnh
    const titleAttr = fullTag.match(/\btitle=["']([^"']+)["']/i);
    const titleClass = innerHtml.match(/<[^>]*class=["'][^"']*Title[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
    const headingTag = innerHtml.match(/<(?:h2|h3|strong)[^>]*>([\s\S]*?)<\/(?:h2|h3|strong)>/i);
    const altAttr = innerHtml.match(/\balt=["']([^"']+)["']/i);

    const rawTitle = decodeHtmlEntities(
      (titleAttr && titleAttr[1]) ||
      (titleClass && titleClass[1].replace(/<[^>]+>/g, '')) ||
      (headingTag && headingTag[1].replace(/<[^>]+>/g, '')) ||
      (altAttr && altAttr[1]) ||
      slugToTitle(slug)
    );

    const normTitle = normalizeText(rawTitle);
    if (!rawTitle || /^(xem phim|chi tiet|tap \d+|trailer|thong tin)$/i.test(normTitle)) continue;

    const posterMatch = innerHtml.match(/<img\b[^>]*\b(?:data-src|data-lazy-src|src)=["']([^"']+)["']/i);
    let poster = posterMatch ? posterMatch[1] : '';
    if (poster && poster.startsWith('//')) poster = `https:${poster}`;
    else if (poster && poster.startsWith('/')) poster = `${origin}${poster}`;

    const yearMatch = innerHtml.match(/\b(20\d{2}|19\d{2})\b/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : 0;

    seen.add(slug);
    const romajiFromSlug = slugToTitle(slug);

    items.push({
      nativeId: slug,
      slug: encodeNativeId(fallbackType, slug),
      type: fallbackType,
      name: rawTitle,
      originalName: romajiFromSlug || rawTitle,
      _normName: normTitle,
      _normSlug: normalizeText(romajiFromSlug),
      year,
      poster,
      background: poster,
      description: 'Nguồn: AnimeVietsub (.zone)'
    });
  }

  return items;
}

class K20Provider extends BaseProvider {
  get headers() {
    return {
      'User-Agent': CONFIG.userAgent,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
    };
  }

  get k20BaseUrl() {
    return String(this.cfg.apiUrl || K20_API_ORIGIN).replace(/\/+$/, '');
  }

  // Ưu tiên dùng https://www.animevietsub.zone, chỉ kiểm tra bit.ly khi cần dự phòng
  async getActiveOrigin() {
    return (
      (await cached('avs:active-origin', 6 * 60 * 60 * 1000, async () => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          const res = await fetch(PRIMARY_AVS_ORIGIN, {
            method: 'HEAD',
            redirect: 'follow',
            signal: controller.signal,
            headers: { 'User-Agent': CONFIG.userAgent }
          });
          clearTimeout(timer);
          if (res && res.url && res.ok) {
            return new URL(res.url).origin;
          }
        } catch (_) {}

        try {
          const res = await fetch(ANIMEVIETSUB_SHORTLINK, {
            method: 'GET',
            redirect: 'follow',
            headers: { 'User-Agent': CONFIG.userAgent }
          });
          if (res && res.url && !res.url.includes('bit.ly')) {
            return new URL(res.url).origin;
          }
        } catch (_) {}

        return PRIMARY_AVS_ORIGIN;
      })) || PRIMARY_AVS_ORIGIN
    );
  }

  // Tải HTML từ animevietsub.zone (thử trực tiếp trước, nếu bị chặn chuyển qua proxy VN)
  async fetchPageHtml(url, referer) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          ...this.headers,
          Referer: referer || `${PRIMARY_AVS_ORIGIN}/`
        }
      });
      clearTimeout(timer);

      if (res && res.ok) {
        const text = await res.text();
        if (text && text.length > 500 && !/Just a moment|cf-browser-verification|Attention Required/i.test(text)) {
          return text;
        }
      }
    } catch (_) {}

    try {
      const viaProxy = await fetchHtmlWithFreeVnProxy(url, referer || `${PRIMARY_AVS_ORIGIN}/`);
      if (viaProxy && viaProxy.length > 500) return viaProxy;
    } catch (_) {}

    return '';
  }

  async requestJson(url, opts = {}) {
    const direct = await this.request(url, opts);
    if (direct && (!Array.isArray(direct.metas) || direct.metas.length > 0)) {
      return direct;
    }
    try {
      const raw = await fetchHtmlWithFreeVnProxy(url, this.k20BaseUrl);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (_) {}
    return direct || null;
  }

  async fetchAjaxPlayer(origin, linkId, epId, referer) {
    const endpoint = `${origin}/ajax/player?v=2019a`;
    const body = new URLSearchParams({
      link: String(linkId),
      id: String(epId)
    }).toString();

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'User-Agent': CONFIG.userAgent,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: origin,
          Referer: referer
        },
        body
      });
      clearTimeout(timer);

      if (res && res.ok) {
        const json = await res.json();
        if (json && json.link) return json;
      }
    } catch (_) {}
    return null;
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
      releaseInfo: item.year ? String(item.year) : undefined,
      year: item.year || undefined
    };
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

  async searchType(query, type = 'series') {
    const qClean = String(query || '').trim();
    if (!qClean) return [];

    return (
      (await cached(`avs:zone-search:${type}:${normalizeText(qClean)}`, 60 * 60 * 1000, async () => {
        const origin = await this.getActiveOrigin();
        const plusQuery = encodeURIComponent(qClean).replace(/%20/g, '+');
        const dashQuery = normalizeText(qClean).replace(/\s+/g, '-');

        const urls = [
          `${origin}/tim-kiem/${plusQuery}/`,
          `${origin}/tim-kiem/${dashQuery}/`,
          `${origin}/?s=${plusQuery}`
        ];

        for (const url of urls) {
          const html = await this.fetchPageHtml(url, `${origin}/`);
          const parsed = parseAnimeListHtml(html, origin, type);
          if (parsed.length > 0) {
            console.log(`[AnimeVietsub] Tim thay ${parsed.length} ket qua tren ${origin} cho "${qClean}"`);
            const filtered = this.scoreAndFilter(parsed, qClean);
            return filtered.length > 0 ? filtered : parsed;
          }
        }
        return [];
      })) || []
    );
  }

  async search(query) {
    if (!query) return [];
    return this.searchType(query, 'series');
  }

  async listCatalog(kind, extra = {}) {
    const type = kind === 'series' ? 'series' : 'movie';
    if (extra.search) {
      return (await this.searchType(extra.search, type)).map((item) => this.toMeta(item));
    }

    const origin = await this.getActiveOrigin();
    const page = Math.floor((parseInt(extra.skip, 10) || 0) / 30) + 1;
    const path = type === 'movie' ? '/anime-le/' : '/anime-bo/';
    const url = page > 1 ? `${origin}${path}trang-${page}.html` : `${origin}${path}`;

    const html = await this.fetchPageHtml(url, `${origin}/`);
    const items = parseAnimeListHtml(html, origin, type);
    if (items.length > 0) return items.map((item) => this.toMeta(item));

    // Dự phòng nếu trang danh mục HTML bị chặn -> lấy danh sách từ K20 API
    const k20Cat = type === 'movie' ? 'animevietsub-movie' : 'animevietsub-series';
    const data = await this.requestJson(`${this.k20BaseUrl}/catalog/${type}/${k20Cat}.json`);
    return ((data && data.metas) || []).map((m) => {
      const cleanSlug = String(m.id || '').replace(/^animevietsub:/i, '');
      return this.toMeta({
        slug: encodeNativeId(type, cleanSlug),
        type,
        name: m.name,
        poster: m.poster,
        background: m.background || m.poster,
        description: m.description || '',
        year: parseEpNum(m.releaseInfo)
      });
    });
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
      console.log('[AnimeVietsub] Khong tim thay:', queries.join(' | '));
      return [];
    }

    for (const candidate of allHits.slice(0, 2)) {
      const streams = await this.streamsFromSlug(candidate.slug, mediaType, season, episode);
      if (streams.length) return streams;
    }
    return [];
  }

  // Bóc luồng trực tiếp qua K20 API bằng slug chuẩn lấy được từ animevietsub.zone
  async streamsFromK20Api(nativeSlug, type, season, episode) {
    const k20Id = `animevietsub:${nativeSlug}`;
    const reqTypes = type === 'movie' ? ['movie', 'series'] : ['series', 'movie'];

    for (const reqType of reqTypes) {
      const metaData = await this.requestJson(
        `${this.k20BaseUrl}/meta/${reqType}/${encodeURIComponent(k20Id)}.json`
      );
      const meta = metaData && metaData.meta;
      if (!meta) continue;

      const videos = Array.isArray(meta.videos) ? meta.videos : [];
      const targetSeason = parseInt(season, 10) || 1;
      const targetEpisode = parseInt(episode, 10) || 1;

      let videoId = k20Id;
      if (videos.length > 0) {
        let match = videos.find((v, idx) => {
          const s = parseInt(v.season, 10) || 1;
          return s === targetSeason && episodeNumber(v, idx) === targetEpisode;
        });
        if (!match) match = videos.find((v, idx) => episodeNumber(v, idx) === targetEpisode);
        if (!match && targetEpisode <= videos.length) match = videos[targetEpisode - 1];
        if (!match || !match.id) continue;
        videoId = String(match.id);
      }

      const streamData = await this.requestJson(
        `${this.k20BaseUrl}/stream/${reqType}/${encodeURIComponent(videoId)}.json`
      );
      const rawStreams = (streamData && streamData.streams) || [];
      if (rawStreams.length > 0) {
        return rawStreams
          .filter((s) => s && s.url)
          .map((s) => {
            const label = `${s.name || ''} ${s.title || ''}`;
            const audio = detectAudio(label, 'Vietsub');
            const quality = qualityFromText(label, '1080p');
            const mapped = {
              name: `AnimeVietsub\n${quality} · ${audio}`,
              title: s.title || `${meta.name} • Tập ${targetEpisode}`,
              url: s.url,
              behaviorHints: s.behaviorHints ? { ...s.behaviorHints } : { notWebReady: false },
              subtitles: Array.isArray(s.subtitles) ? s.subtitles : undefined
            };
            Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
            return mapped;
          });
      }
    }
    return [];
  }

  async detail(slug) {
    const native = decodeNativeId(slug);
    if (!native) return null;

    return cached(`avs:detail:${native.slug}`, 60 * 60 * 1000, async () => {
      const origin = await this.getActiveOrigin();
      const watchUrl = `${origin}/phim/${native.slug}/xem-phim.html`;
      const html = await this.fetchPageHtml(watchUrl, `${origin}/phim/${native.slug}/`);
      if (!html) return null;

      const titleMatch = html.match(/<h1[^>]*class=["'][^"']*Title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i)
        || html.match(/<title>([\s\S]*?)<\/title>/i);
      const name = decodeHtmlEntities(
        (titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '') : slugToTitle(native.slug))
          .replace(/^Xem phim\s+/i, '')
          .replace(/\s*-\s*AnimeVietsub.*$/i, '')
      );

      const episodes = [];
      const seenEp = new Set();
      const epRegex = /<a\b[^>]*\bdata-id=["'](\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let m;
      while ((m = epRegex.exec(html)) !== null) {
        const epId = m[1];
        const epLabel = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ''));
        const epNum = parseEpNum(epLabel) || episodes.length + 1;
        if (seenEp.has(`${epNum}:${epId}`)) continue;
        seenEp.add(`${epNum}:${epId}`);
        episodes.push({
          id: `${this.prefix}${slug}:1:${epNum}`,
          epId,
          title: `Tập ${epLabel || epNum}`,
          season: 1,
          episode: epNum
        });
      }

      return {
        slug,
        nativeSlug: native.slug,
        watchUrl,
        name,
        originalName: slugToTitle(native.slug),
        type: episodes.length > 1 ? 'series' : native.type,
        videos: episodes.length ? episodes : undefined,
        nativeEpisodes: episodes
      };
    });
  }

  async streamsFromSlug(slug, type, season, episode) {
    const native = decodeNativeId(slug);
    if (!native) return [];

    // 1. Ưu tiên bóc luồng 1080p FHD siêu tốc qua K20 bằng slug chuẩn từ animevietsub.zone
    const k20Streams = await this.streamsFromK20Api(native.slug, type, season, episode);
    if (k20Streams.length > 0) return k20Streams;

    // 2. Fallback: Gọi trực tiếp /ajax/player trên www.animevietsub.zone
    const detail = await this.detail(slug);
    if (!detail) return [];

    const origin = await this.getActiveOrigin();
    const targetEp = parseInt(episode, 10) || 1;
    const epObj =
      (detail.nativeEpisodes || []).find((e) => e.episode === targetEp) ||
      (detail.nativeEpisodes || [])[targetEp - 1] ||
      (detail.nativeEpisodes || [])[0];

    if (!epObj || !epObj.epId) return [];

    const epPageUrl = `${origin}/phim/${detail.nativeSlug}/tap-${String(targetEp).padStart(2, '0')}-${epObj.epId}.html`;
    const epHtml = await this.fetchPageHtml(epPageUrl, detail.watchUrl);

    const servers = [];
    const srvRegex = /<a\b[^>]*\bdata-id=["'](\d+)["'][^>]*\bdata-link=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let sm;
    while ((sm = srvRegex.exec(epHtml || '')) !== null) {
      servers.push({
        id: sm[1],
        link: sm[2],
        label: decodeHtmlEntities(sm[3].replace(/<[^>]+>/g, '')) || 'Server'
      });
    }

    const streams = [];
    for (const srv of servers.slice(0, 4)) {
      const playerData = await this.fetchAjaxPlayer(origin, srv.link, srv.id, epPageUrl);
      if (!playerData || !playerData.link) continue;

      const linkList = Array.isArray(playerData.link) ? playerData.link : [{ file: playerData.link, label: '1080p' }];
      for (const item of linkList) {
        const fileUrl = typeof item === 'string' ? item : item && (item.file || item.url);
        if (!fileUrl || !/^https?:\/\//i.test(fileUrl)) continue;

        const quality = qualityFromText(item.label || srv.label, '1080p');
        const audio = detectAudio(`${srv.label} ${detail.name}`, 'Vietsub');
        const mapped = {
          name: `AnimeVietsub\n${quality} · ${audio}`,
          title: `🎬 [${quality}] ${detail.name} • Tập ${targetEp} (${srv.label})`,
          url: fileUrl,
          behaviorHints: {
            notWebReady: false,
            proxyHeaders: {
              request: {
                Referer: `${origin}/`,
                'User-Agent': CONFIG.userAgent
              }
            }
          }
        };
        Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
        streams.push(mapped);
      }
    }

    return streams;
  }
}

module.exports = {
  K20Provider,
  encodeNativeId,
  decodeNativeId
};