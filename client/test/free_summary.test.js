'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fsummary = require('../lib/free_summary');

const ITEMS = [
  { vendor_key: 'tokenhub', vendor_display: '腾讯 TokenHub', mode: 'claim', status: 'available' },
  { vendor_key: 'qianfan', vendor_display: '百度千帆', mode: 'inspect', status: 'expired' },
  { vendor_key: 'qiniu', vendor_display: '七牛云 AI 推理', mode: 'claim', status: 'ineligible' },
  { vendor_key: 'qiniu', vendor_display: '七牛 Conatus Free', mode: 'inspect', status: 'available' },
  { vendor_key: 'xunfei', vendor_display: '讯飞星辰 MaaS', mode: 'inspect', status: 'available' },
  { vendor_key: 'poixe', vendor_display: 'Poixe', mode: 'free_models', status: 'expired', free_models: new Array(80).fill({}) },
  { vendor_key: 'aihubmix', vendor_display: 'AIHubmix', mode: 'free_models', status: 'expired', free_models: new Array(25).fill({}) },
  { vendor_key: 'openrouter', vendor_display: 'OpenRouter', mode: 'free_models', status: 'available', free_models: new Array(14).fill({}) },
  { vendor_key: 'silicon', vendor_display: '硅基流动', mode: 'free_models', status: 'available', free_models: new Array(11).fill({}) },
  { vendor_key: 'agnes', vendor_display: 'Agnes AI', mode: 'free_models', status: 'available', free_models: new Array(5).fill({}) },
  { vendor_key: 'zhipu', vendor_display: '智谱免费模型', mode: 'free_models', status: 'available', free_models: new Array(2).fill({}) }
];

test('免费额度：按平台列出，xunfei 被排除', () => {
  const s = fsummary.buildSummary({ items: ITEMS });
  const vendors = s.quota.rows.map((r) => r.vendor);
  assert.ok(vendors.includes('tokenhub'));
  assert.ok(vendors.includes('qianfan'));
  assert.ok(vendors.includes('qiniu'));
  assert.ok(!vendors.includes('xunfei'));
  assert.ok(!s.text.includes('讯飞'));
  const q = s.quota.rows.find((r) => r.vendor === 'qiniu');
  assert.strictEqual(q.daily_tokens, 100000000);
  assert.strictEqual(q.label, '七牛 Conatus Free');
});

test('免费额度：总量合计与每日额度', () => {
  const s = fsummary.buildSummary({ items: ITEMS });
  // 6500 万 (tokenhub) + 1700 万 (qianfan) + 50 万 (modelverse) = 8250 万
  assert.strictEqual(s.quota.total_tokens, 82500000);
  assert.strictEqual(s.quota.daily_tokens, 100000000);
  assert.match(s.text, /8250 万/);
  assert.match(s.text, /1 亿\/日/);
});

test('免费模型：总数 137，可用 32', () => {
  const s = fsummary.buildSummary({ items: ITEMS });
  assert.strictEqual(s.free_models.total, 137);
  assert.strictEqual(s.free_models.available, 32);
  const top = s.free_models.rows[0];
  assert.strictEqual(top.vendor, 'poixe');
  assert.strictEqual(top.count, 80);
  assert.match(s.text, /共 137 个/);
  assert.match(s.text, /当前可用 32 个/);
});

test('fmtTokens 格式化', () => {
  assert.strictEqual(fsummary.fmtTokens(1000000000), '10 亿');
  assert.strictEqual(fsummary.fmtTokens(65000000), '6500 万');
  assert.strictEqual(fsummary.fmtTokens(0), null);
});
