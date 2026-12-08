'use strict';

const test = require('node:test');
const assert = require('node:assert');
const formats = require('../lib/formats');

test('clipTitle 按 Unicode 码点截断并补省略号', () => {
  assert.strictEqual(formats.clipTitle('短标题', 10), '短标题');
  const t = formats.clipTitle('一二三四五六七八九十', 6);
  assert.strictEqual([...t].length, 6);
  assert.ok(t.endsWith('…'));
});

test('markdownToPlain 去掉标记、链接和图片', () => {
  const md = [
    '## 标题',
    '',
    '这是 **加粗** 和 `代码`，参见 [文档](https://example.com)。',
    '',
    '![图](https://x/y.png)',
    '',
    '- 项目一',
    '- 项目二',
    '',
    '```js',
    'console.log(1)',
    '```',
  ].join('\n');
  const out = formats.markdownToPlain(md);
  assert.ok(out.includes('标题'));
  assert.ok(!out.includes('##'));
  assert.ok(!out.includes('**'));
  assert.ok(!out.includes('](https://example.com)'));
  assert.ok(!out.includes('![图]'));
  assert.ok(out.includes('· 项目一'));
  assert.ok(out.includes('console.log(1)'));
});

test('prepare 对 plain 平台转换正文并按 title_max 截断', () => {
  const r = formats.prepare('toutiao', {
    title: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一',
    body_md: '## 小标题\n\n**正文**',
  });
  assert.strictEqual([...r.title].length, 30);
  assert.ok(!r.body_md.includes('##'));
  assert.ok(!r.body_md.includes('**'));
  assert.ok(r.notes.length >= 1);
});

test('validate 报告封面/标题/格式问题', () => {
  const w = formats.validate('tencentcloud', { title: 'x', body_md: 'y' });
  assert.ok(w.some((x) => x.code === 'cover_required'));
  const w2 = formats.validate('toutiao', {
    title: '一'.repeat(31), body_md: '## h\n**b**',
  });
  assert.ok(w2.some((x) => x.code === 'title_too_long'));
  assert.ok(w2.some((x) => x.code === 'markdown_in_plain'));
});

test('matrix 覆盖 17 个 MCP 平台 + csdn', () => {
  const m = formats.matrix();
  const ids = Object.keys(m.platforms || {});
  assert.ok(ids.includes('csdn'));
  const mcp = ids.filter((id) => m.platforms[id].mcp_route);
  assert.strictEqual(mcp.length, 17);
});
