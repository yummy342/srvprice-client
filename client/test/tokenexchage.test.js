'use strict';

const test = require('node:test');
const assert = require('node:assert');
const tx = require('../lib/tokenexchage');

test('tokenexchage：base URL 与只读端点常量', () => {
  assert.strictEqual(tx.BASE, 'https://tokenexchage.com');
  assert.strictEqual(tx.KEY_STORAGE, 'tx_api_key');
  assert.deepStrictEqual(tx.KEY_STORAGES, ['tx_api_key', 'fm_key']);
});

test('tokenexchage：keyPreview 与服务端 kp 口径一致（前4****后4）', () => {
  assert.strictEqual(tx.keyPreview('qdOn1234567890ABCD8FJQ'), 'qdOn****8FJQ');
  assert.strictEqual(tx.keyPreview('sk-abcdefgh1234e704'), 'sk-a****e704');
  assert.strictEqual(tx.keyPreview('short'), null);
  assert.strictEqual(tx.keyPreview(null), null);
});

test('tokenexchage：sanitize 递归移除 key 类字段', () => {
  const input = {
    offering_id: 'o1',
    api_key: 'secret',
    nested: [{ platform_key: 'x', key: 'y', password: 'z', ok: 1 }],
    token: 't',
    seller_hint: '12'
  };
  const out = tx.sanitize(input);
  assert.deepStrictEqual(out, {
    offering_id: 'o1',
    nested: [{ ok: 1 }],
    seller_hint: '12'
  });
});

test('tokenexchage：usableListing 跳过停用/已过期/已耗尽的免费挂牌', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.strictEqual(tx.usableListing({ enabled: 1 }, now), true);
  assert.strictEqual(tx.usableListing({ enabled: 0 }, now), false);
  assert.strictEqual(tx.usableListing({ enabled: 1, listing_quota_type: 'free', expires_at: '2026-12-19T00:00:00Z' }, now), false);
  assert.strictEqual(tx.usableListing({ enabled: 1, listing_quota_type: 'free', expires_at: '2026-12-31T00:00:00Z' }, now), true);
  assert.strictEqual(tx.usableListing({ enabled: 1, listing_quota_type: 'free', quota_remaining: 0 }, now), false);
  assert.strictEqual(tx.usableListing({ enabled: 1, listing_quota_type: 'free', quota_remaining: 100 }, now), true);
});

test('tokenexchage：pickBestListing 有成交优先→价低优先，按模型/平台过滤', () => {
  const rows = [
    { offering_id: 'a', platform: 'agnes', model: 'agnes-3.0-flash', price_per_1m: 5, subs: 0, enabled: 1 },
    { offering_id: 'b', platform: 'agnes', model: 'agnes-3.0-flash', price_per_1m: 9, subs: 2, enabled: 1 },
    { offering_id: 'c', platform: 'agnes', model: 'agnes-3.0-flash', price_per_1m: 3, subs: 0, enabled: 1 },
    { offering_id: 'd', platform: 'astraflow', model: 'qwen3.8-flash', price_per_1m: 1, subs: 0, enabled: 1 },
    { offering_id: 'e', platform: 'agnes', model: 'other-model', price_per_1m: 1, subs: 5, enabled: 1 },
    { offering_id: 'f', platform: 'agnes', model: 'agnes-3.0-flash', price_per_1m: 0, subs: 9, enabled: 0 }
  ];
  const byModel = tx.pickBestListing(rows, { model: 'Agnes 3.0 Flash' });  // 归一化：大小写/空格/点
  assert.deepStrictEqual(byModel.map((x) => x.offering_id), ['b', 'c', 'a']);  // subs>0 的 b 先；其余按价 c(3) < a(5)
  const byPlat = tx.pickBestListing(rows, { platform: 'astraflow' });
  assert.deepStrictEqual(byPlat.map((x) => x.offering_id), ['d']);
  const capped = tx.pickBestListing(rows, { model: 'agnes-3.0-flash', maxPrice: 4 });
  assert.deepStrictEqual(capped.map((x) => x.offering_id), ['c']);  // 只有 c(3) ≤ 4；a(5)/b(9) 超价
  assert.deepStrictEqual(tx.pickBestListing(rows, { model: 'nope' }), []);
});

test('tokenexchage：sell dry-run 无自己的 key 时给出可读错误（不发真实写请求）', async () => {
  const r = await tx.sell('', {});     // 缺 platform → 直接报错，不触网
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /platform/);
});
