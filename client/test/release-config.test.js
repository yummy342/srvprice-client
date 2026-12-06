'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cfg = require('../lib/release/config');

test('release.json + 环境变量 + overrides 的优先级', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-cfg-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.0', repository: { url: 'https://github.com/o/r.git' } }));
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ repo: 'from/file', artifact: { path: 'a.zip' }, channels: { feishu: { chat_id: 'file-chat' } } }));
  const prev = process.env.SRVPRICE_RELEASE_REPO;
  process.env.SRVPRICE_RELEASE_REPO = 'from/env';
  try {
    const c = cfg.load({ cwd: dir, overrides: { repo: 'from/override' } });
    assert.strictEqual(c.repo, 'from/override');
    assert.strictEqual(c.artifact.path, 'a.zip');
    assert.strictEqual(c.channels.feishu.chat_id, 'file-chat');
    assert.strictEqual(c.npm.package, 'demo');
  } finally {
    if (prev === undefined) delete process.env.SRVPRICE_RELEASE_REPO; else process.env.SRVPRICE_RELEASE_REPO = prev;
  }
});

test('从 package.json repository 推断 repo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-rel-cfg2-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', repository: 'https://github.com/foo/bar.git' }));
  const c = cfg.load({ cwd: dir });
  assert.strictEqual(c.repo, 'foo/bar');
});

test('enabledChannels 支持 only/skip 且冲突报错', () => {
  const base = cfg.deepMerge(cfg.DEFAULTS, {});
  assert.deepStrictEqual(cfg.enabledChannels(base, 'github,wecom'), ['github', 'wecom']);
  assert.deepStrictEqual(cfg.enabledChannels(base, '', 'npm,feishu').filter((x) => x !== 'wecom'), ['github']);
  assert.throws(() => cfg.enabledChannels(base, 'github', 'wecom'), /不能同时/);
  assert.throws(() => cfg.enabledChannels(base, 'nope'), /未知发布通道/);
});

test('validateBasic 报缺少 repo/artifact/client_id', () => {
  const errors = cfg.validateBasic(cfg.deepMerge(cfg.DEFAULTS, {}));
  assert.ok(errors.some((e) => /repo/.test(e)));
  assert.ok(errors.some((e) => /artifact/.test(e)));
  assert.ok(errors.some((e) => /client_id/.test(e)));
});
