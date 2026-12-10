'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-mk-'));
process.env.SRVPRICE_CLIENT_HOME = HOME;

const marketing = require('../lib/marketing');

function mdFile() {
  const p = path.join(HOME, `draft-${Math.random().toString(16).slice(2)}.md`);
  fs.writeFileSync(p, '# 测试推广稿\n\n这是正文。\n');
  return p;
}

function fakeDeps(over = {}) {
  const calls = { publish: 0, status: 0 };
  const d = {
    getStatus: async () => {
      calls.status += 1;
      return {
        services: { chrome: { extension_loaded: true } },
        platforms: { zhihu: { authenticated: true }, csdn: { authenticated: true } },
      };
    },
    publish: async () => {
      calls.publish += 1;
      return { ok: true, jobs: [{ platform: 'zhihu', status: 'drafted', url: 'https://example.com/a' }] };
    },
    verifyUrl: async () => true,
  };
  Object.assign(d, over);
  d.calls = calls;
  return d;
}

test('intake 缺信息返回 needs_input，不执行后续步骤', async () => {
  const d = fakeDeps();
  const r = await marketing.run({ platforms: 'zhihu', product: 'x' }, d);
  assert.strictEqual(r.status, 'needs_input');
  assert.strictEqual(r.step, 'intake');
  assert.ok(r.questions.length >= 1);
  assert.strictEqual(d.calls.publish, 0);
});

test('完整管路：preview 确认后 submit/verify/report，全部落盘', async () => {
  const d = fakeDeps();
  const r = await marketing.run({
    file: mdFile(), platforms: 'zhihu', product: '产品', audience: '开发者',
    confirm: true, draftOnly: true,
  }, d);
  assert.strictEqual(r.status, 'done', JSON.stringify(r));
  assert.strictEqual(d.calls.publish, 1);
  const state = marketing.loadState(r.run_id);
  for (const id of ['intake', 'facts', 'draft', 'assets', 'preview', 'login', 'submit', 'verify', 'report']) {
    assert.strictEqual(state.steps[id].status, 'done', id);
  }
  assert.ok(fs.existsSync(state.artifacts.report));
});

test('preview 未确认停在人工门，resume --confirm 后继续', async () => {
  const d = fakeDeps();
  const r1 = await marketing.run({ file: mdFile(), platforms: 'zhihu', product: '产品', draftOnly: true }, d);
  assert.strictEqual(r1.status, 'needs_human');
  assert.strictEqual(r1.step, 'preview');
  assert.strictEqual(d.calls.publish, 0);
  const r2 = await marketing.run({ resume: r1.run_id, confirm: true }, d);
  assert.strictEqual(r2.status, 'done', JSON.stringify(r2));
  assert.strictEqual(d.calls.publish, 1);
});

test('平台未登录时停在 login 人工门，不提交', async () => {
  const d = fakeDeps({
    getStatus: async () => ({
      services: { chrome: { extension_loaded: true } },
      platforms: { zhihu: { authenticated: false } },
    }),
  });
  const r = await marketing.run({
    file: mdFile(), platforms: 'zhihu', product: '产品', confirm: true, draftOnly: true,
  }, d);
  assert.strictEqual(r.status, 'needs_human');
  assert.strictEqual(r.step, 'login');
  assert.ok(r.human_actions.some((a) => a.platform === 'zhihu'));
  assert.strictEqual(d.calls.publish, 0);
});

test('published 页回抓失败会记 url_failed，不冒充成功', async () => {
  const d = fakeDeps({
    publish: async () => ({
      ok: true,
      jobs: [{ platform: 'zhihu', status: 'published', url: 'https://example.com/broken' }],
    }),
    verifyUrl: async () => false,
  });
  const r = await marketing.run({
    file: mdFile(), platforms: 'zhihu', product: '产品', confirm: true, draftOnly: true,
  }, d);
  assert.strictEqual(r.status, 'done');
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.verify.items[0].verify, 'url_failed');
});

test('正文相对图片转绝对路径，发布腿可内联', async () => {
  const img = path.join(HOME, 'pic.png');
  fs.writeFileSync(img, 'png');
  const md = path.join(HOME, 'with-img.md');
  fs.writeFileSync(md, '# 带图稿\n\n![](pic.png)\n');
  const d = fakeDeps();
  const r = await marketing.run({ file: md, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'done', JSON.stringify(r));
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.artifacts.assets.body_images, 1);
  const draft = fs.readFileSync(state.artifacts.draft, 'utf8');
  assert.ok(draft.includes(path.resolve(HOME, 'pic.png')), draft);
});

test('默认 account 自动采用本机 worker 的 account_ids', async () => {
  let argv = null;
  const d = fakeDeps({
    getStatus: async () => ({
      services: { chrome: { extension_loaded: true }, worker: { account_ids: ['acc2'] } },
      platforms: { zhihu: { authenticated: true } },
    }),
    publish: async (args) => {
      argv = args;
      return { ok: true, jobs: [{ platform: 'zhihu', status: 'drafted', url: null }] };
    },
  });
  await marketing.run({ file: mdFile(), platforms: 'zhihu', product: '产品', confirm: true }, d);
  const i = argv.indexOf('--account-id');
  assert.notStrictEqual(i, -1);
  assert.strictEqual(argv[i + 1], 'acc2');
});

test('resume 不把 --publish 冲回 draft-only', async () => {
  let argv = null;
  const d = fakeDeps({ publish: async (args) => { argv = args; return { ok: true, jobs: [{ platform: 'zhihu', status: 'published', url: 'https://example.com/x' }] }; } });
  const r1 = await marketing.run({ file: mdFile(), platforms: 'zhihu', product: '产品', draftOnly: false }, d);
  assert.strictEqual(r1.status, 'needs_human');
  const r2 = await marketing.run({ resume: r1.run_id, confirm: true }, d);
  assert.strictEqual(r2.status, 'done');
  assert.ok(!argv.includes('--draft-only'));
});

test('draft-only 默认传给 publish（不静默自动发布）', async () => {
  let argv = null;
  const d = fakeDeps({ publish: async (args) => { argv = args; return { ok: true, jobs: [{ platform: 'zhihu', status: 'drafted', url: null }] }; } });
  await marketing.run({ file: mdFile(), platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.ok(argv.includes('--draft-only'));
});
