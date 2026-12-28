'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const worker = require('../lib/mcpworker');

const ARTICLE = {
  id: 'a1', title: '文章标题', body_md: '正文',
  cover_url: 'https://example.com/c.jpg', meta: {},
};
const CONFIG = {
  juejin: { name: '掘金', title_max: 100, article_url_re: 'https://juejin\\.cn/post/\\d+' },
};
const BATCH = {
  batch: { article_id: 'a1', jobs: [{ id: 'j1', platform: 'juejin', attempts: 1 }] },
  article: ARTICLE,
  platform_configs: CONFIG,
};

function pubStub(outcomes) {
  return {
    claim: async () => BATCH,
    heartbeat: async () => ({ ok: true }),
    result: async (jid, payload) => { outcomes.push(payload); return { ok: true }; },
    fetchCover: async () => { throw new Error('no cover'); },
  };
}

function mcpStub({ auth = true, task, syncThrows = false } = {}) {
  return {
    checkAuth: async () => (auth ? { authenticated: true } : { authenticated: false }),
    syncArticle: async () => {
      if (syncThrows) throw new Error('sync failed');
      return { status: 'preparing' };
    },
    getSyncTask: async () => task,
  };
}

function baseOpts(over = {}) {
  const outcomes = [];
  return {
    outcomes,
    opts: Object.assign({
      pub: pubStub(outcomes),
      mcp: mcpStub(),
      bridge: { connected: () => true, exec: async () => ({ ok: true }), waitHuman: async () => ({ ok: true }) },
      workerId: 'w1',
      flowsDir: '/nonexistent',
      loadFlow: () => null,
      runFlow: async () => ({ ok: true }),
      verifyUrl: async () => true,
      autoPublish: false,
      sleep: async () => {},
      log: () => {},
      heartbeatMs: 999999,
    }, over),
  };
}

const TASK_DRAFT = {
  status: 'completed',
  results: [{ platform: 'juejin', success: true, articleUrl: 'https://juejin.cn/editor/drafts/1', draftOnly: true }],
};

test('idempotencyKey 稳定且与平台顺序无关', () => {
  const a = worker.idempotencyKey('a1', ['juejin', 'bilibili']);
  const b = worker.idempotencyKey('a1', ['bilibili', 'juejin']);
  assert.equal(a, b);
  assert.ok(a.length <= 128);
});

test('无发布 flow：草稿落库', async () => {
  const { opts, outcomes } = baseOpts({ mcp: mcpStub({ task: TASK_DRAFT }) });
  const r = await worker.processBatch(BATCH, opts);
  assert.equal(r.processed, 1);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, 'drafted');
  assert.match(outcomes[0].note, /juejin\.cn\/editor\/drafts\/1/);
});

test('有 flow 且 URL 命中：published', async () => {
  const exec = async (step) => {
    if (step.do && step.do.action === 'report') {
      return { ok: true, detail: { url: 'https://juejin.cn/post/123' } };
    }
    return { ok: true };
  };
  const { opts, outcomes } = baseOpts({
    mcp: mcpStub({ task: TASK_DRAFT }),
    loadFlow: () => ({ status: 'active', steps: [] }),
    runFlow: async () => ({ ok: true }),
    autoPublish: true,
    bridge: { connected: () => true, exec, waitHuman: async () => ({ ok: true }) },
  });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'published');
  assert.equal(outcomes[0].url, 'https://juejin.cn/post/123');
});

test('meta.auto_publish=false：即使 --auto-publish 也停在草稿', async () => {
  const { opts, outcomes } = baseOpts({
    mcp: mcpStub({ task: TASK_DRAFT }),
    loadFlow: () => ({ status: 'active', steps: [] }),
    runFlow: async () => ({ ok: true }),
    autoPublish: true,
  });
  const batch = {
    batch: BATCH.batch,
    article: Object.assign({}, ARTICLE, { meta: { auto_publish: false } }),
    platform_configs: CONFIG,
  };
  await worker.processBatch(batch, opts);
  assert.equal(outcomes[0].outcome, 'drafted');
});

