'use strict';

// srvprice 账号会话：浏览器登录或邮箱密码登录后保存，用于营销权益 API。
// 只存 DPAPI 加密 secret；不打印 cookie/token。

const http = require('http');
const https = require('https');
const secrets = require('./secrets');

const BASE = process.env.SRVPRICE_WEB_BASE || 'https://www.srvprice.com';
const SECRET = 'marketing_session';

function request(method, pathname, { cookie, csrf, body, timeout = 20000 } = {}) {
  let url;
  try { url = new URL(pathname, BASE); } catch (_) { return Promise.resolve({ status: 0, error: 'bad base' }); }
  const payload = body === undefined ? null : JSON.stringify(body);
  const isHttp = url.protocol === 'http:';
  return new Promise((resolve) => {
    const req = (isHttp ? http : https).request({
      hostname: url.hostname, port: url.port || (isHttp ? 80 : 443), path: url.pathname + url.search,
      method,
      headers: Object.assign({
        Accept: 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      }, payload ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      } : {}),
      timeout,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch (_) { parsed = null; }
        resolve({ status: res.statusCode, setCookie: res.headers['set-cookie'] || [], data: parsed });
      });
    });
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
    if (payload) req.write(payload);
    req.end();
  });
}

function cookieFromSetCookie(list) {
  return (list || []).map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
}

function save({ cookie, csrf, user }) {
  const sess = {
    cookie: String(cookie || ''),
    csrf_token: String(csrf || ''),
    user_id: user && user.id ? String(user.id) : '',
    email: user && user.email ? String(user.email) : '',
    saved_at: new Date().toISOString(),
  };
  secrets.setSecret(SECRET, sess);
  return sess;
}

function get() {
  return secrets.getSecret(SECRET);
}

function clear() {
  return secrets.deleteSecret(SECRET);
}

async function me(cookie) {
  const r = await request('GET', '/api/auth/me', { cookie });
  if (r.status !== 200 || !r.data || !r.data.ok) {
    return { ok: false, status: r.status, error: (r.data && r.data.error) || r.error || 'session invalid' };
  }
  const sess = save({ cookie, csrf: r.data.csrf_token, user: r.data.user });
  return { ok: true, session: sess, data: r.data };
}

async function fromCookie(cookie) {
  if (!cookie) return { ok: false, error: 'empty cookie' };
  return me(cookie);
}

async function loginWithPassword(email, password) {
  const r = await request('POST', '/api/auth/login', { body: { email, password } });
  if (r.status !== 200 || !r.data || !r.data.ok) {
    return { ok: false, status: r.status, error: (r.data && r.data.error) || r.error || 'login failed' };
  }
  const cookie = cookieFromSetCookie(r.setCookie);
  const sess = save({ cookie, csrf: r.data.csrf_token, user: r.data.user });
  return { ok: true, session: sess };
}

module.exports = { BASE, SECRET, request, save, get, clear, me, fromCookie, loginWithPassword };
