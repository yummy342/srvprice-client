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
    generate: async () => ({
      ok: true,
      markdown: '---\ntitle: 生成稿\nslug: srvprice\nqid: qgen-builtin\n---\n\n正文内容。\n',
      manifest: { generator: 'client-llm', qid: 'qgen-builtin' },
    }),
    entitlementApi: {
      reserve: async () => ({ ok: true, status: 'reserved', consumed: true,
                              entitlement: { free_remaining: 9 } }),
      commit: async () => ({ ok: true, status: 'committed',
                             entitlement: { articles_used: 1, free_remaining: 9 } }),
      refund: async () => ({ ok: true, status: 'refunded',
                             entitlement: { articles_used: 0, free_remaining: 10 } }),
    },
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

test('--new 不接受手写正文（--file/--body）', async () => {
  const d = fakeDeps();
  const r = await marketing.run({ new: true, file: mdFile(), platforms: 'zhihu', product: '产品' }, d);
  assert.strictEqual(r.status, 'needs_input');
  assert.ok(r.questions.some((q) => q.includes('不接受')));
});

test('--new 默认走客户端内置写作器（无需外部生成器）', async () => {
  const d = fakeDeps();
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'done', JSON.stringify(r));
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.artifacts.generation.generator, 'client-llm');
});

test('免费额度用完：needs_human + 付费链接，不生成', async () => {
  const d = fakeDeps({
    entitlementApi: {
      reserve: async () => ({ ok: false, error: 'quota_exhausted',
        entitlement: { upgrade: { url: 'https://www.srvprice.com/account#plan' } } }),
      commit: async () => ({ ok: true }), refund: async () => ({ ok: true }),
    },
  });
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'needs_human');
  assert.strictEqual(r.human_actions[0].kind, 'upgrade');
  assert.ok(r.human_actions[0].url.includes('account#plan'));
  assert.strictEqual(d.calls.publish, 0);
});

test('没有 srvprice 会话：needs_human 登录，不生成', async () => {
  const d = fakeDeps({
    entitlementApi: {
      reserve: async () => ({ ok: false, error: 'no_session' }),
      commit: async () => ({ ok: true }), refund: async () => ({ ok: true }),
    },
  });
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'needs_human');
  assert.strictEqual(r.human_actions[0].kind, 'login');
  assert.strictEqual(d.calls.publish, 0);
});

test('生成失败会 refund，不消耗免费额度', async () => {
  let refunded = 0;
  const d = fakeDeps({
    generate: async () => ({ ok: false, error: 'writer failed' }),
    entitlementApi: {
      reserve: async () => ({ ok: true, entitlement: { free_remaining: 9 } }),
      commit: async () => ({ ok: true }),
      refund: async () => { refunded += 1; return { ok: true, entitlement: { free_remaining: 10 } }; },
    },
  });
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(refunded, 1);
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.entitlement_reserved, false);
});

test('--new 写作 key 未就绪时停在人工门', async () => {
  const d = fakeDeps({
    generate: async () => ({ ok: false, error: 'no_llm_key',
                             human: { kind: 'login', platform: 'freemodel', message: '先登录 alli', url: 'https://alli.website' } }),
  });
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'needs_human');
  assert.ok(r.human_actions.some((a) => a.platform === 'freemodel'));
});

test('--new 走生成器并要求 draft.manifest.json', async () => {
  const helper = path.join(HOME, 'gen-ok.js');
  fs.writeFileSync(helper, [
    "const fs=require('fs');",
    "fs.writeFileSync(process.env.MARKETING_OUT, '# 生成稿\\n\\n正文内容。');",
    "fs.writeFileSync(process.env.MARKETING_MANIFEST, JSON.stringify({generator:'easel',qid:'qgen-ok'}));",
  ].join('\n'));
  const d = fakeDeps();
  const r = await marketing.run({
    new: true, draftCmd: `"${process.execPath}" "${helper}"`,
    platforms: 'zhihu', product: '产品', confirm: true,
  }, d);
  assert.strictEqual(r.status, 'done', JSON.stringify(r));
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.artifacts.generation.qid, 'qgen-ok');
});

test('--new 生成器没有清单时失败，不接收手写稿', async () => {
  const helper = path.join(HOME, 'gen-noman.js');
  fs.writeFileSync(helper, "require('fs').writeFileSync(process.env.MARKETING_OUT, '# 无清单稿\\n\\n正文。');");
  const d = fakeDeps();
  const r = await marketing.run({
    new: true, draftCmd: `"${process.execPath}" "${helper}"`,
    platforms: 'zhihu', product: '产品', confirm: true,
  }, d);
  assert.strictEqual(r.status, 'failed');
  assert.ok(String(r.plain_message).includes('管路清单'));
});

test('营销设置：两个 key 存本地 secrets 且展示打码', () => {
  const mc = require('../lib/marketing_config');
  mc.setLlm({ key: 'sk-llm-123456789' });
  mc.setImage({ key: 'sk-img-123456789' });
  const st = mc.status();
  assert.strictEqual(st.llm.configured, true);
  assert.strictEqual(st.image.configured, true);
  assert.notStrictEqual(st.llm.key, 'sk-llm-123456789');
  assert.notStrictEqual(st.image.key, 'sk-img-123456789');
  assert.strictEqual(mc.llm().key, 'sk-llm-123456789');
  assert.strictEqual(mc.image().key, 'sk-img-123456789');
});

test('--new 正文无图时用设置里的生图 key 自动配一张', async () => {
  const d = fakeDeps({
    generateImage: async ({ outPath }) => {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, 'jpg');
      return { ok: true, path: outPath, bytes: 3 };
    },
  });
  const r = await marketing.run({ new: true, platforms: 'zhihu', product: '产品', confirm: true }, d);
  assert.strictEqual(r.status, 'done', JSON.stringify(r));
  const state = marketing.loadState(r.run_id);
  assert.strictEqual(state.artifacts.assets.body_images, 1);
  assert.ok(fs.readFileSync(state.artifacts.draft, 'utf8').includes('gen1.jpg'));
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
