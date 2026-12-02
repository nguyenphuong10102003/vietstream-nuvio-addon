'use strict';

const express = require('express');
const { Readable } = require('node:stream');
const { CONFIG } = require('./config');
const { fetchM3u8WithFreeVnProxy } = require('./vn-proxy-fetcher');

const router = express.Router();

let lastDebugM3u8 = {
  time: null,
  url: '',
  raw: '',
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

router.get('/hls/debug', (req, res) => {
  if (!lastDebugM3u8.raw) {
    return res.type('text/plain; charset=utf-8').send('Chưa có dữ liệu M3U8 nào được tải.');
  }
  res.type('text/plain; charset=utf-8').send(
    `=== THỜI GIAN: ${lastDebugM3u8.time} ===\n=== URL: ${lastDebugM3u8.url} ===\n\n=== BÁO CÁO ===\n${lastDebugM3u8.report}`
  );
});

/**
 * Lọc quảng cáo KKPhim dựa trên cấu trúc thực tế:
 * - Phim chính luôn có tên file 8 ký tự ngẫu nhiên (VD: ye8YQGqR.ts, convertv9/zJAujcS0.ts)
 * - Quảng cáo nằm trong khối DISCONTINUITY có tên dạng segment_0001.ts hoặc đường dẫn /v9/<md5>/
 */
function stripAdsFromM3u8(text, playlistUrl) {
  const lines = text.split(/\r?\n/);
  const headerLines = [];
  const segments = [];
  let pendingTags = [];
  let currentExtinf = null;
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
    } else if (line.startsWith('#')) {
      // Bỏ qua #EXT-X-KEY:METHOD=NONE thừa do chèn quảng cáo
      if (!/^#EXT-X-KEY:METHOD=NONE/i.test(line)) {
        pendingTags.push(line);
      }
    } else {
      const absUrl = resolveUrl(playlistUrl, line) || line;
      segments.push({
        url: absUrl,
        rawLine: line,
        extinf: currentExtinf,
        tags: pendingTags,
        afterDiscontinuity: sawDiscontinuity
      });
      pendingTags = [];
      currentExtinf = null;
      sawDiscontinuity = false;
    }
  }

  if (!segments.length) return text;

  const isAdSegment = (s) => {
    const cleanPath = s.rawLine.split('?')[0];
    // 1. Mẫu đường dẫn / tên file quảng cáo đặc trưng của KKPhim
    if (/\/v\d+\/[a-f0-9]{32}\//i.test(cleanPath) || /(?:^|\/)segment_\d+\.ts$/i.test(cleanPath)) {
      return true;
    }
    // 2. Chỉ kiểm tra từ khóa quảng cáo nếu segment nằm trong vùng DISCONTINUITY (tránh trùng tên file ngẫu nhiên)
    if (s.afterDiscontinuity && /(ads|ad|quangcao|promo|banner|adjump|preroll|midroll)/i.test(cleanPath)) {
      return true;
    }
    return false;
  };

  const cleanLines = [...headerLines];
  let kept = 0;
  let removed = 0;
  const removedFiles = [];

  for (let r = 0; r < segments.length; r++) {
    const seg = segments[r];
    if (isAdSegment(seg)) {
      removed++;
      removedFiles.push(seg.rawLine);
      continue;
    }
    if (seg.tags.length > 0) cleanLines.push(...seg.tags);
    if (seg.extinf) cleanLines.push(seg.extinf);
    cleanLines.push(seg.url);
    kept++;
  }

  const report = `Tổng: ${segments.length} | Giữ: ${kept} | Cắt bỏ: ${removed}\nCác file đã cắt: ${removedFiles.join(', ') || 'Không có'}`;
  console.log(`[KKPhim-AdBlock] ${report.replace('\n', ' | ')}`);

  lastDebugM3u8 = {
    time: new Date().toISOString(),
    url: playlistUrl,
    raw: text,
    report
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