test('draft 状态的 flow 不被 worker 自动执行', async () => {
  const { opts, outcomes } = baseOpts({
    mcp: mcpStub({ task: TASK_DRAFT }),
    loadFlow: () => ({ status: 'draft', steps: [] }),
    runFlow: async () => ({ ok: true }),
    autoPublish: true,
  });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'drafted');
  assert.match(outcomes[0].note, /flow_not_active/);
});

test('发布 flow 注入封面 URL（cover_url 变量）', async () => {
  let got = null;
  const exec = async (step) => {
    if (step.do && step.do.action === 'report') {
      return { ok: true, detail: { url: 'https://juejin.cn/post/123' } };
    }
    return { ok: true };
  };
  const { opts } = baseOpts({
    mcp: mcpStub({ task: TASK_DRAFT }),
    loadFlow: () => ({
      status: 'active',
      steps: [{ step_id: 'cover', do: { action: 'set_file_input', file_url: '{{cover_url}}' }, verify: { text: '' }, fail_when: {} }],
    }),
    runFlow: async (flow) => { got = flow; return { ok: true }; },
    autoPublish: true,
    bridge: { connected: () => true, exec, waitHuman: async () => ({ ok: true }) },
  });
  await worker.processBatch(BATCH, opts);
  assert.equal(got.steps[0].do.file_url, 'https://example.com/c.jpg');
});

test('简书默认自动发布（不需要 --auto-publish）', async () => {
  const exec = async (step) => {
    if (step.do && step.do.action === 'report') {
      return { ok: true, detail: { url: 'https://www.jianshu.com/p/abc123' } };
    }
    return { ok: true };
  };
  const { opts, outcomes } = baseOpts({
    mcp: mcpStub({ task: {
      status: 'completed',
      results: [{ platform: 'jianshu', success: true, articleUrl: 'https://www.jianshu.com/writer#/notebooks/1/notes/2', draftOnly: true }],
    } }),
    loadFlow: () => ({ status: 'active', steps: [] }),
    runFlow: async () => ({ ok: true }),
    bridge: { connected: () => true, exec, waitHuman: async () => ({ ok: true }) },
  });
  opts.autoPublish = false;
  const batch = {
    batch: { article_id: 'a2', jobs: [{ id: 'j2', platform: 'jianshu', attempts: 1 }] },
    article: ARTICLE,
    platform_configs: { jianshu: { name: '简书', title_max: 100, article_url_re: 'https://www\.jianshu\.com/p/[0-9a-z]+' } },
  };
  await worker.processBatch(batch, opts);
  assert.equal(outcomes[0].outcome, 'published');
  assert.equal(outcomes[0].url, 'https://www.jianshu.com/p/abc123');
});

test('flow 失败：降级 drafted，不猜 URL', async () => {
  const { opts, outcomes } = baseOpts({
    mcp: mcpStub({ task: TASK_DRAFT }),
    loadFlow: () => ({ status: 'active', steps: [] }),
    runFlow: async () => ({ ok: false, reason: 'step_failed' }),
    autoPublish: true,
  });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'drafted');
  assert.match(outcomes[0].note, /未自动发布：flow_failed/);
});

test('未登录：needs_human', async () => {
  const { opts, outcomes } = baseOpts({ mcp: mcpStub({ auth: false, task: TASK_DRAFT }) });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'needs_human');
});

test('MCP 可重试失败：requeue', async () => {
  const task = {
    status: 'completed',
    retryable: true,
    results: [{ platform: 'juejin', success: false, error: '预处理失败', retryable: true }],
  };
  const { opts, outcomes } = baseOpts({ mcp: mcpStub({ task }) });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'requeue');
});

test('actionRequired：needs_human', async () => {
  const task = {
    status: 'completed',
    results: [{ platform: 'juejin', success: true, actionRequired: '扫码验证' }],
  };
  const { opts, outcomes } = baseOpts({ mcp: mcpStub({ task }) });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'needs_human');
});

