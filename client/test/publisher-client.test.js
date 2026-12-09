'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const pub = require('../lib/publisher');

function server(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => handler(req, res, body));
    });
    srv.listen(0, '127.0.0.1', () => resolve({
      srv, base: `http://127.0.0.1:${srv.address().port}`,
    }));
  });
}

test('login/me/listJobs/createArticle 的请求与响应', async () => {
  const seen = [];
  const { srv, base } = await server((req, res, body) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization });
    if (req.url === '/api/auth/login') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, token: 't1', user_name: 'u1' }));
      return;
    }
    if (req.url === '/api/auth/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, user_name: 'u1' }));
      return;
    }
    if (req.url.startsWith('/api/jobs')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'j1', status: 'queued' }]));
      return;
    }
    if (req.url === '/api/articles') {
      const payload = JSON.parse(body);
      assert.strictEqual(payload.title, 'T');
      assert.strictEqual(payload.meta.brand, 'tokenexchage');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ article: { id: 'a1' }, jobs: [] }));
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  try {
    const login = await pub.login(base, 'u1', 'p1');
    assert.strictEqual(login.token, 't1');
    const me = await pub.me(base, 't1');
    assert.strictEqual(me.user_name, 'u1');
    const jobs = await pub.listJobs(base, 't1', { limit: 5 });
    assert.strictEqual(jobs[0].id, 'j1');
    const created = await pub.createArticle(base, 't1', {
      title: 'T', body_md: 'B', targets: ['zhihu'], meta: { brand: 'tokenexchage' },
    });
    assert.strictEqual(created.article.id, 'a1');
    assert.ok(seen.every((x) => x.url !== '/api/auth/login' || !x.auth));
    assert.ok(seen.some((x) => x.url === '/api/auth/me' && x.auth === 'Bearer t1'));
  } finally {
    srv.close();
  }
});

test('HTTP 错误映射成 PublisherError（带 status）', async () => {
  const { srv, base } = await server((req, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: '未授权' }));
  });
  try {
    await assert.rejects(
      () => pub.me(base, 'bad'),
      (e) => e.name === 'PublisherError' && e.status === 403 && /未授权/.test(e.message),
    );
  } finally {
    srv.close();
  }
});

test('srvprice 登录与 GEO 本地登录走各自端点', async () => {
  const seen = [];
  const { srv, base } = await server((req, res, body) => {
    seen.push({ url: req.url, body: JSON.parse(body || '{}') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, token: 't', user_name: 'u',
      auth: req.url.includes('srvprice') ? 'srvprice' : 'local',
    }));
  });
  try {
    const a = await pub.srvpriceLogin(base, 'a@b.com', 'pw');
    assert.strictEqual(a.auth, 'srvprice');
    assert.deepStrictEqual(seen[0].body, { email: 'a@b.com', password: 'pw' });
    assert.strictEqual(seen[0].url, '/api/auth/srvprice-login');
    const b = await pub.localLogin(base, 'geo', 'pw');
    assert.strictEqual(b.auth, 'local');
    assert.deepStrictEqual(seen[1].body, { user_name: 'geo', password: 'pw' });
    assert.strictEqual(seen[1].url, '/api/auth/local-login');
  } finally {
    srv.close();
  }
});

test('管理 GEO 本地账号的接口路径与鉴权', async () => {
  const seen = [];
  const { srv, base } = await server((req, res, body) => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization,
      body: JSON.parse(body || '{}') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, account: { user_name: 'geo' } }));
  });
  try {
    await pub.adminCreateAccount(base, 'adm', {
      user_name: 'geo', password: 'password123', role: 'editor' });
    await pub.adminSetAccountDisabled(base, 'adm', 'geo', true);
    await pub.adminResetAccountPassword(base, 'adm', 'geo', 'newpassword456');
    assert.strictEqual(seen[0].url, '/api/admin/accounts');
    assert.strictEqual(seen[1].url, '/api/admin/accounts/geo/disable');
    assert.strictEqual(seen[2].url, '/api/admin/accounts/geo/password');
    assert.ok(seen.every((x) => x.auth === 'Bearer adm'));
  } finally {
    srv.close();
  }
});

test('浏览器 srvprice 会话登录走 /api/auth/srvprice-session', async () => {
  const seen = [];
  const { srv, base } = await server((req, res, body) => {
    seen.push({ url: req.url, body: JSON.parse(body || '{}') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, token: 't', user_name: 'a@b.com',
      auth: 'srvprice-cookie' }));
  });
  try {
    const r = await pub.srvpriceSessionLogin(base, 'srv_session=abc');
    assert.strictEqual(r.auth, 'srvprice-cookie');
    assert.strictEqual(seen[0].url, '/api/auth/srvprice-session');
    assert.deepStrictEqual(seen[0].body, { cookie: 'srv_session=abc' });
  } finally {
    srv.close();
  }
});
