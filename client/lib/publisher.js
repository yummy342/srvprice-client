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
      headers: Object.assign(token ? {
        Authorization: 'Bearer ' + token,
      } : {}, payload ? {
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
        let detail = parsed && (parsed.detail || parsed.error || parsed.raw);
        if (Array.isArray(detail)) {
          detail = detail.map((d) => (d && d.loc
            ? d.loc.join('.') + ': ' + (d.msg || 'invalid')
            : JSON.stringify(d))).join('; ');
        } else if (detail && typeof detail === 'object') {
          detail = JSON.stringify(detail);
        }
        if (!detail) detail = data.slice(0, 300);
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

function login(baseUrl, userName, password) {
  return requestJson(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { user_name: userName, password },
    timeoutMs: 30000,
  });
}

function srvpriceLogin(baseUrl, email, password) {
  return requestJson(baseUrl, '/api/auth/srvprice-login', {
    method: 'POST',
    body: { email, password },
    timeoutMs: 40000,
  });
}

function srvpriceSessionLogin(baseUrl, cookie) {
  return requestJson(baseUrl, '/api/auth/srvprice-session', {
    method: 'POST',
    body: { cookie },
    timeoutMs: 40000,
  });
}

function localLogin(baseUrl, userName, password) {
  return requestJson(baseUrl, '/api/auth/local-login', {
    method: 'POST',
    body: { user_name: userName, password },
    timeoutMs: 30000,
  });
}

function changePassword(baseUrl, token, oldPassword, newPassword) {
  return requestJson(baseUrl, '/api/auth/password', {
    method: 'POST',
    body: { old_password: oldPassword, new_password: newPassword },
    token,
  });
}

function adminListAccounts(baseUrl, token) {
  return requestJson(baseUrl, '/api/admin/accounts', { token });
}

function adminCreateAccount(baseUrl, token, payload) {
  return requestJson(baseUrl, '/api/admin/accounts', {
    method: 'POST', body: payload, token,
  });
}

function adminSetAccountDisabled(baseUrl, token, userName, disabled) {
  return requestJson(baseUrl,
    '/api/admin/accounts/' + encodeURIComponent(userName) + (disabled ? '/disable' : '/enable'), {
      method: 'POST', body: {}, token,
    });
}

function adminResetAccountPassword(baseUrl, token, userName, password) {
  return requestJson(baseUrl,
    '/api/admin/accounts/' + encodeURIComponent(userName) + '/password', {
      method: 'POST', body: { password }, token,
    });
}

function me(baseUrl, token) {
  return requestJson(baseUrl, '/api/auth/me', { token, timeoutMs: 10000 });
}

function listArticles(baseUrl, token, limit = 20) {
  return requestJson(baseUrl, '/api/articles?limit=' + Number(limit), { token });
}

function createArticle(baseUrl, token, payload) {
  // 带图稿会把本地图片内联成 data URI，payload 可达 1MB+；固定 30s 会误超时。
  const bytes = Buffer.byteLength(JSON.stringify(payload || {}));
  // 文本稿也至少给 60s：国内到 publisher 的链路波动比本地大。
  const timeoutMs = Math.max(60000, Math.min(300000, 30000 + Math.floor(bytes / 1024) * 100));
  return requestJson(baseUrl, '/api/articles', { method: 'POST', body: payload, token, timeoutMs });
}

function enqueueArticle(baseUrl, token, aid, payload) {
  return requestJson(baseUrl, '/api/articles/' + encodeURIComponent(aid) + '/enqueue', {
    method: 'POST', body: payload || {}, token,
  });
}

function listJobs(baseUrl, token, { limit = 100, status } = {}) {
  const q = new URLSearchParams({ limit: String(limit) });
  if (status) q.set('status', status);
  return requestJson(baseUrl, '/api/jobs?' + q.toString(), { token });
}

function listNodes(baseUrl, token) {
  return requestJson(baseUrl, '/api/nodes', { token });
}

function retryJob(baseUrl, token, jid) {
  return requestJson(baseUrl, '/api/jobs/' + encodeURIComponent(jid) + '/retry', {
    method: 'POST', body: {}, token,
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

module.exports = {
  createPublisherClient, PublisherError,
  login, srvpriceLogin, srvpriceSessionLogin, localLogin, changePassword,
  adminListAccounts, adminCreateAccount, adminSetAccountDisabled, adminResetAccountPassword,
  me, listArticles, createArticle, enqueueArticle, listJobs, listNodes, retryJob,
};
