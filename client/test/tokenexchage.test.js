'use strict';

const test = require('node:test');
const assert = require('node:assert');
const tx = require('../lib/tokenexchage');

test('tokenexchage：base URL 与只读端点常量', () => {
  assert.strictEqual(tx.BASE, 'https://tokenexchage.com');
  assert.strictEqual(tx.KEY_STORAGE, 'tx_api_key');
  assert.deepStrictEqual(tx.KEY_STORAGES, ['tx_api_key', 'fm_key']);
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
