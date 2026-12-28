'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'tools', 'patch-extension.js');

function run(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
}

test('包内扩展已打补丁且可重复校验', () => {
  const r = run(['--check']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.patched, true);
  assert.strictEqual(j.version, require('../package.json').version);
});

test('--write 幂等：不会重复改写', () => {
  const r = run(['--write']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.changed, false);
  assert.deepStrictEqual(j.applied, []);
});

test('未知版本 fail-closed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-ext-'));
  fs.mkdirSync(path.join(dir, 'dist', 'background'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: '9.9.9' }));
  fs.writeFileSync(path.join(dir, 'dist', 'background', 'index.js'), '// unknown\n');
  const r = run(['--write', '--root', dir]);
  assert.strictEqual(r.status, 1);
  assert.ok(r.stderr.includes('未知扩展版本'));
});

test('补丁后的 bundle 语法有效', () => {
  const bundle = path.join(ROOT, 'extension', 'dist', 'background', 'index.js');
  const r = spawnSync(process.execPath, ['--check', bundle], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
});

test('腾讯云标签关键词表被破坏时 --check 失败', () => {
  const src = fs.readFileSync(path.join(ROOT, 'extension', 'dist', 'background', 'index.js'), 'utf8');
  assert.ok(src.includes('keyword:"ICP备案"'));
  const broken = src.replace('keyword:"ICP备案"', 'keyword:"__removed__"');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-ext-tags-'));
  fs.mkdirSync(path.join(dir, 'dist', 'background'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: require('../package.json').version }));
  fs.writeFileSync(path.join(dir, 'dist', 'background', 'index.js'), broken);
  const r = run(['--check', '--root', dir]);
  assert.notStrictEqual(r.status, 0);
  assert.match(String(r.stderr || ''), /已标记补丁但校验失败/);
});
