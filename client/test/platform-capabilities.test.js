'use strict';

const test = require('node:test');
const assert = require('node:assert');
const doc = require('../data/platform-capabilities.json');

test('platform capabilities：36 家、五项字段齐全、id 唯一', () => {
  assert.strictEqual(doc.platforms.length, 36);
  const ids = doc.platforms.map((p) => p.id);
  assert.strictEqual(new Set(ids).size, ids.length, 'id 应唯一');
  for (const p of doc.platforms) {
    for (const f of ['key', 'free', 'plans', 'invite']) {
      assert.ok(p[f] && p[f].status, `${p.id} 缺 ${f}.status`);
    }
    assert.ok(p.pricing && Object.prototype.hasOwnProperty.call(p.pricing, 'url'), `${p.id} 缺 pricing`);
    assert.ok(p.cli && p.cli.status, `${p.id} 缺 cli.status`);
  }
});

test('platform capabilities：key 位置已全部实测', () => {
  const gaps = doc.platforms.filter((p) => p.key.status !== 'known').map((p) => p.id).sort();
  assert.deepStrictEqual(gaps, []);
});
