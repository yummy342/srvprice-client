'use strict';

// 建小站后端客户端 API（docs/API.md §11）：
// - 用 client_token（X-Client-Token）访问 /api/client/*；
// - 只下发非敏感引用；client 不回传密码/cookie/私钥。
// 统一错误：抛 ApiClientError { status, code, plain, body }。

const { loadState } = require('./state');

class ApiClientError extends Error {
  constructor(status, body, message) {
    const err = body && body.error;
    const plain = (err && (err.plain || err.code)) || message || ('HTTP ' + status);
    super(String(plain));
    this.name = 'ApiClientError';
    this.status = status;
    this.code = (err && err.code) || (body && body.code) || null;
    this.plain = String(plain);
    this.body = body;
  }
}

function joinUrl(base, p) {
  return String(base).replace(/\/+$/, '') + '/' + String(p).replace(/^\/+/, '');
}

async function request(base, method, p, { body, token, timeoutMs = 20000, headers } = {}) {
  const url = joinUrl(base, p);
  const h = Object.assign({ 'Accept': 'application/json' }, headers || {});
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h['X-Client-Token'] = token;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = new ApiClientError(0, null, '连不上 jxz 后端（' + url + '）：' + (e && e.message || e));
    err.code = 'NETWORK';
    throw err;
  }
  let data = null;
  const text = await res.text();
  if (text) { try { data = JSON.parse(text); } catch (_) { data = { raw: text.slice(0, 200) }; } }
  if (!res.ok) throw new ApiClientError(res.status, data, 'HTTP ' + res.status);
  return data;
}

function makeApi(opts = {}) {
  const st = Object.assign(loadState(), opts.state || {});
  const base = (opts.apiBase || st.api_base || '').replace(/\/+$/, '');
  const token = opts.clientToken !== undefined ? opts.clientToken : st.client_token;
  const call = (method, p, o = {}) => request(base, method, p, Object.assign({ token, timeoutMs: opts.timeoutMs }, o));

  return {
    base,
    token,
    health: () => call('GET', '/api/health', { token: undefined }),
    pairConfirm: (pairCode, client) => call('POST', '/api/client/pair/confirm',
      { token: undefined, body: { pair_code: pairCode, client } }),
    heartbeat: (body) => call('POST', '/api/client/heartbeat', { body }),
    pending: () => call('GET', '/api/client/tasks/pending'),
    ackTask: (taskId) => call('POST', `/api/client/tasks/${encodeURIComponent(taskId)}/ack`, { body: {} }),
    progress: (taskId, body) => call('POST', `/api/client/tasks/${encodeURIComponent(taskId)}/progress`, { body }),
    verifyAcceptance: (taskId, body) => call('POST', `/api/client/tasks/${encodeURIComponent(taskId)}/verify-acceptance`, { body }),
    verifyPublic: (taskId, body) => call('POST', `/api/client/tasks/${encodeURIComponent(taskId)}/verify-public`, { body }),
    ackAction: (actionId) => call('POST', `/api/client/actions/${encodeURIComponent(actionId)}/ack`, { body: {} }),
    reportAction: (actionId, body) => call('POST', `/api/client/actions/${encodeURIComponent(actionId)}/report`, { body }),
    siteHealthReport: (siteId, body) => call('POST', `/api/client/sites/${encodeURIComponent(siteId)}/health-report`, { body }),
    siteOpsMetrics: (siteId, body) => call('POST', `/api/client/sites/${encodeURIComponent(siteId)}/ops-metrics`, { body }),
    hookReport: (siteId, hook, body) => call('POST', `/api/client/sites/${encodeURIComponent(siteId)}/hooks/${encodeURIComponent(hook)}/report`, { body }),
    updateReport: (siteId, body) => call('POST', `/api/client/sites/${encodeURIComponent(siteId)}/update-report`, { body }),
    restoreDrillReport: (siteId, body) => call('POST', `/api/client/sites/${encodeURIComponent(siteId)}/restore-drill-report`, { body }),
    salesPlatformStatus: (runId, body) => call('POST', `/api/client/sales/runs/${encodeURIComponent(runId)}/platform-status`, { body }),
  };
}

module.exports = { ApiClientError, makeApi, request, joinUrl };
