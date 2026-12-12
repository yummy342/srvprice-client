'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fc = require('../lib/freeconnect');

// 纯函数（offeringFor/pageFor/allVendors）不触网、不起桥，可在 CI 跑。
const CANON = { items: [
  { vendor_key: 'qiniu', mode: 'inspect', quota_id: 'qiniu::x', model_id: 'qiniu/conatus-free', quota: { daily_quota: 100000000, total: 100000000 }, validity: { expires_at: '2026-12-31T00:00:00Z' }, free_type: 'auto_grant' },
  { vendor_key: 'zhipu', mode: 'free_models', quota_id: 'zhipu::m', quota: { total: 0, daily_quota: null }, validity: { expires_at: null }, free_type: 'promo_free' },
] };

test('offeringFor：额度类 has_quota=true', () => {
  const o = fc.offeringFor(CANON, 'qiniu');
  assert.strictEqual(o.has_quota, true);
  assert.strictEqual(o.quota_total, 100000000);
  assert.strictEqual(o.quota_source_ref, 'qiniu::x');
  assert.strictEqual(o.model, 'qiniu/conatus-free');
});

test('offeringFor：免费模型类 has_quota=false', () => {
  assert.strictEqual(fc.offeringFor(CANON, 'zhipu').has_quota, false);
});

test('offeringFor：canonical=null 返回 null（调用方 fail-closed）', () => {
  assert.strictEqual(fc.offeringFor(null, 'qiniu'), null);
});

test('isPlaceholderKey：打码/占位值必须拒绝', () => {
  assert.strictEqual(fc.isPlaceholderKey('[REDACTED]'), true);
  assert.strictEqual(fc.isPlaceholderKey('sk-a****e704'), true);
  assert.strictEqual(fc.isPlaceholderKey(''), true);
  assert.strictEqual(fc.isPlaceholderKey(null), true);
  assert.strictEqual(fc.isPlaceholderKey('qdOn1234567890ABCD8FJQ'), false);
});

test('pageFor / allVendors', () => {
  const p = fc.pageFor('qiniu');
  assert.ok(p && p.platform && p.vault_name);
  assert.ok(fc.allVendors().indexOf('qiniu') >= 0);
});
