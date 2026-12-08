'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-sec-'));
process.env.SRVPRICE_CLIENT_HOME = home;

const secrets = require('../lib/secrets');

test('set/get/delete secret', () => {
  const w = secrets.setSecret('unit', { hello: 'world' });
  assert.ok(w.ok);
  assert.deepStrictEqual(secrets.getSecret('unit'), { hello: 'world' });
  assert.ok(fs.existsSync(secrets.secretFile('unit')));
  assert.ok(secrets.deleteSecret('unit'));
  assert.strictEqual(secrets.getSecret('unit'), null);
});

test('mcp token 自动生成且稳定', () => {
  const a = secrets.ensureMcpToken();
  const b = secrets.ensureMcpToken();
  assert.strictEqual(a, b);
  assert.strictEqual(a.length, 48);
  assert.strictEqual(secrets.getMcpToken(), a);
});

test('publisher session 过期视为未登录', () => {
  secrets.setPublisherSession({
    token: 't', user_name: 'u',
    expires_at: '2000-01-01T00:00:00+00:00',
  });
  assert.strictEqual(secrets.getPublisherSession(), null);
  secrets.setPublisherSession({
    token: 't2', user_name: 'u',
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  assert.strictEqual(secrets.getPublisherSession().token, 't2');
  secrets.clearPublisherSession();
});

test('非法名称被拒绝', () => {
  assert.throws(() => secrets.secretFile('../x'));
});

test('DPAPI 不可用时的 insecure 回落可读且可识别', () => {
  const fs = require('fs');
  const file = secrets.secretFile('fallback');
  fs.writeFileSync(file, JSON.stringify({ v: 1, insecure: true, data: { a: 1 } }));
  assert.deepStrictEqual(secrets.getSecret('fallback'), { a: 1 });
  assert.strictEqual(secrets.isSecure('fallback'), false);
});
