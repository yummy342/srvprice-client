'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-wc-'));
process.env.SRVPRICE_CLIENT_HOME = tmp;
const wc = require('../lib/workflowconfig');

test('workflowconfig: 默认值、保存与数组归一', () => {
  const d = wc.load();
  assert.equal(d.account_id, 'default');
  assert.equal(d.publish, true);
  const s = wc.save({ platforms: 'zhihu,juejin', tags: 'AI,工具', article_dir: tmp });
  assert.deepEqual(s.platforms, ['zhihu', 'juejin']);
  assert.deepEqual(s.tags, ['AI', '工具']);
  assert.equal(wc.load().article_dir, tmp);
});

test('workflowconfig: parseSetArgs 支持 key=value 与 JSON', () => {
  const p = wc.parseSetArgs(['--set', 'publish=false', '--set', 'platforms=jianshu,zhihu', '--set', '{"category":"人工智能"}']);
  assert.equal(p.publish, false);
  assert.deepEqual(p.platforms, ['jianshu', 'zhihu']);
  assert.equal(p.category, '人工智能');
});

test('workflowconfig: resolveArticleFile 按日期找 {{date}}.md 与包含日期的 md', () => {
  fs.writeFileSync(path.join(tmp, '2026-12-16.md'), '# 文章\n正文');
  fs.writeFileSync(path.join(tmp, '20261215-daily.md'), '# 文章\n正文');
  const cfg = wc.save({ article_dir: tmp, file_pattern: '{{date}}.md' });
  assert.equal(wc.resolveArticleFile(cfg, '2026-12-16'), path.join(tmp, '2026-12-16.md'));
  assert.equal(wc.resolveArticleFile(cfg, '2026-12-15'), path.join(tmp, '20261215-daily.md'));
  assert.throws(() => wc.resolveArticleFile(cfg, '2026-12-01'), /找不到/);
  assert.throws(() => wc.resolveArticleFile({ article_dir: '' }, '2026-12-16'), /article_dir/);
});
