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

test('免费额度：可用总量与过期部分分开', () => {
  const s = fsummary.buildSummary({ items: ITEMS });
  // 可用：6500 万 (tokenhub) + 50 万 (modelverse) = 6550 万；千帆 1700 万已过期单列
  assert.strictEqual(s.quota.total_tokens, 65500000);
  assert.strictEqual(s.quota.expired_tokens, 17000000);
  assert.strictEqual(s.quota.daily_tokens, 100000000);
  assert.match(s.text, /6550 万/);
  assert.match(s.text, /1700 万（不计入）/);
  assert.match(s.text, /1 亿\/日/);
});

test('免费模型：总数 137，可用 32', () => {
  const s = fsummary.buildSummary({ items: ITEMS });
  assert.strictEqual(s.free_models.total, 137);
  assert.strictEqual(s.free_models.available, 32);
  const top = s.free_models.rows[0];
  assert.strictEqual(top.vendor, 'poixe');
  assert.strictEqual(top.count, 80);
  assert.match(s.text, /当前可用 32 个/);
  assert.match(s.text, /另有 105 个已过期\/下线，不计入/);
  assert.ok(!s.text.includes('共 137 个')); // 不再把头口径写成总数
});

test('未知状态不算过期：待确认单列，不标已过期', () => {
  const s = fsummary.buildSummary({ items: [
    { vendor_key: 'zhipu', vendor_display: '智谱', mode: 'free_models', status: 'unknown', free_models: new Array(2).fill({}) }
  ] });
  assert.match(s.text, /2 个待确认/);
  assert.ok(!s.text.includes('已过期/下线（不计入）'));
});

test('已领取的额度显示为「已领取」', () => {
  const s = fsummary.buildSummary({ items: [
    { vendor_key: 'tokenhub', vendor_display: '腾讯 TokenHub', mode: 'claim', status: 'available', claim_status: 'claimed' }
  ] });
  const row = s.quota.rows.find((r) => r.vendor === 'tokenhub');
  assert.strictEqual(row.status_label, '已领取');
});

test('fmtTokens 格式化', () => {
  assert.strictEqual(fsummary.fmtTokens(1000000000), '10 亿');
  assert.strictEqual(fsummary.fmtTokens(65000000), '6500 万');
  assert.strictEqual(fsummary.fmtTokens(0), null);
});
