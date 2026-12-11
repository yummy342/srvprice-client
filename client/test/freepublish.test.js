'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const freepub = require('../lib/freepublish');

// 固定 claims：不读本机 %LOCALAPPDATA%，换机器/CI 结果一致
const CLAIMS = [{
  at: '2026-12-03T00:00:00.000Z',
  results: [
    { vendor: 'qiniu', mode: 'claim', status: 'ineligible', url: 'https://www.qiniu.com/ai/promotion/invite', label: '七牛云 AI 推理', evidence: '' },
    { vendor: 'bailian', mode: 'inspect', status: 'inspected', url: 'https://bailian.console.aliyun.com/cn-beijing/costing-balance/free-quota', label: '阿里云百炼', evidence: '' }
  ]
}];
const MISSING_SNAPSHOT = path.join(__dirname, '__no_snapshot__.json');
const buildDoc = () => freepub.build({ claims: CLAIMS, snapshot: MISSING_SNAPSHOT });

test('freepublish：canonical 生成与校验', () => {
  const doc = buildDoc();
  assert.strictEqual(doc.schema_version, 'free-quota/v1');
  assert.ok(doc.items.length >= 10);
  const ids = doc.items.map((x) => x.quota_id);
  assert.strictEqual(new Set(ids).size, ids.length, 'quota_id 应唯一');
  for (const v of ['silicon', 'aihubmix', 'poixe']) {
    assert.ok(doc.items.some((x) => x.vendor_key === v), `${v} 应出现在 canonical`);
  }
  assert.deepStrictEqual(freepub.validate(doc), []);
});

test('freepublish：qiniu 邀请与 conatus 分开，conatus 有每日额度和到期', () => {
  const doc = buildDoc();
  const conatus = doc.items.find((x) => x.quota_id === 'qiniu::qiniu/conatus-free');
  assert.ok(conatus);
  assert.strictEqual(conatus.free_type, 'promo_free');
  assert.strictEqual(conatus.quota.daily_quota, 100000000);
  assert.strictEqual(conatus.validity.expires_display, '2026-12-31');
  const invite = doc.items.find((x) => /scheme:invite_reward/.test(x.quota_id));
  assert.ok(invite);
  assert.strictEqual(invite.claim_status, 'ineligible');
});

test('freepublish：bailian 不把单模型到期日当活动到期', () => {
  const doc = buildDoc();
  const b = doc.items.find((x) => x.vendor_key === 'bailian');
  assert.ok(b);
  assert.strictEqual(b.validity.expires_at, null);
});

test('freepublish：parse helpers（到期按北京时间换算 UTC）', () => {
  assert.strictEqual(freepub.parseDailyTokens('认证用户每日 1 亿 Token'), 100000000);
  const v = freepub.parseValidity('2026 年 10 月 24 日 00:00 至 2026 年 12 月 31 日 23:59');
  assert.strictEqual(v.expires_display, '2026-12-31');
  assert.strictEqual(v.starts_at, '2026-10-23T16:00:00.000Z');
  assert.strictEqual(v.expires_at, '2026-12-31T15:59:59.000Z');
});

test('freepublish：claim 状态映射', () => {
  assert.strictEqual(freepub.mapClaimStatus('claimed'), 'claimed');
  assert.strictEqual(freepub.mapClaimStatus('already'), 'claimed');
  assert.strictEqual(freepub.mapClaimStatus('models_listed'), 'not_needed');
  assert.strictEqual(freepub.mapClaimStatus('inspected'), 'not_needed');
  assert.strictEqual(freepub.mapClaimStatus('inspect_failed'), 'unknown');
  assert.strictEqual(freepub.mapClaimStatus('ineligible'), 'ineligible');
});

test('freepublish：free_models 用 static_models 兜底，恒为数组且计数一致', () => {
  const doc = buildDoc();
  const fm = (v) => doc.items.find((x) => x.vendor_key === v && x.mode === 'free_models');
  const zhipu = fm('zhipu');
  assert.deepStrictEqual(zhipu.free_models, ['glm-4.7-flash', 'glm-4.6v-flash']);
  assert.strictEqual(zhipu.free_model_count, 2);
  assert.strictEqual(zhipu.free_models_source, 'catalog');
  assert.strictEqual(fm('agnes').free_model_count, 5);
  for (const v of ['silicon', 'poixe', 'aihubmix', 'openrouter']) {
    const it = fm(v);
    if (!it) continue;
    assert.ok(Array.isArray(it.free_models), `${v} free_models 应是数组`);
    assert.strictEqual(it.free_model_count, it.free_models.length);
  }
  assert.deepStrictEqual(freepub.validate(doc), []);
});

test('freepublish：claimable 与 stats.free_models 汇总自洽', () => {
  const doc = buildDoc();
  assert.strictEqual(doc.items.find((x) => x.mode === 'claim').claimable, true);
  assert.strictEqual(doc.items.find((x) => x.mode === 'inspect').claimable, true);
  assert.strictEqual(doc.items.find((x) => x.mode === 'free_models').claimable, false);
  const fmItems = doc.items.filter((x) => x.mode === 'free_models');
  const s = doc.stats.free_models;
  const sum = fmItems.reduce((a, x) => a + (x.free_model_count || 0), 0);
  assert.strictEqual(s.total, sum);
  assert.strictEqual(s.vendors, fmItems.length);
});