test('clipTitle 按上限裁剪并补省略号', () => {
  const { clipTitle } = require('../lib/mcpworker');
  assert.equal(clipTitle('短标题', 20), '短标题');
  assert.equal(clipTitle('abc', 1), '…');
  const t = clipTitle('香港服务器和内地服务器怎么选？从备案、速度到续费成本全面讲清楚', 20);
  assert.ok(t.length <= 20);
  assert.ok(t.endsWith('…'));
  assert.equal(clipTitle('域名怎么选、注册后能改吗？代持和过户一次说清楚', 25), '域名怎么选、注册后能改吗？代持和过户一次说清楚');
});

test('extPlatform 支持 publisher→扩展平台映射', () => {
  const { extPlatform } = require('../lib/mcpworker');
  assert.equal(extPlatform({ platform: 'wechat_draft' }, { wechat_draft: { mcp_id: 'wechat' } }), 'wechat');
  assert.equal(extPlatform({ platform: 'zhihu' }, { zhihu: {} }), 'zhihu');
});

test('sanitizeMarkdown 去掉相对图片，保留 http 图片', () => {
  const { sanitizeMarkdown } = require('../lib/mcpworker');
  const md = '正文A\n\n![图](assets/c1.png)\n\n正文B\n\n![远程](https://x.com/a.png)\n\n\n\n正文C';
  const out = sanitizeMarkdown(md);
  assert.ok(!out.includes('assets/c1.png'));
  assert.ok(out.includes('https://x.com/a.png'));
  assert.ok(!/\n{3}/.test(out));
});

test('sanitizeMarkdown 把本地配图转成 data URI', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { sanitizeMarkdown } = require('../lib/mcpworker');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-'));
  fs.mkdirSync(path.join(dir, 'assets'));
  // 1x1 png
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5f0000000049454e44ae426082', 'hex');
  fs.writeFileSync(path.join(dir, 'assets', 'c1.png'), png);
  const out = sanitizeMarkdown('A\n\n![图](assets/c1.png)\n\nB', dir);
  assert.ok(out.includes('data:image/png;base64,'));
  assert.ok(!out.includes('assets/c1.png'));
});

test('meta.draft_only 阻止 MCP 路径自动发布（publish --draft-only）', async () => {
  const { opts, outcomes } = baseOpts({
    autoPublish: true,
    loadFlow: () => ({ id: 'juejin.publish', version: 2, status: 'active', steps: [] }),
  });
  let flowed = false;
  opts.runFlow = async () => { flowed = true; return { ok: true }; };
  opts.mcp = mcpStub({ task: TASK_DRAFT });
  opts.pub = pubStub(outcomes);
  const batch = JSON.parse(JSON.stringify(BATCH));
  batch.article.meta = { draft_only: true };
  opts.pub.claim = async () => batch;

  await worker.processBatch(batch, opts);
  assert.equal(flowed, false, '不应执行发布 flow');
  const last = outcomes[outcomes.length - 1];
  assert.equal(last.outcome, 'drafted');
  assert.match(String(last.note || ''), /draft_only/);
});

test('不同 MCP id 的平台标题上限按 publisher 平台计算（wechat_draft=60）', async () => {
  const cfgs = { wechat_draft: { mcp_id: 'wechat', name: '微信', title_max: 60 } };
  let seen = '';
  const { opts } = baseOpts({
    autoPublish: false,
    loadFlow: () => null,
  });
  opts.pub.claim = async () => ({
    batch: { article_id: 'a1', jobs: [{ id: 'j1', platform: 'wechat_draft', attempts: 1 }] },
    article: { id: 'a1', title: '一'.repeat(120), body_md: '正文', meta: {} },
    platform_configs: cfgs,
  });
  let taskCalls = 0;
  opts.mcp = {
    checkAuth: async () => ({ authenticated: true }),
    syncArticle: async ({ article }) => { seen = article.title; return { status: 'preparing' }; },
    getSyncTask: async () => {
      taskCalls += 1;
      return taskCalls === 1 ? null : {
        status: 'completed',
        results: [{ platform: 'wechat', success: true, articleUrl: 'https://mp.weixin.qq.com/x' }],
      };
    },
  };
  await worker.processBatch({
    batch: { article_id: 'a1', jobs: [{ id: 'j1', platform: 'wechat_draft', attempts: 1 }] },
    article: { id: 'a1', title: '一'.repeat(120), body_md: '正文', meta: {} },
    platform_configs: cfgs,
  }, opts);
  assert.ok(seen, '应调用 syncArticle');
  assert.ok([...seen].length <= 60, `标题应 <=60，实际 ${[...seen].length}`);
});

