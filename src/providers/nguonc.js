'use strict';

const BaseProvider = require('./base');
const { getJson, getText, stripHtml, mapImageUrl, cached, detectAudio } = require('../utils');
const { fetchHtmlWithFreeVnProxy } = require('../vn-proxy-fetcher');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isSeriesItem(it) {
  return (
    parseInt(it.total_episodes, 10) > 1 ||
    (it.current_episode && !/full/i.test(String(it.current_episode)))
  );
}

function sanitizeImg(url) {
  return mapImageUrl(url, 'https://phim.nguonc.com');
}

function toMetaItem(it) {
  return {
    slug: it.slug,
    name: it.name,
    originalName: it.original_name,
    year: it.year,
    type: isSeriesItem(it) ? 'series' : 'movie',
    poster: sanitizeImg(it.poster_url || it.thumb_url),
    background: sanitizeImg(it.thumb_url || it.poster_url),
    quality: it.quality,
    lang: it.language,
    description: stripHtml(it.description)
  };
}

class NguoncProvider extends BaseProvider {
  async request(url, opts = {}) {
    let data = await getJson(url, { headers: this.headers, ...opts });
    if (data) return data;
    for (const fb of this.cfg.apiFallbacks || []) {
      if (!url.startsWith(this.cfg.apiUrl)) break;
      data = await getJson(url.replace(this.cfg.apiUrl, fb), { headers: this.headers, ...opts });
      if (data) return data;
    }
    return null;
  }

  toMeta(it) {
    return {
      id: `${this.prefix}${it.slug}`,
      type: it.type === 'series' ? 'series' : 'movie',
      name: it.name || it.originalName,
      poster: it.poster,
      posterShape: 'poster',
      background: it.background,
      releaseInfo: [it.quality, it.lang, it.year].filter(Boolean).join(' · ') || (it.year ? String(it.year) : undefined),
      year: it.year
    };
  }

  async search(q) {
    if (!q) return [];
    return cached(`nc:search:${q}`, 10 * 60 * 1000, async () => {
      const reqUrl = `${this.cfg.apiUrl}/films/search?keyword=${encodeURIComponent(q)}&page=1`;
      const data = await this.request(reqUrl);
      const items = (data && data.items) || [];
      console.log(`[NguonC] Search ${q} -> ${items.length} ket qua`);
      return items.map(toMetaItem);
    });
  }

  async listCatalog(kind, extra = {}) {
    const page = Math.max(1, Math.floor((parseInt(extra.skip, 10) || 0) / 10) + 1);
    if (extra.search) return (await this.search(extra.search)).map((i) => this.toMeta(i));
    let path = '/films/danh-sach/phim-le';
    if (kind === 'phim-bo') path = '/films/danh-sach/phim-bo';
    else if (kind === 'moi') path = '/films/phim-moi-cap-nhat';
    const data = await this.request(`${this.cfg.apiUrl}${path}?page=${page}`);
    const items = (data && data.items) || [];
    return items.map((i) => this.toMeta(toMetaItem(i)));
  }

  async detail(slug) {
    return cached(`nc:detail:${slug}`, 60 * 60 * 1000, async () => {
      const data = await this.request(`${this.cfg.apiUrl}/film/${encodeURIComponent(slug)}`);
      const m = data && (data.movie || data);
      if (!m || (!m.name && !m.slug)) return null;
      const servers = (m.episodes || []).map((s) => ({
        serverName: s.server_name || 'Vietsub',
        items: (s.items || s.server_data || []).map((e) => ({
          name: e.name,
          slug: e.slug,
          m3u8: e.m3u8 || null,
          embed: e.embed || null
        }))
      }));
      return {
        slug: m.slug || slug,
        name: m.name,
        originalName: m.original_name,
        year: m.year,
        type: isSeriesItem(m) ? 'series' : 'movie',
        quality: m.quality,
        lang: m.language,
        time: m.time,
        poster: sanitizeImg(m.poster_url || m.thumb_url),
        background: sanitizeImg(m.thumb_url || m.poster_url),
        description: stripHtml(m.description),
        cast: typeof m.casts === 'string' ? m.casts.split(',').map((s) => s.trim()) : undefined,
        director: typeof m.director === 'string' ? [m.director] : undefined,
        servers,
        videos: this.videosFromServers(servers, `${this.prefix}${m.slug || slug}`)
      };
    });
  }

