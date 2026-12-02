'use strict';

const express = require('express');
const { Readable } = require('node:stream');
const { CONFIG } = require('./config');
const { fetchM3u8WithFreeVnProxy } = require('./vn-proxy-fetcher');

const router = express.Router();

// Lưu lại bản M3U8 gần nhất để kiểm tra trực tiếp
let lastDebugM3u8 = {
  time: null,
  url: '',
  raw: '',
  cleaned: '',
  report: ''
};

function b64e(s) {
  return Buffer.from(String(s == null ? '' : s)).toString('base64url');
}

function b64d(s) {
  try {
    return Buffer.from(String(s || ''), 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

function getBaseUrl(req) {
  if (process.env.PROXY_URL) return process.env.PROXY_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${CONFIG.port}`;
  return `${proto}://${host}`;
}

function upstreamHeaders(ref, origin, range) {
  const h = { 'User-Agent': CONFIG.userAgent, Accept: '*/*' };
  if (ref) h.Referer = ref;
  if (origin) h.Origin = origin;
  if (range) h.Range = range;
  return h;
}

function proxify(base, target, ref, origin, isManifest, useVnProxy = false) {
  const vnParam = useVnProxy && isManifest ? '&vn=1' : '';
  return `${base}/hls/${isManifest ? 'manifest.m3u8' : 'seg'}?url=${b64e(target)}&ref=${b64e(ref)}&origin=${b64e(origin)}${vnParam}`;
}

function resolveUrl(base, u) {
  try {
    return new URL(u, base).href;
  } catch {
    return null;
  }
}

// Endpoint xem trực tiếp M3U8 thô và báo cáo cắt quảng cáo
router.get('/hls/debug', (req, res) => {
  if (!lastDebugM3u8.raw) {
    return res.type('text/plain; charset=utf-8').send('Chưa có dữ liệu M3U8 nào được tải. Hãy mở một tập phim KKPhim trên Nuvio trước rồi tải lại trang này.');
  }
  const output = [
    `=== THỜI GIAN: ${lastDebugM3u8.time} ===`,
    `=== URL: ${lastDebugM3u8.url} ===`,
    '',
    '=== BÁO CÁO PHÂN TÍCH ===',
    lastDebugM3u8.report,
    '',
    '=== NỘI DUNG M3U8 GỐC (RAW) ===',
    lastDebugM3u8.raw
  ].join('\n');
  res.type('text/plain; charset=utf-8').send(output);
});

function stripAdsFromM3u8(text, playlistUrl) {
  const lines = text.split(/\r?\n/);
  const headerLines = [];
  const segments = [];
  let pendingTags = [];
  let currentExtinf = null;
  let currentDur = 0;
  let sawDiscontinuity = false;
  let inHeader = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line === '#EXT-X-ENDLIST') continue;

    if (line === '#EXT-X-DISCONTINUITY') {
      inHeader = false;
      sawDiscontinuity = true;
      continue;
    }

    if (inHeader && !line.startsWith('#EXTINF:')) {
      headerLines.push(line);
      continue;
    }

    inHeader = false;

    if (line.startsWith('#EXTINF:')) {
      currentExtinf = line;
      currentDur = parseFloat(line.replace('#EXTINF:', '').split(',')[0]) || 0;
    } else if (line.startsWith('#')) {
      pendingTags.push(line);
    } else {
      const absUrl = resolveUrl(playlistUrl, line) || line;
      const cleanU = absUrl.split('?')[0];
      const filename = cleanU.substring(cleanU.lastIndexOf('/') + 1);
      const isHash8 = /^[a-zA-Z0-9]{8}\.ts$/i.test(filename);

      segments.push({
        index: segments.length,
        url: absUrl,
        rawLine: line,
        filename,
        isHash8,
        dur: currentDur,
        extinf: currentExtinf,
        tags: pendingTags,
        afterDiscontinuity: sawDiscontinuity
      });

      pendingTags = [];
      currentExtinf = null;
      currentDur = 0;
      sawDiscontinuity = false;
    }
  }

  // Nếu là Master Playlist (chứa #EXT-X-STREAM-INF) thì không lọc
  if (!segments.length) return text;

  const debugLines = [`Tổng số segments: ${segments.length}`];
  segments.forEach((s, idx) => {
    if (s.afterDiscontinuity) {
      debugLines.push(`\n--- Tìm thấy #EXT-X-DISCONTINUITY tại segment #${idx} ---`);
      const from = Math.max(0, idx - 3);
      const to = Math.min(segments.length - 1, idx + 18);
      for (let j = from; j <= to; j++) {
        const item = segments[j];
        const mark = j === idx ? '>>> [DISCONTINUITY]' : '   ';
        debugLines.push(`${mark} #${item.index} | dur=${item.dur}s | file=${item.rawLine}`);
      }
    }
  });

  // Tìm thời lượng segment phổ biến nhất của phim chính
  const durCounts = {};
  for (const seg of segments) {
    const k = seg.dur.toFixed(1);
    durCounts[k] = (durCounts[k] || 0) + 1;
  }
  let mainDur = 0;
  let maxDurCount = -1;
  for (const [k, v] of Object.entries(durCounts)) {
    if (v > maxDurCount) {
      maxDurCount = v;
      mainDur = parseFloat(k);
    }
  }
  debugLines.push(`\nmainDur phổ biến nhất: ${mainDur}s (${maxDurCount}/${segments.length} segments)`);

  const isAd = new Array(segments.length).fill(false);

  for (let d = 0; d < segments.length; d++) {
    if (!segments[d].afterDiscontinuity || d === 0) continue;

    let nextDisIdx = -1;
    for (let nx = d + 1; nx < segments.length; nx++) {
      if (segments[nx].afterDiscontinuity) {
        nextDisIdx = nx;
        break;
      }
    }

    if (nextDisIdx !== -1) {
      let blockDur = 0;
      for (let k = d; k < nextDisIdx; k++) blockDur += segments[k].dur;
      if (blockDur > 0 && blockDur <= 45) {
        for (let k = d; k < nextDisIdx; k++) isAd[k] = true;
        segments[nextDisIdx].keepDiscontinuity = true;
        continue;
      }
    }

    let accDur = 0;
    const prevIsHash8 = segments[d - 1].isHash8;
    const limit = Math.min(segments.length, d + 15);

    for (let m = d; m < limit; m++) {
      if (m > d && segments[m].afterDiscontinuity) break;
      accDur += segments[m].dur;
      if (accDur > 35) break;

      const s = segments[m];
      const durDiff = Math.abs(s.dur - mainDur) > 0.25;
      const hashDiff = s.isHash8 !== prevIsHash8;
      const adKeyword = /(ads|ad|quangcao|promo|banner|adjump|preroll|midroll)/i.test(s.url);

      if (durDiff || hashDiff || adKeyword) {
        isAd[m] = true;
      } else {
        s.keepDiscontinuity = true;
        break;
      }
    }
  }

  const cleanLines = [...headerLines];
  let kept = 0;
  let removed = 0;

  for (let r = 0; r < segments.length; r++) {
    const segItem = segments[r];
    if (isAd[r]) {
      removed++;
      continue;
    }
    if (segItem.keepDiscontinuity) {
      cleanLines.push('#EXT-X-DISCONTINUITY');
    }
    if (segItem.tags.length > 0) cleanLines.push(...segItem.tags);
    if (segItem.extinf) cleanLines.push(segItem.extinf);
    cleanLines.push(segItem.url);
    kept++;
  }

  debugLines.push(`Kết quả lọc: Giữ ${kept} segments, Cắt ${removed} segments.`);
  const reportText = debugLines.join('\n');
  console.log('[KKPhim-Debug]\n' + reportText);

  lastDebugM3u8 = {
    time: new Date().toISOString(),
    url: playlistUrl,
    raw: text,
    cleaned: cleanLines.join('\n'),
    report: reportText
  };

  if (kept === 0) return text;
  cleanLines.push('#EXT-X-ENDLIST');
  return cleanLines.join('\n');
}

function rewriteM3u8(text, targetUrl, ref, origin, base, directTsMode = false) {
  const processedText = directTsMode ? stripAdsFromM3u8(text, targetUrl) : text;

  return processedText
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) => {
          const abs = resolveUrl(targetUrl, uri);
          if (!abs) return m;
          const isSubManifest = /\.m3u8(\?|$)/i.test(uri);
          if (directTsMode && !isSubManifest) return `URI="${abs}"`;
          return `URI="${proxify(base, abs, ref, origin, isSubManifest, directTsMode)}"`;
        });
      }
      const abs = resolveUrl(targetUrl, t);
      if (!abs) return line;
      const isSubManifest = /\.m3u8(\?|$)/i.test(t);
      if (directTsMode && !isSubManifest) return abs;
      return proxify(base, abs, ref, origin, isSubManifest, directTsMode);
    })
    .join('\n');
}

