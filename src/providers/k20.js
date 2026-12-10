'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText } = require('../utils');
const { CONFIG } = require('../config');
const { fetchHtmlWithFreeVnProxy } = require('../vn-proxy-fetcher');

const ANIMEVIETSUB_SHORTLINK = 'https://bit.ly/animevietsubtv';
const FALLBACK_ORIGIN = 'https://animevietsub.nl';

function encodeNativeId(type, slug) {
  return Buffer.from(JSON.stringify({ type, slug }), 'utf8').toString('base64url');
}

function decodeNativeId(value) {
  try {
    const decoded = JSON.parse(Buffer.from(String(value || ''), 'base64url').toString('utf8'));
    if (!decoded || !decoded.slug) return null;
    return {
      type: decoded.type === 'movie' ? 'movie' : 'series',
      slug: String(decoded.slug)
    };
  } catch {
    return null;
  }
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

// Bóc danh sách phim từ HTML AnimeVietsub
function parseAnimeListHtml(html, origin, fallbackType = 'series') {
  if (!html) return [];
  const items = [];
  const seen = new Set();

  const cardRegex = /<a\b[^>]*href=["'](?:https?:\/\/[^"']+)?\/phim\/([a-z0-9-]+-a\d+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;

  while ((match = cardRegex.exec(html)) !== null) {
    const slug = match[1];
    if (seen.has(slug)) continue;

    const fullTag = match[0];
    const innerHtml = match[2];

    const titleAttr = fullTag.match(/\btitle=["']([^"']+)["']/i);
    const h2Match = innerHtml.match(/<(?:h2|h3|strong|span)[^>]*class=["'][^"']*Title[^"']*["'][^>]*>([\s\S]*?)<\/(?:h2|h3|strong|span)>/i)
      || innerHtml.match(/<(?:h2|h3|strong)[^>]*>([\s\S]*?)<\/(?:h2|h3|strong)>/i);
    const altAttr = innerHtml.match(/\balt=["']([^"']+)["']/i);

    const rawTitle = decodeHtmlEntities(
      (titleAttr && titleAttr[1]) ||
      (h2Match && h2Match[1].replace(/<[^>]+>/g, '')) ||
      (altAttr && altAttr[1]) ||
      slugToTitle(slug)
    );

    if (!rawTitle || /^(xem phim|chi tiet|tap \d+)$/i.test(normalizeText(rawTitle))) continue;

    const posterMatch = innerHtml.match(/<img\b[^>]*\b(?:data-src|src)=["']([^"']+)["']/i);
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
      _normName: normalizeText(rawTitle),
      _normSlug: normalizeText(romajiFromSlug),
      year,
      poster,
      background: poster,
      description: 'Nguồn: AnimeVietsub Direct'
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

  // Tự động lấy tên miền mới nhất từ bit.ly/animevietsubtv (cache 6 tiếng)
  async getActiveOrigin() {
    return (
      (await cached('avs:active-origin', 6 * 60 * 60 * 1000, async () => {
        try {
          const res = await fetch(ANIMEVIETSUB_SHORTLINK, {
            method: 'GET',
            redirect: 'follow',
            headers: { 'User-Agent': CONFIG.userAgent }
          });
          if (res && res.url && !res.url.includes('bit.ly')) {
            const origin = new URL(res.url).origin;
            console.log('[AnimeVietsub] Da giai ma domain moi nhat:', origin);
            return origin;
          }
        } catch (err) {
          console.warn('[AnimeVietsub] Loi giai ma bit.ly:', err.message);
        }
        return this.cfg.referer ? String(this.cfg.referer).replace(/\/+$/, '') : FALLBACK_ORIGIN;
      })) || FALLBACK_ORIGIN
    );
  }

  // Tải HTML trực tiếp trước, nếu bị chặn mới fallback sang proxy VN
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
          Referer: referer || url
        }
      });
      clearTimeout(timer);

      if (res && res.ok) {
        const text = await res.text();
        if (text && text.length > 500 && !/Just a moment|cf-browser-verification/i.test(text)) {
          return text;
        }
      }
    } catch (_) {}

    // Fallback sang proxy VN nếu IP Render bị chặn
    try {
      return await fetchHtmlWithFreeVnProxy(url, referer || url);
    } catch (_) {
      return '';
    }
  }

  // Gửi POST lấy link stream trực tiếp từ API nội bộ của AnimeVietsub (/ajax/player)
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
    } catch (err) {
      console.warn('[AnimeVietsub] Loi gọi ajax/player:', err.message);
    }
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
    if (!tokens.length) return items;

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
      (await cached(`avs:direct-search:${type}:${normalizeText(qClean)}`, 60 * 60 * 1000, async () => {
        const origin = await this.getActiveOrigin();
        const slugQuery = encodeURIComponent(qClean).replace(/%20/g, '+');
        const urls = [
          `${origin}/tim-kiem/${slugQuery}/`,
          `${origin}/?s=${slugQuery}`
        ];

        for (const url of urls) {
          const html = await this.fetchPageHtml(url, `${origin}/`);
          const parsed = parseAnimeListHtml(html, origin, type);
          if (parsed.length > 0) {
            console.log(`[AnimeVietsub] Tim thay ${parsed.length} ket qua cho "${qClean}"`);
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
    return parseAnimeListHtml(html, origin, type).map((item) => this.toMeta(item));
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

      // Bóc danh sách tập phim (<a ... data-id="..." ...>01</a>)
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
    const detail = await this.detail(slug);
    if (!detail) return [];

    const origin = await this.getActiveOrigin();
    const targetEp = parseInt(episode, 10) || 1;
    const epObj =
      (detail.nativeEpisodes || []).find((e) => e.episode === targetEp) ||
      (detail.nativeEpisodes || [])[targetEp - 1] ||
      (detail.nativeEpisodes || [])[0];

    if (!epObj || !epObj.epId) return [];

    // Lấy danh sách server phát của tập phim từ /ajax/episode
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