  async extractStreamC(embedUrl) {
    if (!embedUrl) return null;
    if (embedUrl.includes('.m3u8')) {
      return { m3u8: embedUrl, referer: 'https://phim.nguonc.com/' };
    }

    return cached(`nc:embed:${embedUrl}`, 30 * 60 * 1000, async () => {
      try {
        const origin = new URL(embedUrl).origin;

        let html = await getText(embedUrl, {
          headers: {
            'User-Agent': UA,
            Referer: 'https://phim.nguonc.com/',
            Origin: 'https://phim.nguonc.com',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          },
          timeout: 3500
        });

        if (!html || /Just a moment|cf-browser-verification|403 Forbidden/i.test(html)) {
          console.log('[NguonC] Direct bi chan, chuyen sang proxy VN cho:', embedUrl);
          html = await fetchHtmlWithFreeVnProxy(embedUrl, 'https://phim.nguonc.com/');
        }

        if (!html) {
          console.warn('[NguonC] Khong tai duoc HTML embed ca qua proxy VN:', embedUrl);
          return null;
        }

        // 1) data-obf: base64 JSON chua { sUb, hD }
        const obf = html.match(/data-obf=["']([^"']+)["']/i);
        if (obf) {
          try {
            const decoded = JSON.parse(Buffer.from(obf[1], 'base64').toString('utf8'));
            if (decoded && decoded.sUb) {
              const subUrl = decoded.sUb.startsWith('http')
                ? decoded.sUb
                : `${origin}/${decoded.sUb.replace(/^\/+/, '')}`;
              console.log('[NguonC] Giai ma OK (data-obf):', subUrl);
              return { m3u8: subUrl, referer: `${origin}/` };
            }
          } catch (_) {}
        }

        // 2) Giai nen Dean Edwards neu co
        const code = html.includes('eval(function(p,a,c,k,e,d)') ? unpackDeanEdwards(html) : html;
        const cleanCode = code.split('\\/').join('/');

        // 3) Token sub dang eyJoIjoi...
        const subToken = cleanCode.match(/["'](eyJoIjoi[^"']+)["']/);
        if (subToken) {
          const m3u8Url = `${origin}/${subToken[1]}`;
          console.log('[NguonC] Giai ma OK (eyJoIjoi):', m3u8Url);
          return { m3u8: m3u8Url, referer: `${origin}/` };
        }

        // 4) Base64 trong atob(...)
        const atobMatches = [...cleanCode.matchAll(/atob\(\s*["']([A-Za-z0-9+/=]{20,})["']\s*\)/g)];
        for (const m of atobMatches) {
          try {
            const dec = Buffer.from(m[1], 'base64').toString('utf8');
            const m3u8InDec = dec.match(/(https?:\/\/[^"'\s)]+\.m3u8[^"'\s)]*)/i);
            if (m3u8InDec) {
              console.log('[NguonC] Giai ma OK (atob):', m3u8InDec[1]);
              return { m3u8: m3u8InDec[1], referer: `${origin}/` };
            }
          } catch (_) {}
        }

        // 5) Tim truc tiep link .m3u8
        const direct = cleanCode.match(/(https?:\/\/[^"'\s)]+\.m3u8[^"'\s)]*)/i);
        if (direct) {
          console.log('[NguonC] Giai ma OK (direct):', direct[1]);
          return { m3u8: direct[1], referer: `${origin}/` };
        }

        // 6) Tim link nguon video trong cau hinh player
        const playerFile = cleanCode.match(
          /["']?(?:file|source|src|hlsUrl)["']?\s*:\s*["'](https?:\/\/[^"'\s]+(?:m3u8|playlist|master|hls)[^"'\s]*)["']/i
        );
        if (playerFile) {
          console.log('[NguonC] Giai ma OK (player):', playerFile[1]);
          return { m3u8: playerFile[1], referer: `${origin}/` };
        }

        console.warn('[NguonC] Da tai duoc HTML nhung chua khop mau m3u8:', embedUrl);
      } catch (err) {
        console.warn('[NguonC] Loi giai ma embed:', embedUrl, err.message);
      }
      return null;
    });
  }

  async extractStreamItem(ep) {
    console.log('[NguonC] Tap:', ep.name, '| m3u8:', ep.m3u8 || 'null', '| embed:', ep.embed || 'null');
    if (ep.m3u8) {
      return {
        url: ep.m3u8,
        headers: { 'User-Agent': UA, Referer: 'https://phim.nguonc.com/' }
      };
    }
    if (ep.embed) {
      const extracted = await this.extractStreamC(ep.embed);
      if (extracted && extracted.m3u8) {
        return {
          url: extracted.m3u8,
          headers: {
            'User-Agent': UA,
            Referer: extracted.referer,
            Origin: new URL(extracted.referer).origin
          }
        };
      }
    }
    return null;
  }

  async streamsFromDetail(d, { season, episode }) {
    const isMovie = d.type !== 'series';
    const epNum = isMovie ? null : parseInt(episode, 10) || 1;
    const streams = [];
    for (const server of d.servers || []) {
      const ep = this.pickEpisode(server.items, epNum, isMovie);
      if (!ep) continue;
      const src = await this.extractStreamItem(ep);
      if (!src || !src.url) continue;
      const audio = detectAudio(server.serverName, detectAudio(d.lang, 'Vietsub'));
      streams.push(
        this.makeStream({
          movieName: d.name,
          epLabel: isMovie ? ep.name || 'Full' : `Tập ${epNum}`,
          audio,
          quality: d.quality,
          url: src.url,
          headers: src.headers || { 'User-Agent': UA, Referer: this.cfg.referer }
        })
      );
    }
    return streams;
  }

  async streamsFromSlug(slug, type, season, episode) {
    const d = await this.detail(slug);
    if (!d) return [];
    return this.streamsFromDetail(d, { season, episode });
  }
}

function unpackDeanEdwards(packed) {
  const m = packed.match(
    /eval\(function\(p,a,c,k,e,d\)[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\.split\('\|'\)/
  );
  if (!m) return packed;
  let [, p, a, c, k] = m;
  a = parseInt(a, 10);
  c = parseInt(c, 10);
  const keys = k.split('|');
  const e = (cVal) =>
    (cVal < a ? '' : e(Math.floor(cVal / a))) +
    ((cVal = cVal % a) > 35 ? String.fromCharCode(cVal + 29) : cVal.toString(36));
  while (c--) {
    if (keys[c]) p = p.replace(new RegExp('\\b' + e(c) + '\\b', 'g'), keys[c]);
  }
  return p;
}

module.exports = { NguoncProvider };