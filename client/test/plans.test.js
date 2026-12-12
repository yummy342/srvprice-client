'use strict';

const test = require('node:test');
const assert = require('node:assert');
const plans = require('../lib/plans');

// 用离线回退（data/model-vendors.json + platform-capabilities.json），不触网。
process.env.SRVPRICE_PLANS_OFFLINE = '1';

test('指定的模型找节省方案：命中平台并给出免费/套餐/价目', async () => {
  const r = await plans.findForModel('qwen4-max');
  assert.strictEqual(r.ok, true);
  assert.ok(r.matches.length >= 1);
  const m = r.matches[0];
  assert.ok(/阿里|百炼/.test(m.vendor));
  assert.match(r.text, /qwen4-max/);
  assert.match(r.text, /建议/);
  // 阿里云百炼在 capabilities 里有套餐说明
  assert.match(r.text, /套餐|订阅/);
});

test('节省方案覆盖 5 类：免费/资源包/节省计划/市场/Token Plan', async () => {
  const r = await plans.findForModel('qwen4-max');
  const t = r.text;
  assert.match(t, /1\) 免费额度/);
  assert.match(t, /2\) 资源包/);
  assert.match(t, /3\) 节省计划/);
  assert.match(t, /4\) tokenexchage 其他卖家/);
  assert.match(t, /5\) Token Plan/);
  assert.match(t, /百炼模型资源包/);
  assert.match(t, /阿里云节省计划/);
});

test('marketFor：按平台/模型过滤并按价排序', () => {
  const rows = [
    { platform: 'aliyun', model: null, price_per_1m: 5, enabled: 1 },
    { platform: 'aliyun', model: 'qwen4-max', price_per_1m: 2, enabled: 1 },
    { platform: 'aliyun', model: 'other', price_per_1m: 1, enabled: 1 },
    { platform: 'silicon', model: 'qwen4-max', price_per_1m: 1, enabled: 1 }
  ];
  const hit = plans.marketFor(rows, 'bailian', 'qwen4-max');
  assert.strictEqual(hit.length, 2);
  assert.strictEqual(hit[0].price_per_1m, 2);
  assert.strictEqual(hit[1].model, null);
});

test('模型名大小写不敏感 / 子串命中', async () => {
  const r = await plans.findForModel('QWEN4');
  assert.strictEqual(r.ok, true);
  assert.ok(r.matches.length >= 1);
});

test('找不到模型：返回相近建议而不是报错崩掉', async () => {
  const r = await plans.findForModel('zzz-not-a-model');
  assert.strictEqual(r.ok, false);
  assert.match(r.text, /没有直接匹配/);
  assert.ok(Array.isArray(r.suggestions));
});

test('Token Plan：按平台筛选 xunfei，带参考价和入口', async () => {
  const r = await plans.tokenPlans({ platform: 'xunfei' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.count, 1);
  assert.ok(r.rows[0].url.includes('xfyun.cn'));
  assert.match(String(r.rows[0].price_hint || ''), /¥/);
});

test('Token Plan：平台别名 qianfan 能命中 baidu', async () => {
  const r = await plans.tokenPlans({ platform: 'qianfan' });
  assert.strictEqual(r.count, 1);
  assert.strictEqual(r.rows[0].platform, 'baidu');
});

test('Token Plan：无套餐平台不出现', async () => {
  const r = await plans.tokenPlans({ platform: 'silicon' });
  assert.strictEqual(r.count, 0);
});

test('Token Plan：按模型过滤到对应平台', async () => {
  const r = await plans.tokenPlans({ model: 'qwen4-max' });
  assert.ok(r.rows.some((x) => x.platform === 'ali'));
});

test('priceHint 提取价格片段', () => {
  assert.strictEqual(plans.priceHint('标准 ¥200/席/月（20,000 Credits）'), '¥200/席/月');
  assert.strictEqual(plans.priceHint('无价格'), null);
});
