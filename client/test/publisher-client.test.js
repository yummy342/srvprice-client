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