test('uploadInlineImages 把 data URI 换成平台上传后的 http URL', async () => {
  const calls = [];
  const opts = {
    log: () => {},
    _inlineImageCache: new Map(),
    mcp: { uploadImage: async (b64, mime, platform) => {
      calls.push({ b64, mime, platform });
      return { url: 'https://i0.hdslb.com/bfs/article/x.jpg' };
    } },
  };
  const md = '前文\n\n![配图](data:image/jpeg;base64,QUJD)\n\n后文';
  const out = await worker.uploadInlineImages(md, 'bilibili', opts);
  assert.match(out, /!\[配图\]\(https:\/\/i0\.hdslb\.com\/bfs\/article\/x\.jpg\)/);
  assert.ok(!out.includes('data:image'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].platform, 'bilibili');
  assert.equal(calls[0].mime, 'image/jpeg');
  // 同一图再次出现：缓存命中，不重复上传
  const out2 = await worker.uploadInlineImages(md, 'bilibili', opts);
  assert.equal(calls.length, 1);
  assert.ok(out2.includes('hdslb.com'));
});

test('uploadInlineImages 上传失败保留 data URI 不抛错', async () => {
  const opts = {
    log: () => {},
    mcp: { uploadImage: async () => { throw new Error('no image_upload'); } },
  };
  const md = '![x](data:image/png;base64,QUJD)';
  const out = await worker.uploadInlineImages(md, 'jianshu', opts);
  assert.equal(out, md);
});

test('无 data URI 时原样返回且不调用上传', async () => {
  let called = 0;
  const opts = { log: () => {}, mcp: { uploadImage: async () => { called += 1; return {}; } } };
  const md = '![x](https://example.com/a.png)';
  assert.equal(await worker.uploadInlineImages(md, 'bilibili', opts), md);
  assert.equal(called, 0);
});

// ---- 2026-12-17 清单修复回归 ----

test('失败结果只在 r.failure.retryable 里标可重试 → requeue（不直接 failed）', async () => {
  const task = {
    status: 'completed',
    results: [{
      platform: 'juejin', success: false, error: 'Tab load timeout',
      failure: { kind: 'network', retryable: true, action: 'requeue' },
    }],
  };
  const { opts, outcomes } = baseOpts({ mcp: mcpStub({ task }) });
  await worker.processBatch(BATCH, opts);
  assert.equal(outcomes[0].outcome, 'requeue');

  // attempts 已到上限 → 才落到 failed
  const batchMax = {
    batch: { article_id: 'a1', jobs: [{ id: 'j2', platform: 'juejin', attempts: 3 }] },
    article: ARTICLE, platform_configs: CONFIG,
  };
  const second = baseOpts({ mcp: mcpStub({ task }) });
  await worker.processBatch(batchMax, second.opts);
  assert.equal(second.outcomes[0].outcome, 'failed');
});

