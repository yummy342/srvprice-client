'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-web-'));
process.env.SRVPRICE_CLIENT_HOME = HOME;
delete process.env.TAVILY_API_KEY;
delete process.env.TAVILY_API_BASE;
delete process.env.TAVILY_MONTHLY_CAP;
process.env.TAVILY_POLL_MS = '5';

const ws = require('../lib/websearch');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'srvprice-client.js');
const GOOD_KEY = 'tvly-unit-test-key-123456';

function startMock(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => { b += d; });
      req.on('end', () => handler(req, res, b));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

function jsonRes(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

test('web: 未配置 key 时 status 显示未配置，search 返回 web setup 指导（不发起请求）', async () => {
  const st = ws.status();
  assert.strictEqual(st.configured, false);
  const r = await ws.search({ query: 'x' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /web setup/);
});

test('web: setup 保存 key（DPAPI）只显示脱敏；非法格式拒绝', () => {
  assert.throws(() => ws.setKey('bad-key'), /tvly-/);
  ws.setKey(GOOD_KEY);
  const st = ws.status();
  assert.strictEqual(st.configured, true);
  assert.strictEqual(st.key_source, 'local');
  assert.ok(st.key.includes('…'), 'masked');
  assert.ok(!st.key.includes('unit-test-key'));
  assert.strictEqual(ws.getKey().key, GOOD_KEY);
});

test('web: search 调 Tavily /search（Bearer + include_usage）并记本机账本', async () => {
  const got = {};
  const { srv, base } = await startMock((req, res, body) => {
    got.method = req.method; got.url = req.url;
    got.auth = req.headers.authorization; got.body = JSON.parse(body || '{}');
    jsonRes(res, 200, {
      query: 'q',
      results: [{ title: 'T', url: 'https://e.com/', content: 'c', score: 0.9 }],
      usage: { credits: 1 }, request_id: 'rid', response_time: 0.1,
    });
  });
  process.env.TAVILY_API_BASE = base;
  try {
    const before = ws.monthCredits();
    const r = await ws.search({ query: 'hello world', max_results: 3 });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(got.method, 'POST');
    assert.strictEqual(got.url, '/search');
    assert.strictEqual(got.auth, 'Bearer ' + GOOD_KEY);
    assert.strictEqual(got.body.query, 'hello world');
    assert.strictEqual(got.body.search_depth, 'basic');
    assert.strictEqual(got.body.max_results, 3);
    assert.strictEqual(got.body.include_usage, true);
    assert.strictEqual(r.results.length, 1);
    assert.strictEqual(r.results[0].url, 'https://e.com/');
    assert.strictEqual(r.credits, 1);
    assert.strictEqual(ws.monthCredits(), before + 1);
    const entry = ws.ledgerRead().entries.slice(-1)[0];
    assert.strictEqual(entry.tool, 'web_search');
    assert.ok(!JSON.stringify(entry).includes('hello world'), '账本不记 query');
  } finally { srv.close(); delete process.env.TAVILY_API_BASE; }
});

test('web: search advanced=2 credits；news/days/domains 透传；401 记失败不计 credits', async () => {
  const bodies = [];
  let failNext = false;
  const { srv, base } = await startMock((req, res, body) => {
    bodies.push(JSON.parse(body || '{}'));
    if (failNext) return jsonRes(res, 401, { detail: 'Invalid API key' });
    jsonRes(res, 200, { results: [], usage: { credits: 2 } });
  });
  process.env.TAVILY_API_BASE = base;
  try {
    const before = ws.monthCredits();
    const r = await ws.search({ query: 'news q', search_depth: 'advanced', topic: 'news', days: 7, include_domains: ['a.com', 'b.com'] });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(bodies[0].search_depth, 'advanced');
    assert.strictEqual(bodies[0].topic, 'news');
    assert.strictEqual(bodies[0].days, 7);
    assert.deepStrictEqual(bodies[0].include_domains, ['a.com', 'b.com']);
    assert.strictEqual(r.credits, 2);
    assert.strictEqual(ws.monthCredits(), before + 2);

    failNext = true;
    const r2 = await ws.search({ query: 'fail q' });
    assert.strictEqual(r2.ok, false);
    assert.match(r2.error, /401/);
    assert.strictEqual(ws.monthCredits(), before + 2, '失败不记 credits');
  } finally { srv.close(); delete process.env.TAVILY_API_BASE; }
});

test('web: read 调 /extract，截断正文，credits=ceil(成功/5)（API 给 0 时按估算）', async () => {
  let got;
  const { srv, base } = await startMock((req, res, body) => {
    got = JSON.parse(body || '{}');
    jsonRes(res, 200, {
      results: [{ url: 'https://e.com/a', title: 'A', raw_content: 'x'.repeat(2000) }],
      failed_results: [{ url: 'https://e.com/bad', error: 'timeout' }],
      usage: { credits: 0 },
    });
  });
  process.env.TAVILY_API_BASE = base;
  try {
    const r = await ws.read({ urls: ['https://e.com/a', 'https://e.com/bad'], max_chars: 1000 });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(got.urls.length, 2);
    assert.strictEqual(got.extract_depth, 'basic');
    assert.strictEqual(got.include_usage, true);
    assert.strictEqual(r.results[0].content.length, 1000);
    assert.strictEqual(r.results[0].truncated, true);
    assert.strictEqual(r.failed_results.length, 1);
    assert.strictEqual(r.credits, 1);
  } finally { srv.close(); delete process.env.TAVILY_API_BASE; }
});

test('web: read 参数校验（空 / 非 http(s) / 超 20 个）', async () => {
  assert.strictEqual((await ws.read({})).ok, false);
  assert.match((await ws.read({ urls: ['ftp://x'] })).error, /http/);
  assert.match((await ws.read({ urls: ['not a url'] })).error, /URL/);
  const many = Array.from({ length: 21 }, (_, i) => 'https://e.com/' + i);
  assert.match((await ws.read({ urls: many })).error, /20/);
});

test('web: 本月账本超上限时拒绝调用', async () => {
  const f = ws.ledgerFile();
  const keep = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, JSON.stringify({ version: 1, entries: [{ ts: new Date().toISOString(), month: ws.status().month, credits: 1000, tool: 'x' }] }));
  process.env.TAVILY_MONTHLY_CAP = '1000';
  try {
    const r = await ws.search({ query: 'x' });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /超上限/);
  } finally {
    delete process.env.TAVILY_MONTHLY_CAP;
    fs.writeFileSync(f, keep);
  }
});

