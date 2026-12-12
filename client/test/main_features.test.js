'use strict';

const test = require('node:test');
const assert = require('node:assert');
const mf = require('../lib/main_features');
const mcp = require('../lib/mcp_server');
const caps = require('../lib/capabilities');

test('主要功能恰好 7 个且顺序正确', () => {
  assert.strictEqual(mf.FEATURES.length, 7);
  assert.deepStrictEqual(mf.FEATURES.map((f) => f.no), [1, 2, 3, 4, 5, 6, 7]);
  const names = mf.FEATURES.map((f) => f.name);
  for (const n of ['营销发布新建', '免费模型接入', '免费额度接入', '大模型节省方案', '服务器节省方案', '域名比价', '建站方案']) {
    assert.ok(names.includes(n), n);
  }
});

test('每个功能引用的 MCP 工具都真实存在', () => {
  const names = new Set(mcp.toolList().map((t) => t.name));
  for (const f of mf.FEATURES) {
    assert.ok(f.tools.length >= 1, f.name);
    for (const t of f.tools) assert.ok(names.has(t), `${f.name} -> ${t} missing`);
    assert.ok(f.cli, f.name);
  }
});

test('每个功能在能力注册表里有对应条目，且名称与注册表一致', () => {
  for (const f of mf.FEATURES) {
    const c = caps.get(f.id);
    assert.ok(c, `${f.name} -> ${f.id} missing in capabilities`);
    assert.strictEqual(f.name, c.name, `${f.id} 名称与 capabilities 漂移`);
  }
});

test('接入说明包含 7 个功能名', () => {
  const t = mf.text();
  for (const n of ['营销发布新建', '免费模型接入', '免费额度接入', '大模型节省方案', '服务器节省方案', '域名比价', '建站方案']) {
    assert.ok(t.includes(n), n);
  }
});
