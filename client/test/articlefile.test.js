'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const articlefile = require('../lib/articlefile');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'spc-art-'));
}

test('front matter + 首个标题回落', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'a.md');
  fs.writeFileSync(f, [
    '---',
    'platforms: [zhihu, juejin]',
    'tags: 云服务器, 出海',
    'category: 云计算',
    'brand: tokenexchage',
    'draft_only: true',
    '---',
    '# 我的标题',
    '',
    '正文 **内容**。',
  ].join('\n'));
  const r = articlefile.load(f);
  assert.strictEqual(r.title, '我的标题');
  assert.deepStrictEqual(r.targets, ['zhihu', 'juejin']);
  assert.deepStrictEqual(r.meta.tags, ['云服务器', '出海']);
  assert.strictEqual(r.meta.category, '云计算');
  assert.strictEqual(r.meta.brand, 'tokenexchage');
  assert.strictEqual(r.meta.draft_only, true);
  assert.ok(r.body_md.includes('正文'));
  assert.ok(!r.body_md.includes('# 我的标题'));
});

test('相对图片转 data URI，缺失图片丢弃并告警', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'assets'));
  // 1x1 PNG
  fs.writeFileSync(path.join(dir, 'assets', 'x.png'),
    Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex'));
  const f = path.join(dir, 'b.md');
  fs.writeFileSync(f, '# T\n\n![图](assets/x.png)\n\n![缺](assets/missing.png)\n');
  const r = articlefile.load(f);
  assert.ok(r.body_md.includes('data:image/png;base64,'));
  assert.ok(!r.body_md.includes('missing.png'));
  assert.ok(r.warnings.some((w) => w.includes('读不到')));
});

test('未知平台报错', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'c.md');
  fs.writeFileSync(f, '---\nplatforms: [nope]\n---\n# T\n\n正文');
  assert.throws(() => articlefile.load(f), /未知平台/);
});

test('缺标题/正文报错', () => {
  const dir = tmpDir();
  const f = path.join(dir, 'd.md');
  fs.writeFileSync(f, '没有标题也没有正文');
  assert.throws(() => articlefile.load(f), /缺标题/);
});
