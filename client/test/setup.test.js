'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-setup-'));
process.env.SRVPRICE_CLIENT_HOME = home;

const setup = require('../lib/setup');

test('包内扩展已打补丁且版本一致', () => {
  const v = setup.verifyExtension(path.join(setup.packageRoot(), 'extension'));
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.patched, true);
});

test('syncFlows 按版本升级，不覆盖用户 active 的 flow', () => {
  const r1 = setup.syncFlows();
  assert.strictEqual(r1.ok, true);
  const dest = r1.dir;
  const file = path.join(dest, 'juejin.publish.json');
  assert.ok(fs.existsSync(file));

  // 模拟旧版本 draft：应被 v2 覆盖
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old.version = 1;
  old.status = 'draft';
  fs.writeFileSync(file, JSON.stringify(old, null, 2));
  const r2 = setup.syncFlows();
  assert.ok(r2.copied >= 1);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);

  // 用户验证后 promote 成 active：不应被覆盖
  const promoted = JSON.parse(fs.readFileSync(file, 'utf8'));
  promoted.version = 1;
  promoted.status = 'active';
  fs.writeFileSync(file, JSON.stringify(promoted, null, 2));
  setup.syncFlows();
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(after.status, 'active');
  assert.strictEqual(after.version, 1);
});
