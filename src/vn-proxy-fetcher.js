'use strict';

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { URL } = require('node:url');
const { CONFIG } = require('./config');

let proxyPoolCache = { list: [], expiresAt: 0 };
let workingProxyCache = { proxy: null, expiresAt: 0 };

async function getVietnamProxyList() {
  if (Date.now() < proxyPoolCache.expiresAt && proxyPoolCache.list.length > 0) {
    return proxyPoolCache.list;
  }

  const sources = [
    'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&country=vn&timeout=5000',
    'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=5000&country=VN&ssl=yes&anonymity=all',
    'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/countries/VN/data.txt'
  ];

  const found = new Set();

  await Promise.allSettled(
    sources.map(async (srcUrl) => {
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
        // Bỏ qua nguồn lỗi
      } finally {
        clearTimeout(timer);
      }
    })
  );

  const list = Array.from(found);
  if (list.length > 0) {
    proxyPoolCache = { list, expiresAt: Date.now() + 5 * 60 * 1000 };
    console.log(`[VN-Proxy] Đã tải ${list.length} proxy VN miễn phí.`);
  }
  return list;
}

function fetchViaHttpProxy(targetUrlStr, proxyIpPort, referer = 'https://phimapi.com/', timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(targetUrlStr);
    const [proxyHost, proxyPortStr] = proxyIpPort.split(':');
    const proxyPort = parseInt(proxyPortStr, 10) || 8080;
    const targetPort = targetUrl.port ? parseInt(targetUrl.port, 10) : (targetUrl.protocol === 'https:' ? 443 : 80);

    let settled = false;
    let connectReq = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      if (connectReq) connectReq.destroy();
      done(new Error('Proxy timeout'));
    }, timeoutMs);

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
        res.on('end', () => {
          if (body.includes('#EXTM3U')) done(null, body);
          else done(new Error('Not M3U8'));
        });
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
        return done(new Error(`CONNECT failed: ${res.statusCode}`));
      }

      const tlsSocket = tls.connect({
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
            Accept: '*/*',
            Connection: 'close'
          }
        }, (httpsRes) => {
          if (httpsRes.statusCode !== 200) {
            tlsSocket.destroy();
            return done(new Error(`Target HTTP ${httpsRes.statusCode}`));
          }
          let body = '';
          httpsRes.setEncoding('utf8');
          httpsRes.on('data', (chunk) => { body += chunk; });
          httpsRes.on('end', () => {
            tlsSocket.destroy();
            if (body.includes('#EXTM3U')) done(null, body);
            else done(new Error('Not M3U8 (geo-blocked or HTML)'));
          });
        });

        httpsReq.on('error', (e) => {
          tlsSocket.destroy();
          done(e);
        });
        httpsReq.end();
      });

      tlsSocket.on('error', (e) => done(e));
    });

    connectReq.on('error', (e) => done(e));
    connectReq.end();
  });
}

async function fetchM3u8WithFreeVnProxy(targetUrl, referer = 'https://phimapi.com/') {
  if (workingProxyCache.proxy && Date.now() < workingProxyCache.expiresAt) {
    try {
      const text = await fetchViaHttpProxy(targetUrl, workingProxyCache.proxy, referer, 4000);
      if (text) return text;
    } catch (_) {
      workingProxyCache = { proxy: null, expiresAt: 0 };
    }
  }

  const pool = await getVietnamProxyList();
  if (!pool.length) return null;

  const shuffled = pool.slice().sort(() => Math.random() - 0.5);
  const batch = shuffled.slice(0, 6);

  try {
    const winner = await Promise.any(
      batch.map(async (proxy) => {
        const text = await fetchViaHttpProxy(targetUrl, proxy, referer, 4800);
        return { proxy, text };
      })
    );
    workingProxyCache = { proxy: winner.proxy, expiresAt: Date.now() + 10 * 60 * 1000 };
    console.log(`[VN-Proxy] Thành công qua ${winner.proxy}`);
    return winner.text;
  } catch (_) {
    console.warn('[VN-Proxy] Toàn bộ 6 proxy thử nghiệm đều thất bại.');
    return null;
  }
}

module.exports = { fetchM3u8WithFreeVnProxy };