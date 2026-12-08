'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-uc-'));
process.env.SRVPRICE_CLIENT_HOME = home;

const userconfig = require('../lib/userconfig');

test('defaults 结构完整且有稳定 node_id', () => {
  const c = userconfig.defaults();
  assert.strictEqual(c.version, 1);
  assert.ok(c.publisher.node_id.length <= 40);
  assert.ok(Array.isArray(c.bridge.ports) && c.bridge.ports.length >= 2);
  assert.ok(Array.isArray(c.mcp.ports));
  assert.strictEqual(c.publisher.auto_publish, true);
});

test('ensure/load/save 合并 patch 且持久化', () => {
  const c = userconfig.ensure();
  assert.ok(fs.existsSync(userconfig.configFile()));
  userconfig.save({ publisher: { account_ids: ['acc1'] } });
  const again = userconfig.load();
  assert.deepStrictEqual(again.publisher.account_ids, ['acc1']);
  assert.strictEqual(again.publisher.base_url, c.publisher.base_url);
  assert.ok(again.publisher.node_id);
});

test('runtime 读写与合并', () => {
  userconfig.setRuntime({ bridge_port: 8799 });
  userconfig.setRuntime({ mcp_port: 3729 });
  const rt = userconfig.runtime();
  assert.strictEqual(rt.bridge_port, 8799);
  assert.strictEqual(rt.mcp_port, 3729);
});

test('空 account_ids 会回落到 default', () => {
  userconfig.save({ publisher: { account_ids: [] } });
  assert.deepStrictEqual(userconfig.load().publisher.account_ids, ['default']);
});
