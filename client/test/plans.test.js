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
