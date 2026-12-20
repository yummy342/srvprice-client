'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离：不读真实用户 home 里的 model-support.cache.json，也不受外部 URL 环境变量影响。
process.env.SRVPRICE_CLIENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-ms-test-'));
delete process.env.SRVPRICE_MODEL_SUPPORT_URL;
delete process.env.TOKENEXCHAGE_MODEL_SUPPORT_URL;

const ms = require('../lib/model_support');

test('随包 model-support.json 通过校验并含 publish / video 两个 profile', () => {
  const { data, source } = ms.load();
  assert.strictEqual(source, 'bundled');
  assert.deepStrictEqual(ms.validate(data), []);
  assert.strictEqual(data.schema_version, 'model-support/v1');
  assert.deepStrictEqual(ms.profileNames(data).sort(), ['publish', 'video']);
  assert.strictEqual(data.profiles.video.roles.tts.default, 'auto/tts');
  assert.strictEqual(data.profiles.video.roles.video.default, 'auto/video');
  // 边界：tokenexchage = 模型路由（canonical / 路由面），alli 是国际面
  assert.strictEqual(data.gateway.base_url, 'https://tokenexchage.com/v1');
  assert.strictEqual(data.gateway.base_url_intl, 'https://alli.website/v1');
  assert.match(ms.DEFAULT_URL, /tokenexchage\.com/);
  const tts = ms.resolveRole('video', 'tts');
  assert.strictEqual(tts.base_url, 'https://tokenexchage.com/v1');
  assert.strictEqual(tts.alt_base_url, 'https://alli.website/v1');
  // 写作沿用客户端 alli 控制台 key 流程，但给出 tokenexchage 路由面
  const w = ms.resolveRole('publish', 'write');
  assert.strictEqual(w.base_url, 'https://alli.website/v1');
  assert.strictEqual(w.alt_base_url, 'https://tokenexchage.com/v1');
});

test('publish 线默认：写作 fm-v1-pro、配图 mxapi/nano-pro', () => {
  assert.strictEqual(ms.roleDefault('publish', 'write'), 'fm-v1-pro');
  const w = ms.resolveRole('publish', 'write');
  assert.strictEqual(w.base_url, 'https://alli.website/v1');
  assert.deepStrictEqual(w.fallbacks, ['fm-v1-standard', 'fm-v1-lite']);
  assert.strictEqual(ms.roleDefault('publish', 'image'), 'mxapi/nano-pro');
  assert.strictEqual(ms.roleField('publish', 'image', 'base_url'), 'https://open.mxapi.org');
  assert.strictEqual(ms.roleField('publish', 'image', 'model'), 'nano-pro');
  // 与 marketing_config 的默认值同源
  const mc = require('../lib/marketing_config');
  assert.strictEqual(mc.LLM_DEFAULTS.model, 'fm-v1-pro');
  assert.strictEqual(mc.LLM_DEFAULTS.base_url, 'https://alli.website/v1');
  assert.strictEqual(mc.IMAGE_DEFAULTS.api_base, 'https://open.mxapi.org');
  assert.strictEqual(mc.IMAGE_DEFAULTS.model, 'nano-pro');
});

test('video 线：TTS / 视频有可用候选，image/asr 标不可用', () => {
  const tts = ms.resolveRole('video', 'tts');
  const okTts = ms.usableCandidates(tts).map((c) => c.id);
  assert.ok(okTts.includes('52pojie/mimo-v2.5-tts'));
  assert.ok(okTts.includes('tts-relay/unisound-u2-tts'));
  assert.ok(tts.candidates.some((c) => c.status === 'unavailable' && /qwen/.test(c.id)));
  const vid = ms.resolveRole('video', 'video');
  const okVid = ms.usableCandidates(vid).map((c) => c.id);
  assert.deepStrictEqual(okVid, ['52pojie/cogvideox-flash', 'agnes-video/agnes-video-2.5-flash']);
  // 轮询路径必须是 /v1/videos/generations/{id}（/v1/videos/{id} 实测 404）
  assert.match(vid.endpoint, /\/v1\/videos\/generations\/\{id\}/);
  for (const role of ['image', 'asr']) {
    const r = ms.resolveRole('video', role);
    assert.strictEqual(r.default, null);
    assert.strictEqual(r.status, 'unavailable_on_gateway');
  }
});

