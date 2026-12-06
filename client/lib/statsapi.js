'use strict';

// 发布数据采集 · API 模式。
// 浏览器采不了/没有后台页的平台（dev.to、freemodel 自有博客）走这里。
// 只读平台数据，回填仍由 bin 里的 publicationStats 完成。

const https = require('https');
const tls = require('tls');
const { URL } = require('url');

// 请求/响应任意一侧出错都必须 settle：中途断流时只在 res 上抛，不处理会永久挂起。
function httpGet(opts, transform, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; fn(v); };
    const req = https.request(Object.assign({ method: 'GET', timeout: timeoutMs }, opts), (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('error', (e) => finish(reject, e));
      res.on('aborted', () => finish(reject, new Error('连接中断')));
      res.on('end', () => {
        try { finish(resolve, transform(res.statusCode, b)); }
        catch (e) { finish(reject, e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

function getJson(url, headers, timeoutMs = 30000) {
  const u = new URL(url);
  return httpGet({
    hostname: u.hostname,
    port: u.port || 443,
    path: u.pathname + u.search,
    headers: Object.assign({ accept: 'application/json', 'user-agent': 'srvprice-stats/1.0' }, headers || {}),
  }, (status, body) => {
    if (status >= 400) throw new Error('HTTP ' + status + ': ' + body.slice(0, 120).replace(/\s+/g, ' '));
    try { return JSON.parse(body); } catch (e) {
      throw new Error('返回不是 JSON：' + body.slice(0, 120));
    }
  }, timeoutMs);
}

// fetchHtml：可选 originHost 直连源站（证书仍按真实域名校验，Host/SNI 也用真实域名）。
function fetchHtml(url, { originHost, timeoutMs = 30000 } = {}) {
  const u = new URL(url);
  const opts = {
    host: originHost || u.hostname,
    port: u.port || 443,
    path: u.pathname + u.search,
    headers: { 'user-agent': 'srvprice-stats/1.0', accept: 'text/html' },
  };
  if (originHost) {
    opts.servername = u.hostname;
    opts.headers.host = u.hostname;
    opts.checkServerIdentity = (host, cert) => tls.checkServerIdentity(u.hostname, cert);
  }
  return httpGet(opts, (status, body) => ({ status, body }), timeoutMs);
}

// dev.to：GET /api/articles/me 返回自己全部文章，含 page_views_count。
// endpoint 可被 platforms.json 的 url 覆盖；fetchJson 仅测试注入。
async function devtoArticles(apiKey, endpoint, fetchJson) {
  apiKey = String(apiKey || '').trim();
  if (!apiKey) throw new Error('缺少 DEVTO_API_KEY');
  const base = String(endpoint || 'https://dev.to/api/articles/me');
  const get = fetchJson || getJson;
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const sep = base.includes('?') ? '&' : '?';
    const arr = await get(`${base}${sep}per_page=100&page=${page}`, { 'api-key': apiKey });
    if (!Array.isArray(arr)) throw new Error('dev.to 返回格式异常');
    all.push(...arr);
    if (arr.length < 100) break;
  }
  return all;
}

module.exports = { getJson, fetchHtml, devtoArticles };
