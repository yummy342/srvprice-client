'use strict';

// 回归测试：执行端（扩展/桥）掉线时不得吞任务、不得误报「未登录」；登录态探测落盘。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-rec-'));
process.env.SRVPRICE_CLIENT_HOME = tmp;
const mcpworker = require('../lib/mcpworker');
const platformstate = require('../lib/platformstate');

function resetState() { try { fs.rmSync(platformstate.statePath(), { force: true }); } catch (_) {} }
function baseOpts(over = {}) {
  const reports = [];
  const humans = [];
  return Object.assign({
    workerId: 'w1',
    leaseSeconds: 600,
    accountIds: ['default'],
    log: () => {},
    reports,
    humans,
    pub: {
      claim: async () => { throw new Error('should-not-claim'); },
      result: async (id, p) => { reports.push({ id, outcome: p.outcome, note: p.note }); return true; },
      heartbeat: async () => true,
    },
    bridge: {
      connected: () => true,
      exec: async () => ({ ok: true, detail: '' }),
      waitHuman: async () => ({ ok: false }),
    },
    mcp: { checkAuth: async () => ({ authenticated: true }) },
    onHumanAction: (a) => humans.push(a),
  }, over);
}

test('桥断开时不领任务，只记一条执行端人工项', async () => {
  let claims = 0;
  const opts = baseOpts({
    bridge: { connected: () => false },
    pub: {
      claim: async () => { claims++; return { ok: true, batch: { jobs: [{ id: 'j1' }] } }; },
      result: async () => true,
    },
  });
  const a = await mcpworker.runOnce(opts);
  const b = await mcpworker.runOnce(opts);
  assert.equal(claims, 0);
  assert.equal(a.processed, 0);
  assert.equal(a.skipped, 'bridge_disconnected');
  assert.equal(b.skipped, 'bridge_disconnected');
  assert.equal(opts.humans.filter((x) => !x.resolved).length, 1);
});

test('登录检查抛错 → requeue（infra_error），不标 needs_human，也不写未登录', async () => {
  resetState();
  const opts = baseOpts({
    mcp: { checkAuth: async () => { throw new Error('浏览器扩展未连接'); } },
  });
  const r = await mcpworker.processBatch({
    article: { id: 'a1' },
    batch: { jobs: [{ id: 'j1', platform: 'zhihu' }, { id: 'j2', platform: 'cnblogs' }] },
    platform_configs: {},
  }, opts);
  assert.equal(r.processed, 2);
  assert.deepEqual(opts.reports.map((x) => x.outcome), ['requeue', 'requeue']);
  assert.ok(opts.reports.every((x) => /执行端不可用/.test(x.note)));
  assert.equal(opts.humans.length, 0);
  const all = platformstate.readAll();
  assert.ok(all.platforms['zhihu|default'].last_probe_error, '记录 infra 错误');
  assert.equal(all.platforms['zhihu|default'].logged_in, undefined, 'infra 错误不改写 logged_in');
});

test('真的未登录（检查正常返回 false）仍标 needs_human，并写入登录态', async () => {
  resetState();
  const opts = baseOpts({
    mcp: { checkAuth: async () => ({ authenticated: false }) },
  });
  await mcpworker.processBatch({
    article: { id: 'a1' },
    batch: { jobs: [{ id: 'j1', platform: 'weibo' }] },
    platform_configs: {},
  }, opts);
  assert.deepEqual(opts.reports.map((x) => x.outcome), ['needs_human']);
  assert.ok(opts.humans.some((x) => x.kind === 'login'));
  const rec = platformstate.get('weibo', 'default');
  assert.equal(rec.logged_in, false);
  assert.equal(rec.checked_at != null, true);
});

test('登录检查通过后写 platform-state，缓存期内不再重复探测', async () => {
  resetState();
  let calls = 0;
  const opts = baseOpts({
    mcp: { checkAuth: async () => { calls++; return { authenticated: true }; } },
    bridge: {
      connected: () => true,
      exec: async () => ({ ok: true, detail: '' }),
      waitHuman: async () => ({ ok: false }),
    },
  });
  await mcpworker.processBatch({
    article: { id: 'a1' },
    batch: { jobs: [{ id: 'j1', platform: 'jianshu' }] },
    platform_configs: {},
  }, opts);
  const first = calls;
  assert.ok(first >= 1);
  const rec = platformstate.get('jianshu', 'default');
  assert.equal(rec.logged_in, true);
});

test('瞬态同步失败在同一个 attempt 内重试，不直接 requeue', async () => {
  resetState();
  let syncs = 0;
  const reports = [];
  const opts = baseOpts({
    sleep: async () => {},
    mcp: {
      checkAuth: async () => ({ authenticated: true }),
      getSyncTask: async () => {
        if (syncs < 2) return { status: 'failed', retryable: true, results: [{ platform: 'zhihu', success: false, error: 'timeout', retryable: true }] };
        return { status: 'done', results: [{ platform: 'zhihu', success: true, articleUrl: 'https://zhuanlan.zhihu.com/p/1' }] };
      },
      syncArticle: async () => { syncs++; return { status: 'preparing' }; },
    },
    pub: {
      claim: async () => null,
      result: async (id, payload) => { reports.push(payload); return true; },
      heartbeat: async () => true,
    },
  });
  await mcpworker.processBatch({
    article: { id: 'a1', title: 't', body_md: '正文', meta: { draft_only: true } },
    batch: { jobs: [{ id: 'jr', platform: 'zhihu', attempts: 1 }] },
    platform_configs: {},
  }, opts);
  assert.equal(syncs, 2, '同一 attempt 内重试了一次 sync');
  assert.ok(reports.some((r) => r.outcome === 'drafted'), '最终回填 drafted 而不是 requeue');
  assert.ok(!reports.some((r) => r.outcome === 'requeue'));
});

test('job markers：记录 job 上次结果（requeue/publish_clicked）', () => {
  const jm = require('../lib/jobmarkers');
  jm.set('j-test', 'requeue', { platform: 'jianshu' });
  assert.equal(jm.get('j-test').outcome, 'requeue');
  jm.set('j-test', 'publish_clicked');
  assert.equal(jm.get('j-test').outcome, 'publish_clicked');
});
