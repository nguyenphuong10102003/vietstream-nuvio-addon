'use strict';

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { URL } = require('node:url');
const { CONFIG } = require('./config');

let proxyPoolCache = { list: [], expiresAt: 0 };
let workingProxyCache = { proxy: null, expiresAt: 0 };
let backgroundWarmerRunning = false;

async function getVietnamProxyList() {
  if (Date.now() < proxyPoolCache.expiresAt && proxyPoolCache.list.length > 0) {
    return proxyPoolCache.list;
  }

  const vnSources = [
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&country=vn&timeout=5000',
    'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=VN&ssl=yes&anonymity=all',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/VN/data.txt',
    'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/VN/data.txt',
    'https://raw.githubusercontent.com/hproxy-com/free-proxy-list/main/by-country/VN.txt'
  ];

  const found = new Set();

  await Promise.allSettled(
    vnSources.map(async (srcUrl) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(srcUrl, {
          signal: controller.signal,
          headers: { 'User-Agent': CONFIG.userAgent }
        });
        if (!res.ok) return;
        const text = await res.text();
        const matches = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/g);
        if (matches) {
          matches.forEach((ipPort) => found.add(ipPort.trim()));
        }
      } catch (_) {
      } finally {
        clearTimeout(timer);
      }
    })
  );

  const list = Array.from(found);
  if (list.length > 0) {
    proxyPoolCache = { list, expiresAt: Date.now() + 10 * 60 * 1000 };
    console.log(`[VN-Proxy] Đã tải ${list.length} proxy VN miễn phí từ ${vnSources.length} nguồn.`);
  }
  return list;
}

function fetchViaHttpProxy(targetUrlStr, proxyIpPort, referer = 'https://phimapi.com/', timeoutMs = 3500, expectM3u8 = true) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(targetUrlStr);
    const [proxyHost, proxyPortStr] = proxyIpPort.split(':');
    const proxyPort = parseInt(proxyPortStr, 10) || 8080;
    const targetPort = targetUrl.port ? parseInt(targetUrl.port, 10) : (targetUrl.protocol === 'https:' ? 443 : 80);

    let settled = false;
    let connectReq = null;
    let tlsSocket = null;

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { if (tlsSocket) tlsSocket.destroy(); } catch (_) {}
        try { if (connectReq) connectReq.destroy(); } catch (_) {}
        reject(err);
      } else {
        resolve(val);
      }
    };

    const timer = setTimeout(() => done(new Error('Timeout')), timeoutMs);

    const validateBody = (body) => {
      if (expectM3u8) {
        if (body.includes('#EXTM3U')) return done(null, body);
        return done(new Error('Not M3U8'));
      }
      if (body && body.length > 100 && !/Just a moment|cf-browser-verification/i.test(body)) {
        return done(null, body);
      }
      return done(new Error('Empty or CF blocked'));
    };

    if (targetUrl.protocol === 'http:') {
      const req = http.request({
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: targetUrl.href,
        headers: {
          Host: targetUrl.host,
          'User-Agent': CONFIG.userAgent,
          Referer: referer
        }
      }, (res) => {
        if (res.statusCode !== 200) return done(new Error(`HTTP ${res.statusCode}`));
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => validateBody(body));
      });
      req.on('error', (e) => done(e));
      req.end();
      return;
    }

    connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: {
        Host: `${targetUrl.hostname}:${targetPort}`,
        'User-Agent': CONFIG.userAgent
      }
    });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return done(new Error(`CONNECT ${res.statusCode}`));
      }

      tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
        rejectUnauthorized: false
      }, () => {
        const httpsReq = https.request({
          hostname: targetUrl.hostname,
          port: targetPort,
          path: targetUrl.pathname + targetUrl.search,
          method: 'GET',
          createConnection: () => tlsSocket,
          headers: {
            Host: targetUrl.host,
            'User-Agent': CONFIG.userAgent,
            Referer: referer,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            Connection: 'close'
          }
        }, (httpsRes) => {
          if (httpsRes.statusCode !== 200) {
            return done(new Error(`Target ${httpsRes.statusCode}`));
          }
          let body = '';
          httpsRes.setEncoding('utf8');
          httpsRes.on('data', (chunk) => { body += chunk; });
          httpsRes.on('end', () => {
            try { tlsSocket.destroy(); } catch (_) {}
            validateBody(body);
          });
        });

        httpsReq.on('error', (e) => done(e));
        httpsReq.end();
      });

      tlsSocket.on('error', (e) => done(e));
    });

    connectReq.on('error', (e) => done(e));
    connectReq.end();
  });
}