test('web: research 必须 confirm:true、只允许 mini；轮询到 completed 并预记 110 credits', async () => {
  let posts = 0, gets = 0;
  const { srv, base } = await startMock((req, res) => {
    if (req.method === 'POST' && req.url === '/research') {
      posts++; return jsonRes(res, 200, { status: 'pending', request_id: 'rid-1' });
    }
    if (req.method === 'GET' && req.url === '/research/rid-1') {
      gets++;
      if (gets === 1) return jsonRes(res, 200, { status: 'in_progress' });
      return jsonRes(res, 200, { status: 'completed', content: 'Paris [1]' });
    }
    jsonRes(res, 404, { detail: 'not found' });
  });
  process.env.TAVILY_API_BASE = base;
  try {
    const noConfirm = await ws.research({ input: 'capital of france' });
    assert.strictEqual(noConfirm.ok, false);
    assert.match(noConfirm.error, /confirm/);
    assert.strictEqual(posts, 0);
    const pro = await ws.research({ input: 'x', confirm: true, model: 'pro' });
    assert.strictEqual(pro.ok, false);
    assert.match(pro.error, /mini/);
    assert.strictEqual(posts, 0);

    const before = ws.monthCredits();
    const r = await ws.research({ input: 'capital of france', confirm: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.status, 'completed');
    assert.match(r.content, /Paris/);
    assert.strictEqual(posts, 1);
    assert.ok(gets >= 2);
    assert.strictEqual(ws.monthCredits(), before + 110);
  } finally { srv.close(); delete process.env.TAVILY_API_BASE; }
});

test('web: MCP tools/list 注册 3 个 web 工具；未配 key 时调用返回指导', () => {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-web-nokey-'));
  const env = Object.assign({}, process.env, { SRVPRICE_CLIENT_HOME: emptyHome });
  delete env.TAVILY_API_KEY;
  const r = spawnSync(process.execPath, [BIN, 'mcp', 'serve'], {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'srvprice_web_search', arguments: { query: 'x' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'srvprice_web_research', arguments: { input: 'y' } } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8', env, timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const list = msgs.find((x) => x.id === 1);
  for (const n of ['srvprice_web_search', 'srvprice_web_read', 'srvprice_web_research']) {
    assert.ok(list.result.tools.some((t) => t.name === n), n + ' missing');
  }
  const call = msgs.find((x) => x.id === 2);
  assert.ok(call.result.content[0].text.includes('web setup'));
  const call3 = msgs.find((x) => x.id === 3);
  assert.ok(call3.result.content[0].text.includes('confirm'));
});

test('web: CLI web status 不打印明文 key；缺参数 exit 2', () => {
  const env = Object.assign({}, process.env, { SRVPRICE_CLIENT_HOME: HOME });
  const st = spawnSync(process.execPath, [BIN, 'web', 'status'], { encoding: 'utf8', env });
  assert.strictEqual(st.status, 0, st.stderr);
  const j = JSON.parse(st.stdout);
  assert.strictEqual(j.configured, true);
  assert.ok(!st.stdout.includes(GOOD_KEY), 'CLI 不应打印明文 key');

  const bad = spawnSync(process.execPath, [BIN, 'web', 'search'], { encoding: 'utf8', env });
  assert.strictEqual(bad.status, 2);
  assert.strictEqual(JSON.parse(bad.stdout).ok, false);

  const badRead = spawnSync(process.execPath, [BIN, 'web', 'read', 'ftp://x'], { encoding: 'utf8', env });
  assert.strictEqual(badRead.status, 2);
});

test('web: CLI web setup 从 stdin 读 key（不回显）并存本机', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-web-setup-'));
  const env = Object.assign({}, process.env, { SRVPRICE_CLIENT_HOME: h });
  delete env.TAVILY_API_KEY;
  const r = spawnSync(process.execPath, [BIN, 'web', 'setup'], {
    input: 'tvly-cli-test-key-999999\n', encoding: 'utf8', env, timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.configured, true);
  assert.ok(!r.stdout.includes('tvly-cli-test-key-999999'));
});
