'use strict';

// srvprice 营销权益 API 客户端（会话 cookie + CSRF）。
// 只做 HTTP 调用；本地不记账。

const srvpriceSession = require('./srvprice_session');

function normalize(r) {
  if (!r || r.status === 0) {
    return { ok: false, error: (r && r.error) || 'network', status: 0 };
  }
  const data = r.data || {};
  return { ...data, status: r.status, ok: r.status >= 200 && r.status < 300 && data.ok !== false };
}

async function call(method, pathname, body) {
  const sess = srvpriceSession.get();
  if (!sess || !sess.cookie) {
    return { ok: false, error: 'no_session', status: 0 };
  }
  const r = await srvpriceSession.request(method, pathname, {
    cookie: sess.cookie,
    csrf: sess.csrf_token,
    body,
  });
  if (r.status === 401) {
    return { ok: false, error: 'session_expired', status: 401 };
  }
  return normalize(r);
}

function entitlement() {
  return call('GET', '/api/marketing/entitlement');
}

function reserve(runId) {
  return call('POST', '/api/marketing/generate/reserve', { run_id: runId });
}

function commit(runId) {
  return call('POST', '/api/marketing/generate/commit', { run_id: runId });
}

function refund(runId) {
  return call('POST', '/api/marketing/generate/refund', { run_id: runId });
}

// 本机 cookie 包元数据上报（不含 cookie 值）：console 展示每平台数量/账号/机器。
function cookieReport(payload) {
  return call('POST', '/api/console/cookie-report', payload);
}

module.exports = { entitlement, reserve, commit, refund, cookieReport, call, normalize };