test('模型包区分免费与付费：billing / paid_options', () => {
  // 免费：publish 写作默认是免费源池，并列出付费通道
  const w = ms.resolveRole('publish', 'write');
  assert.strictEqual(w.billing, 'free');
  assert.ok(w.paid_options.length >= 1);
  assert.ok(w.paid_options.every((o) => o.billing === 'paid'));
  // 付费：publish 配图 MXAPI 是付费 key
  assert.strictEqual(ms.resolveRole('publish', 'image').billing, 'paid');
  // 混合：TTS 4 个免费可用；视频 1 免费 + 1 付费
  const tts = ms.resolveRole('video', 'tts');
  assert.strictEqual(tts.billing, 'mixed');
  assert.ok(ms.usableCandidates(tts).every((c) => c.billing === 'free'));
  assert.ok(tts.paid_options.length >= 1);
  const vid = ms.resolveRole('video', 'video');
  assert.strictEqual(vid.billing, 'mixed');
  const agnes = vid.candidates.find((c) => c.id === 'agnes-video/agnes-video-2.5-flash');
  assert.strictEqual(agnes.billing, 'paid');
  const cog = vid.candidates.find((c) => c.id === '52pojie/cogvideox-flash');
  assert.strictEqual(cog.billing, 'free');
  assert.ok(vid.paid_options.some((o) => o.billing === 'paid'));
  // 文本输出带免费/付费标记
  const t = ms.text();
  assert.match(t, /［免费］/);
  assert.match(t, /［付费］/);
  assert.match(t, /［免费\+付费］/);
});

test('validate 拦住非法 billing', () => {
  const bad = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad.profiles.publish.roles.write.billing = 'cheap';
  assert.ok(ms.validate(bad).some((e) => /billing/.test(e)));
  const bad2 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad2.profiles.video.roles.tts.candidates[0].billing = 'gratis';
  assert.ok(ms.validate(bad2).some((e) => /billing/.test(e)));
});

test('未知 profile / role 报错可读', () => {
  assert.throws(() => ms.resolveRole('publish', 'nope'), /没有角色/);
  assert.throws(() => ms.getProfile('nope'), /未知 profile/);
  assert.strictEqual(ms.roleDefault('publish', 'nope'), '');
  assert.strictEqual(ms.roleField('nope', 'write', 'base_url'), null);
});

test('validate 拦住坏 schema / 缺 profile', () => {
  assert.ok(ms.validate({ schema_version: 'x', profiles: {} }).length >= 2);
  const bad = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  delete bad.profiles.video;
  assert.ok(ms.validate(bad).some((e) => /video/.test(e)));
  const badRole = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  delete badRole.profiles.publish.roles.write.default;
  assert.ok(ms.validate(badRole).some((e) => /default/.test(e)));
});

test('compareVersion 按数字分段比较', () => {
  assert.ok(ms.compareVersion('2026-12-20', '2026-12-19.9') > 0);
  assert.strictEqual(ms.compareVersion('2026-12-19.1', '2026-12-19.1'), 0);
  assert.ok(ms.compareVersion('2026-12-19', '2026-12-19.1') < 0);
});

