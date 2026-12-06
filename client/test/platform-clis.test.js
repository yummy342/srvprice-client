'use strict';

const test = require('node:test');
const assert = require('node:assert');
const clis = require('../tools/install-platform-clis');

test('platform clis：清单覆盖 36 平台且每条有 cli 状态', () => {
  const m = clis.loadManifest();
  assert.strictEqual(m.platforms.length, 36);
  const ids = m.platforms.map((p) => p.id);
  assert.strictEqual(new Set(ids).size, ids.length, 'id 应唯一');
  for (const p of m.platforms) {
    assert.ok(p.cli && p.cli.status, `${p.id} 缺 cli.status`);
    if (p.cli.status === 'official') assert.ok(p.cli.command || p.cli.install, `${p.id} official 但无 command/install`);
  }
});

test('platform clis：安装器能列出本机状态（不断言具体 CLI 已装）', () => {
  const r = clis.list();
  assert.strictEqual(r.total, 36);
  for (const x of r.items) assert.ok(x.id && x.status, '清单项缺 id/status');
  assert.strictEqual(clis.hasCmd('node'), true);
});

test('platform clis：Node 版本门槛判断', () => {
  assert.strictEqual(clis.nodeSatisfies('>=18'), true);
  assert.strictEqual(clis.nodeSatisfies('>=99.0'), false);
  const major = Number(process.versions.node.split('.')[0]);
  assert.strictEqual(clis.nodeSatisfies(`>=${major}`), true);
  assert.strictEqual(clis.nodeOkFor({ id: 'x' }, {}), true);
  assert.strictEqual(clis.nodeOkFor({ id: 'x' }, { requires_node: '>=99.0' }), false);
});

test('platform clis：PowerShell 管道在 shell=false 下不被 cmd 拆分', { skip: process.platform !== 'win32' }, () => {
  const r = clis.runCmd('powershell', ['-NoProfile', '-Command', 'Write-Output hi | Select-Object'], 20000, { shell: false });
  assert.strictEqual(r.ok, true, r.stderr);
  assert.match(r.stdout, /hi/);
});

test('platform clis：安装脚本只允许 https', () => {
  const r = clis.runScript('http://example.com/install.ps1');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /https/);
});
