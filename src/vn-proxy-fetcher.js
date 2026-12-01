const http = require('http');
const https = require('https');
const tls = require('tls');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Cache danh sách proxy VN trong 5 phút & proxy đang sống tốt trong 10 phút
let proxyPoolCache = { list: [], expiresAt: 0 };
let workingProxyCache = { proxy: null, expiresAt: 0 };

/**
 * Lấy danh sách HTTP/HTTPS Proxy Việt Nam miễn phí từ ProxyScrape API & GitHub Mirror
 */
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
        const res = await fetch(srcUrl, { signal: controller.signal, headers: { 'User-Agent': UA } });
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

/**
 * Gửi HTTPS GET xuyên qua HTTP Proxy bằng đường hầm CONNECT (không cần thư viện ngoài)
 */
function fetchViaHttpProxy(targetUrlStr, proxyIpPort, referer = 'https://phimapi.com/', timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(targetUrlStr);
    const [proxyHost, proxyPortStr] = proxyIpPort.split(':');
    const proxyPort = parseInt(proxyPortStr, 10) || 8080;
    const targetPort = targetUrl.port ? parseInt(targetUrl.port, 10) : (targetUrl.protocol === 'https:' ? 443 : 80);

    let settled = false;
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

    // Nếu target là HTTP thường
    if (targetUrl.protocol === 'http:') {
      const req = http.request({
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: targetUrl.href,
        headers: {
          Host: targetUrl.host,
          'User-Agent': UA,
          Referer: referer
        }
      }, (res) => {
        if (res.statusCode !== 200) return done(new Error(`HTTP ${res.statusCode}`));
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (body.includes('#EXTM3U')) done(null, body);
          else done(new Error('Invalid M3U8 or Geo-blocked'));
        });
      });
      req.on('error', (e) => done(e));
      req.end();
      return;
    }

    // Nếu target là HTTPS -> Mở đường hầm CONNECT qua HTTP Proxy
    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: {
        Host: `${targetUrl.hostname}:${targetPort}`,
        'User-Agent': UA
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
            'User-Agent': UA,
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
            else done(new Error('Not M3U8 (blocked or HTML error)'));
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

/**
 * Đua song song 6 Proxy Việt Nam ngẫu nhiên để tải M3U8 nhanh nhất
 */
async function fetchM3u8WithFreeVnProxy(targetUrl, referer = 'https://phimapi.com/') {
  // 1. Thử lại proxy vừa chạy thành công trước đó (nếu còn hạn 10 phút)
  if (workingProxyCache.proxy && Date.now() < workingProxyCache.expiresAt) {
    try {
      const text = await fetchViaHttpProxy(targetUrl, workingProxyCache.proxy, referer, 4000);
      if (text) return text;
    } catch (_) {
      workingProxyCache = { proxy: null, expiresAt: 0 };
    }
  }

  // 2. Lấy danh sách proxy VN và chọn ngẫu nhiên 6 proxy để đua song song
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
    console.warn('[VN-Proxy] Toàn bộ 6 proxy thử nghiệm đều thất bại hoặc chậm.');
    return null;
  }
}

module.exports = { fetchM3u8WithFreeVnProxy };