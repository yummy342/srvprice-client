'use strict';

// publisher HTTP 客户端（给 article mcp-worker 用）。
// 只发 Bearer（PUBLISHER_TOKEN）；公网入口必须是 https（/api/mcp/* 由 165 放行 Basic Auth）。
const http = require('http');
const https = require('https');
const { URL } = require('url');

class PublisherError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'PublisherError';
    this.status = status;
    this.body = body;
  }
}

function requestJson(baseUrl, pathname, { method = 'GET', body, token, timeoutMs = 30000 } = {}) {
  const url = new URL(pathname, baseUrl);
  const mod = url.protocol === 'https:' ? https : http;
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: Object.assign({
        Authorization: 'Bearer ' + token,
      }, payload ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      } : {}),
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = { raw: data.slice(0, 500) }; }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed);
          return;
        }
        const detail = (parsed && (parsed.detail || parsed.error || parsed.raw)) || data.slice(0, 300);
        reject(new PublisherError(res.statusCode, String(detail), parsed));
      });
    });
    req.on('error', (e) => reject(new PublisherError(0, 'publisher 不可达：' + e.message)));
    req.on('timeout', () => { req.destroy(); reject(new PublisherError(0, 'publisher 请求超时')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function requestBuffer(baseUrl, pathname, { token, timeoutMs = 30000 } = {}) {
  const url = new URL(pathname, baseUrl);
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      protocol: url.protocol, hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search, method: 'GET',
      headers: { Authorization: 'Bearer ' + token },
      timeout: timeoutMs,
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new PublisherError(res.statusCode, '封面获取失败 HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        contentType: String(res.headers['content-type'] || 'application/octet-stream'),
        buffer: Buffer.concat(chunks),
      }));
    });
    req.on('error', (e) => reject(new PublisherError(0, '封面请求失败：' + e.message)));
    req.on('timeout', () => { req.destroy(); reject(new PublisherError(0, '封面请求超时')); });
    req.end();
  });
}

function createPublisherClient({ baseUrl, token, timeoutMs = 30000 }) {
  if (!baseUrl) throw new Error('publisher baseUrl 缺失');
  if (!token) throw new Error('缺少 PUBLISHER_TOKEN');
  return {
    baseUrl,
    claim(payload) {
      return requestJson(baseUrl, '/api/mcp/claim', {
        method: 'POST', body: payload, token, timeoutMs,
      });
    },
    heartbeat(payload) {
      return requestJson(baseUrl, '/api/mcp/heartbeat', {
        method: 'POST', body: payload, token, timeoutMs,
      });
    },
    result(jid, payload) {
      return requestJson(baseUrl, '/api/mcp/jobs/' + encodeURIComponent(jid) + '/result', {
        method: 'POST', body: payload, token, timeoutMs,
      });
    },
    markPublished(jid, payload) {
      return requestJson(baseUrl, '/api/mcp/jobs/' + encodeURIComponent(jid) + '/mark-published', {
        method: 'POST', body: payload, token, timeoutMs,
      });
    },
    listPublications(params) {
      const q = new URLSearchParams(params || {}).toString();
      return requestJson(baseUrl, '/api/mcp/publications' + (q ? '?' + q : ''), {
        token, timeoutMs,
      });
    },
    publicationStats(pid, payload) {
      return requestJson(baseUrl,
        '/api/mcp/publications/' + encodeURIComponent(pid) + '/stats', {
          method: 'POST', body: payload, token, timeoutMs,
        });
    },
    fetchCover(aid) {
      return requestBuffer(baseUrl, '/api/mcp/articles/' + encodeURIComponent(aid) + '/cover', {
        token, timeoutMs,
      });
    },
  };
}

module.exports = { createPublisherClient, PublisherError };
