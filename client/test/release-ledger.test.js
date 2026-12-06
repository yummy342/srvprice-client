'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-ledger-'));
  const prev = process.env.SRVPRICE_CLIENT_HOME;
  process.env.SRVPRICE_CLIENT_HOME = home;
  delete require.cache[require.resolve('../lib/release/ledger')];
  delete require.cache[require.resolve('../lib/config')];
  delete require.cache[require.resolve('../lib/state')];
  const ledger = require('../lib/release/ledger');
  try { return fn(ledger, home); } finally {
    if (prev === undefined) delete process.env.SRVPRICE_CLIENT_HOME; else process.env.SRVPRICE_CLIENT_HOME = prev;
  }
}

test('幂等键稳定且随产物/版本变化', () => {
  const a = withHome((ledger) => ledger.idempotencyKey({ repo: 'o/r', tag: 'v1', artifactSha256: 'h1', pkg: 'p', version: '1' }));
  const b = withHome((ledger) => ledger.idempotencyKey({ repo: 'o/r', tag: 'v1', artifactSha256: 'h1', pkg: 'p', version: '1' }));
  const c = withHome((ledger) => ledger.idempotencyKey({ repo: 'o/r', tag: 'v2', artifactSha256: 'h1', pkg: 'p', version: '2' }));
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.match(a, /^rel_[0-9a-f]{16}$/);
});

test('upsert/setStep/list 原子写并保留字段', () => {
  withHome((ledger, home) => {
    const key = ledger.idempotencyKey({ repo: 'o/r', tag: 'v1', artifactSha256: 'h', pkg: 'p', version: '1' });
    ledger.upsert({ key, repo: 'o/r', tag: 'v1', version: '1', status: 'planned', steps: { github: { state: 'pending' } } });
    ledger.setStep(key, 'github', { state: 'done', url: 'u' });
    const rec = ledger.get(key);
    assert.strictEqual(rec.steps.github.state, 'done');
    assert.strictEqual(rec.steps.github.url, 'u');
    assert.strictEqual(ledger.list(5)[0].key, key);
    assert.ok(fs.existsSync(path.join(home, 'releases.json')));
  });
});

test('重复 upsert 更新而不是追加', () => {
  withHome((ledger) => {
    const key = 'rel_test0000000000';
    ledger.upsert({ key, status: 'planned' });
    ledger.upsert({ key, status: 'running' });
    assert.strictEqual(ledger.read().records.filter((r) => r.key === key).length, 1);
    assert.strictEqual(ledger.get(key).status, 'running');
  });
});
