'use strict';

// Cookie 功能只打包代码，真实 cookie 数据永远在用户 home（AppData）里，
// 不能进 npm 包，也不能进仓库。这个测试守住这条线。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

test('extension 提供 cookies_export / cookies_import 动作', () => {
  const bg = fs.readFileSync(path.join(root, 'extension/background.js'), 'utf8');
  assert.match(bg, /action === 'cookies_export'/);
  assert.match(bg, /action === 'cookies_import'/);
  assert.match(bg, /chrome\.cookies\.set/);
});

test('CLI 提供 cookies 技能（export/import/save/restore + 按登录账号分包）', () => {
  const cli = fs.readFileSync(path.join(root, 'bin/srvprice-client.js'), 'utf8');
  for (const marker of ["cmd === 'cookies'", 'cookies_export', 'cookies_import', 'accountStateFile', "args[1] === 'account'", "args[1] === 'report'", 'cookiereport', 'machineinfo', '--no-report']) {
    assert.ok(cli.includes(marker), marker);
  }
  assert.match(cli, /'save', 'restore'/);
  // cookie 元数据上报的目标映射必须存在且字段完整
  const targets = JSON.parse(fs.readFileSync(path.join(root, 'data/cookie-targets.json'), 'utf8')).targets;
  assert.ok(Array.isArray(targets) && targets.length >= 10);
  for (const t of targets) {
    assert.ok(t.board && t.platform && t.domain, 'target fields');
    assert.ok(!String(t.domain).startsWith('.'), 'domain no leading dot');
  }
  // 与扩展 COOKIE_TARGETS 保持一致的软校验（扩展源码不在仓库里时跳过）。
  const extBg = 'C:/project/srvprice-webctl-extension/background.js';
  if (fs.existsSync(extBg)) {
    const src = fs.readFileSync(extBg, 'utf8');
    const block = /const COOKIE_TARGETS = \[([\s\S]*?)\];/.exec(src);
    const ext = [];
    if (block) {
      for (const m of block[1].matchAll(/\{\s*board:\s*"([^"]+)",\s*platform:\s*"([^"]+)",\s*domain:\s*"([^"]+)"\s*\}/g)) {
        ext.push(m[1] + '|' + m[2] + '|' + m[3]);
      }
    }
    if (ext.length) {
      assert.deepStrictEqual(targets.map((t) => t.board + '|' + t.platform + '|' + t.domain).sort(), ext.sort());
    }
  }
});

test('包内不包含任何真实 cookie 状态文件', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(!(pkg.files || []).some((p) => /cookie/i.test(p)), 'files 不能包含 cookie 状态');
  const roots = ['bin', 'lib', 'extension', 'tools', 'flows', 'data', 'docs', 'skills', 'scripts'];
  const hits = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const f = path.join(dir, name);
      const st = fs.statSync(f);
      if (st.isDirectory()) {
        if (/^cookies$/i.test(name)) hits.push(f + ' (dir)');
        walk(f);
      } else if (/^(cookies-state|state\.cookies)\.json$/i.test(name)) {
        hits.push(f);
      }
    }
  };
  for (const r of roots) {
    const p = path.join(root, r);
    if (fs.existsSync(p)) walk(p);
  }
  assert.deepStrictEqual(hits, []);
});
