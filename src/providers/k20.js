'use strict';

const BaseProvider = require('./base');
const { cached, detectAudio, parseEpNum, qualityFromText } = require('../utils');
const { CONFIG } = require('../config');
const { fetchHtmlWithFreeVnProxy } = require('../vn-proxy-fetcher');

const PRIMARY_AVS_ORIGIN = 'https://www.animevietsub.zone';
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
    .replace(/-i\d+-a\d+$/i, '')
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

function extractAvsSlugsFromText(text, fallbackType = 'series') {
  if (!text) return [];
  const items = [];
  const seen = new Set();

  const linkRegex = /<a\b[^>]*href=["'][^"']*\/phim\/([a-z0-9-]+-a\d+)\/?["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRegex.exec(text)) !== null) {
    const slug = match[1].toLowerCase();
    if (seen.has(slug)) continue;

    const fullTag = match[0];
    const innerHtml = match[2];
    const titleAttr = fullTag.match(/\btitle=["']([^"']+)["']/i);
    const titleClass = innerHtml.match(/<[^>]*class=["'][^"']*Title[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i);
    const headingTag = innerHtml.match(/<(?:h2|h3|strong|span)[^>]*>([\s\S]*?)<\/(?:h2|h3|strong|span)>/i);
    const altAttr = innerHtml.match(/\balt=["']([^"']+)["']/i);

    const rawTitle = decodeHtmlEntities(
      (titleAttr && titleAttr[1]) ||
      (titleClass && titleClass[1].replace(/<[^>]+>/g, '')) ||
      (headingTag && headingTag[1].replace(/<[^>]+>/g, '')) ||
      (altAttr && altAttr[1]) ||
      slugToTitle(slug)
    );

    if (!rawTitle || /^(xem phim|chi tiet|tap \d+)$/i.test(normalizeText(rawTitle))) continue;

    const posterMatch = innerHtml.match(/<img\b[^>]*\b(?:data-src|src)=["']([^"']+)["']/i);
    const poster = posterMatch ? posterMatch[1] : '';

    seen.add(slug);
    const romaji = slugToTitle(slug);
    items.push({
      nativeId: slug,
      slug: encodeNativeId(fallbackType, slug),
      type: fallbackType,
      name: rawTitle,
      originalName: romaji || rawTitle,
      _normName: normalizeText(rawTitle),
      _normSlug: normalizeText(romaji),
      year: 0,
      poster,
      background: poster,
      description: 'Nguồn: AnimeVietsub (K20 1080p)'
    });
  }

  const rawSlugRegex = /(?:animevietsub\.[a-z]+)?\/phim\/([a-z0-9-]+-a\d+)(?:\/|["'&?#\s<])/gi;
  while ((match = rawSlugRegex.exec(text)) !== null) {
    const slug = match[1].toLowerCase();
    if (seen.has(slug)) continue;
    seen.add(slug);
    const romaji = slugToTitle(slug);
    items.push({
      nativeId: slug,
      slug: encodeNativeId(fallbackType, slug),
      type: fallbackType,
      name: romaji.replace(/\b\w/g, (c) => c.toUpperCase()),
      originalName: romaji,
      _normName: normalizeText(romaji),
      _normSlug: normalizeText(romaji),
      year: 0,
      poster: '',
      background: '',
      description: 'Nguồn: AnimeVietsub (K20 1080p)'
    });
  }

  return items;
}

class K20Provider extends BaseProvider {
  get headers() {
    return {
      'User-Agent': CONFIG.userAgent,
      Accept: 'application/json, text/html, */*',
      'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
    };
  }

  get k20BaseUrl() {
    return String(this.cfg.apiUrl || K20_API_ORIGIN).replace(/\/+$/, '');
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

  async searchViaAvsAjax(query, type) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`${PRIMARY_AVS_ORIGIN}/ajax/suggest`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'User-Agent': CONFIG.userAgent,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: PRIMARY_AVS_ORIGIN,
          Referer: `${PRIMARY_AVS_ORIGIN}/`
        },
        body: new URLSearchParams({
          ajaxSearch: '1',
          keysearch: query
        }).toString()
      });
      clearTimeout(timer);

      if (res && res.ok) {
        const text = await res.text();
        const parsed = extractAvsSlugsFromText(text, type);
        if (parsed.length > 0) return parsed;
      }
    } catch (_) {}
    return [];
  }

  async getRomajiTitlesFromJikan(query) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(`https://api.jikan.moe/v4/anime?q=${encodeURIComponent(query)}&limit=5`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' }
      });
      clearTimeout(timer);

      if (res && res.ok) {
        const json = await res.json();
        const titles = [];
        for (const item of (json && json.data) || []) {
          if (item.title) titles.push(item.title);
          if (item.title_english) titles.push(item.title_english);
          for (const syn of item.title_synonyms || []) titles.push(syn);
        }
        return [...new Set(titles.filter(Boolean))];
      }
    } catch (_) {}
    return [];
  }

  async fetchSearchEngineHtml(url) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': CONFIG.userAgent,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7'
        }
      });
      clearTimeout(timer);
      if (res && res.ok) return await res.text();
    } catch (_) {}
    return '';
  }

  // Tra cứu song song trên cả DuckDuckGo & Bing để lấy slug dạng sousou-no-frieren-i2-a5073
  async searchSlugViaSearchEngine(queries, type) {
    for (const q of queries.slice(0, 2)) {
      const siteQuery = `site:animevietsub.zone/phim "${q}"`;
      const urls = [
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(siteQuery)}`,
        `https://www.bing.com/search?q=${encodeURIComponent(siteQuery)}`
      ];

      const htmlResults = await Promise.allSettled(urls.map((u) => this.fetchSearchEngineHtml(u)));
      for (const res of htmlResults) {
        if (res.status !== 'fulfilled' || !res.value) continue;
        const parsed = extractAvsSlugsFromText(res.value, type);
        if (parsed.length > 0) {
          console.log(
            `[AnimeVietsub] Tim thay ${parsed.length} slug cho "${q}":`,
            parsed.map((p) => p.nativeId).join(', ')
          );
          return parsed;
        }
      }
    }
    return [];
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
        else if (matchedTokens > 0 && matchedTokens / tokens.length >= 0.5) score += matchedTokens * 10;
      }
      if (score > 0) scored.push({ item, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.length > 0 ? scored.map((s) => s.item) : items;
  }

  async searchType(query, type = 'series') {
    const qClean = String(query || '').trim();
    if (!qClean) return [];

    return (
      (await cached(`avs:hybrid-search:${type}:${normalizeText(qClean)}`, 2 * 60 * 60 * 1000, async () => {
        const ajaxHits = await this.searchViaAvsAjax(qClean, type);
        if (ajaxHits.length > 0) return this.scoreAndFilter(ajaxHits, qClean);

        const jikanTitles = await this.getRomajiTitlesFromJikan(qClean);
        const searchTerms = [...new Set([qClean, ...jikanTitles])];

        const engineHits = await this.searchSlugViaSearchEngine(searchTerms, type);
        if (engineHits.length > 0) return this.scoreAndFilter(engineHits, jikanTitles[0] || qClean);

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

    for (const candidate of allHits.slice(0, 3)) {
      const streams = await this.streamsFromSlug(candidate.slug, mediaType, season, episode);
      if (streams.length) return streams;
    }
    return [];
  }

  async detail(slug) {
    const native = decodeNativeId(slug);
    if (!native) return null;

    return cached(`k20:detail:${native.type}:${native.slug}`, 60 * 60 * 1000, async () => {
      const k20Id = `animevietsub:${native.slug}`;
      const reqTypes = native.type === 'movie' ? ['movie', 'series'] : ['series', 'movie'];

      for (const reqType of reqTypes) {
        const data = await this.requestJson(
          `${this.k20BaseUrl}/meta/${reqType}/${encodeURIComponent(k20Id)}.json`
        );
        const meta = data && data.meta;
        if (!meta) continue;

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

        const prettyName =
          meta.name && meta.name !== native.slug
            ? meta.name
            : slugToTitle(native.slug).replace(/\b\w/g, (c) => c.toUpperCase());

        return {
          slug,
          nativeId: k20Id,
          nativeType: reqType,
          name: prettyName,
          originalName: slugToTitle(native.slug),
          year: parseEpNum(meta.releaseInfo),
          type: reqType === 'movie' ? 'movie' : 'series',
          poster: meta.poster,
          background: meta.background || meta.poster,
          description: meta.description || '',
          genres: meta.genres,
          runtime: meta.runtime,
          videos: videos.length ? videos : undefined,
          nativeVideos
        };
      }
      return null;
    });
  }

  async streamsFromSlug(slug, type, season, episode) {
    const native = decodeNativeId(slug);
    if (!native) return [];

    const k20BaseId = `animevietsub:${native.slug}`;
    const targetEpisode = parseInt(episode, 10) || 1;
    const epPadded = String(targetEpisode).padStart(2, '0');
    const displayTitle = slugToTitle(native.slug).replace(/\b\w/g, (c) => c.toUpperCase());

    // Xây dựng danh sách videoId theo đúng quy tắc của K20 (tap-01, tap-02...)
    const candidateVideoIds = [
      `${k20BaseId}:tap-${epPadded}`,
      ...(targetEpisode >= 100 ? [`${k20BaseId}:tap-${targetEpisode}`] : []),
      k20BaseId
    ];

    const reqTypes = type === 'movie' ? ['movie', 'series'] : ['series', 'movie'];

    for (const videoId of candidateVideoIds) {
      for (const reqType of reqTypes) {
        const data = await this.requestJson(
          `${this.k20BaseUrl}/stream/${reqType}/${encodeURIComponent(videoId)}.json`
        );
        const rawStreams = (data && data.streams) || [];
        if (rawStreams.length > 0) {
          return rawStreams
            .filter((s) => s && s.url)
            .map((s) => {
              const label = `${s.name || ''} ${s.title || ''}`;
              const audio = detectAudio(label, 'Vietsub');
              const quality = qualityFromText(label, '1080p');
              const mapped = {
                name: `AnimeVietsub\n${quality} · ${audio}`,
                title: s.title && s.title !== native.slug
                  ? s.title
                  : `${displayTitle} • Tập ${targetEpisode}`,
                url: s.url,
                behaviorHints: s.behaviorHints ? { ...s.behaviorHints } : { notWebReady: false },
                subtitles: Array.isArray(s.subtitles) ? s.subtitles : undefined
              };
              Object.defineProperty(mapped, '_providerId', { value: this.id, enumerable: false });
              return mapped;
            });
        }
      }
    }

    return [];
  }
}

module.exports = {
  K20Provider,
  encodeNativeId,
  decodeNativeId,
  episodeNumber
};