async function raceProxyBatches(targetUrl, referer, maxBatches = 3, batchSize = 25, expectM3u8 = true) {
  const pool = await getVietnamProxyList();
  if (!pool.length) return null;

  const shuffled = pool.slice().sort(() => Math.random() - 0.5);

  for (let b = 0; b < maxBatches; b++) {
    const start = b * batchSize;
    const batch = shuffled.slice(start, start + batchSize);
    if (!batch.length) break;

    try {
      const winner = await Promise.any(
        batch.map(async (proxy) => {
          const text = await fetchViaHttpProxy(targetUrl, proxy, referer, 3200, expectM3u8);
          return { proxy, text };
        })
      );
      workingProxyCache = { proxy: winner.proxy, expiresAt: Date.now() + 15 * 60 * 1000 };
      console.log(`[VN-Proxy] Bắt trúng proxy công cộng sống ở đợt ${b + 1}: ${winner.proxy}`);
      return winner.text;
    } catch (_) {
      console.log(`[VN-Proxy] Đợt ${b + 1} (${batch.length} proxy) trượt, đang quét tiếp...`);
    }
  }
  return null;
}

async function warmUpVietnamProxy() {
  if (backgroundWarmerRunning) return;
  if (workingProxyCache.proxy && Date.now() < workingProxyCache.expiresAt) return;
  backgroundWarmerRunning = true;
  try {
    const pool = await getVietnamProxyList();
    if (!pool.length) return;
    const shuffled = pool.slice().sort(() => Math.random() - 0.5).slice(0, 20);
    for (let i = 0; i < shuffled.length; i += 20) {
      const batch = shuffled.slice(i, i + 20);
      try {
        const winner = await Promise.any(
          batch.map(async (proxy) => {
            await new Promise((resolve, reject) => {
              const t = setTimeout(() => { req.destroy(); reject(); }, 2500);
              const req = http.request({
                host: proxy.split(':')[0],
                port: parseInt(proxy.split(':')[1], 10) || 8080,
                method: 'CONNECT',
                path: 'a.kvp726.com:443'
              });
              req.on('connect', (res, sock) => {
                clearTimeout(t);
                sock.destroy();
                if (res.statusCode === 200) resolve(proxy);
                else reject();
              });
              req.on('error', () => { clearTimeout(t); reject(); });
              req.end();
            });
            return proxy;
          })
        );
        workingProxyCache = { proxy: winner, expiresAt: Date.now() + 15 * 60 * 1000 };
        console.log(`[VN-Proxy] Đã săn sẵn proxy mở cổng kvp726.com: ${winner}`);
        break;
      } catch (_) {}
    }
  } finally {
    backgroundWarmerRunning = false;
  }
}

setTimeout(() => { warmUpVietnamProxy().catch(() => {}); }, 8000);

async function fetchWithVnProxyInternal(targetUrl, referer, expectM3u8) {
  if (workingProxyCache.proxy && Date.now() < workingProxyCache.expiresAt) {
    try {
      const text = await fetchViaHttpProxy(targetUrl, workingProxyCache.proxy, referer, 3500, expectM3u8);
      if (text) return text;
    } catch (_) {
      workingProxyCache = { proxy: null, expiresAt: 0 };
    }
  }

  const text = await raceProxyBatches(targetUrl, referer, 3, 25, expectM3u8);
  if (!text) {
    console.warn('[VN-Proxy] Cả 75 proxy công cộng đều không phản hồi.');
  }
  return text;
}

async function fetchM3u8WithFreeVnProxy(targetUrl, referer = 'https://phimapi.com/') {
  return fetchWithVnProxyInternal(targetUrl, referer, true);
}

async function fetchHtmlWithFreeVnProxy(targetUrl, referer = 'https://phim.nguonc.com/') {
  return fetchWithVnProxyInternal(targetUrl, referer, false);
}

module.exports = { fetchM3u8WithFreeVnProxy, fetchHtmlWithFreeVnProxy };