test('登录成功后自动保存 cookie 包（cookies/accounts/<id>/state.json）', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-login-cookie-'));
  const old = process.env.SRVPRICE_CLIENT_HOME;
  process.env.SRVPRICE_CLIENT_HOME = tmp;
  try {
    const actions = [];
    let n = 0;
    const bridge = {
      connected: () => true,
      exec: async (step) => {
        const a = step && step.do && step.do.action;
        actions.push(a);
        if (a === 'cookies_export') {
          return { ok: true, detail: { cookies: [{ domain: '.juejin.cn', name: 'sessionid', value: 'abcdef123456' }] } };
        }
        return { ok: true };
      },
      waitHuman: async () => ({ ok: true }),
    };
    const mcp = {
      checkAuth: async () => ({ authenticated: (++n) >= 2 }),
      syncArticle: async () => ({ status: 'preparing' }),
      getSyncTask: async () => TASK_DRAFT,
    };
    const { opts } = baseOpts({ mcp, bridge });
    await worker.processBatch(BATCH, opts);
    assert.ok(actions.includes('cookies_export'), '登录成功后应调用 cookies_export');
    const accDir = path.join(tmp, 'cookies', 'accounts');
    const packs = fs.readdirSync(accDir);
    assert.equal(packs.length, 1);
    const st = JSON.parse(fs.readFileSync(path.join(accDir, packs[0], 'state.json'), 'utf8'));
    assert.equal(st.cookies.length, 1);
    assert.ok(st.platforms['.juejin.cn']);
  } finally {
    if (old === undefined) delete process.env.SRVPRICE_CLIENT_HOME;
    else process.env.SRVPRICE_CLIENT_HOME = old;
  }
});

test('waitHuman: prompt 注入失败但有 autoCheck → 继续轮询直到登录成功（不提前 prompt_failed）', async () => {
  const { makeWaitHuman } = require('../lib/humangate');
  const exec = async (step) => {
    const a = step && step.do && step.do.action;
    if (a === 'prompt') return { ok: false, error: 'inject failed' };
    if (a === 'ack_status') return { ok: true, detail: { acked: false } };
    return { ok: true };
  };
  const wait = makeWaitHuman(exec);
  let n = 0;
  const r = await wait(
    { step_id: 'login-t', login_wall: { message: 'm', timeout_ms: 5000 } },
    { reason: 'login_wall', autoCheck: async () => (++n >= 2) },
  );
  assert.equal(r.ok, true);
  assert.equal(r.via, 'auto_check');
});

test('waitHuman: prompt 注入失败且无 autoCheck → 立即 prompt_failed', async () => {
  const { makeWaitHuman } = require('../lib/humangate');
  const exec = async (step) => {
    if (step && step.do && step.do.action === 'prompt') return { ok: false, error: 'inject failed' };
    return { ok: true };
  };
  const wait = makeWaitHuman(exec);
  const r = await wait({ step_id: 'g1' }, { reason: 'human_gate' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'prompt_failed');
});

test('aliyun 无条件不带封面（有公网 cover_url 也不带）；其他平台照常带', async () => {
  const synced = [];
  const runFor = async (platform, cfgs, taskResults) => {
    let calls = 0;
    const { opts } = baseOpts({ autoPublish: false, loadFlow: () => null });
    opts.mcp = {
      checkAuth: async () => ({ authenticated: true }),
      syncArticle: async ({ article }) => { synced.push(article); return { status: 'preparing' }; },
      getSyncTask: async () => {
        calls += 1;
        return calls === 1 ? null : { status: 'completed', results: taskResults };
      },
    };
    await worker.processBatch({
      batch: { article_id: 'ac1', jobs: [{ id: 'jc1', platform, attempts: 1 }] },
      article: { id: 'ac1', title: '标题', body_md: '正文', cover_url: 'https://example.com/c.jpg', meta: {} },
      platform_configs: cfgs,
    }, opts);
  };
  await runFor('aliyun',
    { aliyun: { name: '阿里云', title_max: 100, article_url_re: 'https://developer\.aliyun\.com/article/\d+' } },
    [{ platform: 'aliyun', success: true, articleUrl: 'https://developer.aliyun.com/article/1', draftOnly: true }]);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].cover, undefined, 'aliyun 有 cover_url 也不应带封面');
  synced.length = 0;
  await runFor('juejin', CONFIG, [TASK_DRAFT.results[0]]);
  assert.equal(synced.length, 1);
  assert.equal(synced[0].cover, 'https://example.com/c.jpg', '其他平台有公网 cover_url 照常带封面');
});
