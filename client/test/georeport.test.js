'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const geo = require('../lib/georeport');

const SAMPLE_PROJECT = {
  slug: 'demo',
  brand: { name: 'Demo 站', site: 'https://demo.example' },
  market: 'cn',
  audit: { avg_score: 88.5, page_count: 10, grade_distribution: { A: 9, C: 1 } },
  tasks: [
    { id: 'T-1', status: 'done', acceptance: { type: 'auto' } },
    { id: 'T-2', status: 'todo', acceptance: { type: 'manual' } },
  ],
  verify_history: [{ date: '2026-12-31', pass: 2, fail: 0, manual: 1 }],
  analytics: {
    latest_date: '2026-12-31',
    sample_stats: { collected: 20, valid: 10, unprompted: 9 },
    health: { score: 12.5, subs: { mention: 0.25, cite: 0.1, channel: 0.2, content: 0.5, fact: null } },
    trend: [{ date: '2026-12-31', mention: 0.25, cite: 0.1, samples: 10 }],
    engines: [{ platform: 'glm', label: '智谱GLM', samples: 4, mention: 0.25, cite_share: null }],
    monitor: { every_days: 7, next_run: '2027-01-07' },
  },
  blueprint: { coverage: { channel_total: 11, channel_covered: 2, content_total: 4, content_done: 1 } },
  deliverables_files: ['1-诊断报告.html'],
};

const SAMPLE_PUBLISH = {
  publishers: [],
  records: [
    { platform: 'zhihu', state: 'published', url: 'https://zhuanlan.zhihu.com/p/1' },
    { platform: 'jianshu', state: 'draft', url: '' },
    { platform: 'weibo', state: 'failed', url: '' },
  ],
};

test('summarize + formatText: 摘要口径正确', () => {
  const s = geo.summarize(SAMPLE_PROJECT, SAMPLE_PUBLISH);
  assert.strictEqual(s.audit.avg_score, 88.5);
  assert.strictEqual(s.tickets.total, 2);
  assert.strictEqual(s.tickets.auto_verifiable, 1);
  assert.deepStrictEqual(s.tickets.by_status, { done: 1, todo: 1 });
  assert.strictEqual(s.verify_latest.date, '2026-12-31');
  assert.strictEqual(s.publish.total, 3);
  assert.strictEqual(s.publish.published_with_url, 1);
  assert.deepStrictEqual(s.publish.by_state, { published: 1, draft: 1, failed: 1 });
  const text = geo.formatText(s);
  assert.ok(text.includes('均分 88.5'));
  assert.ok(text.includes('通过 2 / 未达标 0 / 待人工 1'));
  assert.ok(text.includes('提及 25%'));
  assert.ok(text.includes('智谱GLM 4 样本 25%'));
  assert.ok(text.includes('周期复跑  每 7 天 · 下次 2027-01-07'));
  assert.ok(text.includes('published 1'));
  assert.ok(text.includes('渠道覆盖 2/11'));
});

test('pct: null/undefined 显示 — 而不是 0%', () => {
  const proj = Object.assign({}, SAMPLE_PROJECT, {
    analytics: Object.assign({}, SAMPLE_PROJECT.analytics, {
      health: { score: null, subs: { mention: null, cite: undefined, channel: 0, content: 0.5 } },
    }),
  });
  const text = geo.formatText(geo.summarize(proj, SAMPLE_PUBLISH));
  assert.ok(text.includes('提及 —'));
  assert.ok(text.includes('引用 —'));
  assert.ok(text.includes('渠道 0%'));
  assert.ok(!text.includes('提及 0%'));
});

test('report: 非法 slug 直接拒绝（不触网/不拼 shell）', async () => {
  const r = await geo.report({ slug: 'bad slug!; rm -rf /' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /slug 不合法/);
});

test('fetchPayload 直连通道: XGEO_BASE + XGEO_TOKEN（X-Xgeo-Token 头）', async () => {
  let seenToken = null;
  const srv = http.createServer((req, res) => {
    seenToken = req.headers['x-xgeo-token'] || null;
    if (req.headers['x-xgeo-token'] !== 'tk1') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url === '/api/p/demo') { res.end(JSON.stringify(SAMPLE_PROJECT)); return; }
    if (req.url === '/api/publish/demo') { res.end(JSON.stringify(SAMPLE_PUBLISH)); return; }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const oldBase = process.env.XGEO_BASE;
  const oldTok = process.env.XGEO_TOKEN;
  process.env.XGEO_BASE = 'http://127.0.0.1:' + port;
  process.env.XGEO_TOKEN = 'tk1';
  try {
    const { project, publish } = await geo.fetchPayload({ slug: 'demo' });
    assert.strictEqual(project.slug, 'demo');
    assert.strictEqual(publish.records.length, 3);
    assert.strictEqual(seenToken, 'tk1');
  } finally {
    srv.close();
    if (oldBase === undefined) delete process.env.XGEO_BASE; else process.env.XGEO_BASE = oldBase;
    if (oldTok === undefined) delete process.env.XGEO_TOKEN; else process.env.XGEO_TOKEN = oldTok;
  }
});

test('fetchPayload 远控通道: SRV_REMOTE → /api/exec（命令里带看板 curl）', async () => {
  let checked = { server: null, command: '', auth: '' };
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/exec' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const j = JSON.parse(body || '{}');
        checked = { server: j.server, command: j.command || '', auth: req.headers.authorization || '' };
        res.end(JSON.stringify({
          stdout: JSON.stringify(SAMPLE_PROJECT) + '\n@@GEO-SEP@@\n' + JSON.stringify(SAMPLE_PUBLISH),
          stderr: '', code: 0,
        }));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const tmp = path.join(os.tmpdir(), 'georeport-remote-' + process.pid + '.json');
  fs.writeFileSync(tmp, JSON.stringify({ apiUrl: 'http://127.0.0.1:' + port, token: 'rt' }));
  const oldRemote = process.env.SRV_REMOTE;
  const oldBase = process.env.XGEO_BASE;
  const oldTok = process.env.XGEO_TOKEN;
  process.env.SRV_REMOTE = tmp;
  delete process.env.XGEO_BASE;
  delete process.env.XGEO_TOKEN;
  try {
    const { project, publish } = await geo.fetchPayload({ slug: 'demo', server: 'mkt-ali' });
    assert.strictEqual(project.slug, 'demo');
    assert.strictEqual(publish.records.length, 3);
    assert.strictEqual(checked.server, 'mkt-ali');
    assert.strictEqual(checked.auth, 'Bearer rt');
    assert.ok(checked.command.includes('/api/p/demo'));
    assert.ok(checked.command.includes('/api/publish/demo'));
    assert.ok(checked.command.includes('X-Xgeo-Token'));
  } finally {
    srv.close();
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    if (oldRemote === undefined) delete process.env.SRV_REMOTE; else process.env.SRV_REMOTE = oldRemote;
    if (oldBase === undefined) delete process.env.XGEO_BASE; else process.env.XGEO_BASE = oldBase;
    if (oldTok === undefined) delete process.env.XGEO_TOKEN; else process.env.XGEO_TOKEN = oldTok;
  }
});