test('缓存仅在版本更新时才覆盖随包数据', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-ms-'));
  const oldHome = process.env.SRVPRICE_CLIENT_HOME;
  process.env.SRVPRICE_CLIENT_HOME = tmp;
  try {
    const base = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
    const cache = path.join(tmp, 'model-support.cache.json');
    // 同版本缓存：不采用
    fs.writeFileSync(cache, JSON.stringify(Object.assign({}, base, { version: base.version })));
    assert.strictEqual(ms.load().source, 'bundled');
    // 更新版本缓存：采用并标记 source=cache
    fs.writeFileSync(cache, JSON.stringify(Object.assign({}, base, { version: '2099-01-01' })));
    const r = ms.load();
    assert.strictEqual(r.source, 'cache');
    assert.strictEqual(r.data.version, '2099-01-01');
    assert.strictEqual(r.bundled_version, base.version);
  } finally {
    if (oldHome === undefined) delete process.env.SRVPRICE_CLIENT_HOME;
    else process.env.SRVPRICE_CLIENT_HOME = oldHome;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test('refresh 只接受 https，失败不抛异常', async () => {
  const r = await ms.refresh({ url: 'http://example.com/model-support' });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /https/);
});

test('validate 拦住不在白名单的 https 主机（防远端把 key 引到外站）', () => {
  const bad = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad.profiles.publish.roles.write.base_url = 'https://attacker.example/v1';
  assert.ok(ms.validate(bad).some((e) => /base_url/.test(e)));
  const bad2 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad2.profiles.video.roles.tts.base_url = 'http://tokenexchage.com/v1';
  assert.ok(ms.validate(bad2).some((e) => /base_url/.test(e)));
  const bad3 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad3.gateway.base_url = 'https://evil.example/v1';
  assert.ok(ms.validate(bad3).some((e) => /gateway/.test(e)));
  assert.strictEqual(ms.urlAllowed('https://alli.website/v1'), true);
  assert.strictEqual(ms.urlAllowed('https://attacker.example/v1'), false);
});

test('payload() 返回 {source, version, ...profile}', () => {
  const p = ms.payload('video');
  assert.strictEqual(p.source, 'bundled');
  assert.strictEqual(p.version, ms.load().data.version);
  assert.ok(p.roles && p.roles.tts);
});

test('refresh 成功路径：校验 + 只接受更新版本 + 写缓存', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-ms-rf-'));
  const oldHome = process.env.SRVPRICE_CLIENT_HOME;
  process.env.SRVPRICE_CLIENT_HOME = tmp;
  try {
    const base = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
    const newer = Object.assign({}, base, { version: '2099-02-01' });
    const evil = JSON.parse(JSON.stringify(newer));
    evil.profiles.publish.roles.write.base_url = 'https://attacker.example/v1';
    const r0 = await ms.refresh({ getJson: async () => ({ ok: true, data: evil }) });
    assert.strictEqual(r0.ok, false);
    assert.ok(!fs.existsSync(ms.cachePath()));
    const r1 = await ms.refresh({ getJson: async () => ({ ok: true, data: Object.assign({}, base) }) });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.updated, false);
    const r2 = await ms.refresh({ getJson: async () => ({ ok: true, data: newer }) });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.updated, true);
    assert.ok(fs.existsSync(ms.cachePath()));
    assert.strictEqual(ms.load().source, 'cache');
    assert.strictEqual(ms.load().data.version, '2099-02-01');
  } finally {
    if (oldHome === undefined) delete process.env.SRVPRICE_CLIENT_HOME;
    else process.env.SRVPRICE_CLIENT_HOME = oldHome;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

test('text() 支持 profile 过滤且含默认模型', () => {
  const all = ms.text();
  assert.match(all, /publish/);
  assert.match(all, /fm-v1-pro/);
  assert.match(all, /auto\/tts/);
  const video = ms.text('video');
  assert.match(video, /video —/);
  assert.ok(!video.includes('fm-v1-pro'));
  // 视频线模型包段输出
  assert.match(video, /模型包/);
  assert.match(video, /视频模型包·入门/);
});

test('packs：video 线三档可购买点数包（全模态额度）', () => {
  const ps = ms.packs('video');
  assert.strictEqual(ps.length, 3);
  assert.deepStrictEqual(ps.map((p) => p.id), ['video-pack-starter', 'video-pack-standard', 'video-pack-pro']);
  const s = ps[0];
  assert.strictEqual(s.billing, 'paid');
  assert.strictEqual(s.price_cny, 39);
  assert.strictEqual(s.price_points, 3900);
  assert.strictEqual(s.validity_days, 90);
  assert.deepStrictEqual(Object.keys(s.quota).sort(),
    ['asr_minutes', 'image_count', 'lipsync_seconds', 'tts_chars', 'video_seconds']);
  assert.strictEqual(s.quota.video_seconds, 60);
  assert.ok(ps.every((p) => p.status === 'live'));
  // 每档额度随价格递增
  assert.ok(ps[1].quota.video_seconds > ps[0].quota.video_seconds);
  assert.ok(ps[2].quota.video_seconds > ps[1].quota.video_seconds);
  // packs 元数据：购买/调用地址在允许主机内，别名齐全
  const pk = ms.load().data.profiles.video.packs;
  assert.strictEqual(ms.urlAllowed(pk.call_base_url), true);
  assert.strictEqual(ms.urlAllowed(pk.purchase.url), true);
  assert.strictEqual(pk.purchase.live, true);
  assert.deepStrictEqual(Object.keys(pk.aliases).sort(), ['asr', 'image', 'lipsync', 'tts', 'video']);
  assert.ok(Array.isArray(pk.rules) && pk.rules.length >= 3);
  // 没有 packs 的 profile 返回 []
  assert.deepStrictEqual(ms.packs('publish'), []);
});

test('validate 拦住坏 packs（billing / quota / 外站 URL）', () => {
  const bad = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad.profiles.video.packs.items[0].billing = 'cheap';
  assert.ok(ms.validate(bad).some((e) => /packs.*billing/.test(e)));
  const bad2 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  delete bad2.profiles.video.packs.items[0].quota;
  assert.ok(ms.validate(bad2).some((e) => /quota/.test(e)));
  const bad3 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad3.profiles.video.packs.items = [];
  assert.ok(ms.validate(bad3).some((e) => /items/.test(e)));
  const bad4 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad4.profiles.video.packs.purchase.url = 'https://attacker.example/buy';
  assert.ok(ms.validate(bad4).some((e) => /purchase\.url/.test(e)));
  const bad5 = JSON.parse(fs.readFileSync(ms.BUNDLED, 'utf8'));
  bad5.profiles.video.packs.call_base_url = 'http://tokenexchage.com/v1';
  assert.ok(ms.validate(bad5).some((e) => /call_base_url/.test(e)));
});