router.get('/hls/manifest.m3u8', async (req, res) => {
  const base = getBaseUrl(req);
  const target = b64d(req.query.url);
  const ref = b64d(req.query.ref);
  const origin = b64d(req.query.origin);
  const useVnProxy = req.query.vn === '1' || /kvp726\.com|phimapi\.com/i.test(target);

  if (!/^https?:/i.test(target)) return res.status(400).send('bad url');

  try {
    let text = null;
    let finalUrl = target;

    if (useVnProxy) {
      text = await fetchM3u8WithFreeVnProxy(target, ref || 'https://phimapi.com/');
    }

    if (!text) {
      const up = await fetch(target, { headers: upstreamHeaders(ref, origin, req.headers.range), redirect: 'follow' });
      const ct = up.headers.get('content-type') || '';
      const raw = await up.text();
      if (!raw.trim().startsWith('#EXTM3U')) {
        if (useVnProxy) return res.redirect(302, target);
        res.status(up.status);
        if (ct) res.set('Content-Type', ct);
        return res.send(raw);
      }
      text = raw;
      finalUrl = up.url || target;
    }

    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-cache');
    res.send(rewriteM3u8(text, finalUrl, ref, origin, base, useVnProxy));
  } catch {
    if (useVnProxy) return res.redirect(302, target);
    res.status(502).send('upstream error');
  }
});

router.get('/hls/seg', async (req, res) => {
  const base = getBaseUrl(req);
  const target = b64d(req.query.url);
  const ref = b64d(req.query.ref);
  const origin = b64d(req.query.origin);
  if (!/^https?:/i.test(target)) return res.status(400).send('bad url');
  try {
    const up = await fetch(target, { headers: upstreamHeaders(ref, origin, req.headers.range), redirect: 'follow' });
    const ct = up.headers.get('content-type') || '';
    if (/mpegurl/i.test(ct) || /\.m3u8(\?|$)/i.test(target)) {
      const text = await up.text();
      res.set('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewriteM3u8(text, up.url || target, ref, origin, base, false));
    }
    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(h);
      if (v) res.set(h, v);
    }
    res.set('Cache-Control', 'no-cache');
    if (!up.body) return res.end();
    Readable.fromWeb(up.body).pipe(res);
  } catch {
    res.status(502).end('upstream error');
  }
});

module.exports = { router, getBaseUrl, b64e, b64d };