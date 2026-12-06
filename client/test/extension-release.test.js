'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { loadFlows } = require('../lib/flows');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('release guide：只引用本地脚本，无内联脚本/事件', () => {
  const html = read('extension/release-guide.html');
  assert.match(html, /<script src="release-guide\.js"><\/script>/);
  const tags = html.match(/<script\b[^>]*>/gi) || [];
  for (const tag of tags) assert.match(tag, /src="[^"]+"/, '不允许内联 <script>');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不允许内联事件处理器');
  assert.match(html, /GitHub/);
  assert.match(html, /企业微信/);
  assert.match(html, /飞书/);
});

test('release guide：网络只走本机桥，不把密钥写进扩展 storage', () => {
  const js = read('extension/release-guide.js');
  const fetches = js.match(/fetch\([^)]*\)/g) || [];
  assert.ok(fetches.length > 0, '应该有 fetch');
  for (const f of fetches) assert.match(f, /127\.0\.0\.1/, '只允许 loopback fetch');
  assert.doesNotMatch(js, /chrome\.storage\.local\.set\(/, '扩展不保存密钥');
  assert.doesNotMatch(js, /console\.log\(/, '不打印凭据');
});

test('release guide：popup 入口已接线', () => {
  assert.match(read('extension/popup.html'), /id="release"/);
  assert.match(read('extension/popup.js'), /release-guide\.html/);
});

test('release guide：未新增企业微信/飞书 host 权限（网络在 Node）', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  const hosts = manifest.host_permissions || [];
  assert.ok(hosts.some((h) => h.includes('127.0.0.1')));
  assert.ok(!hosts.some((h) => h.includes('qyapi.weixin.qq.com')));
  assert.ok(!hosts.some((h) => h.includes('open.feishu.cn')));
});

test('release 流程模板通过校验', () => {
  const flows = loadFlows(path.join(ROOT, 'flows'));
  const flow = flows.find((f) => f.flow && f.flow.id === 'release.github_device_login');
  assert.ok(flow, '缺少 release.github_device_login');
  assert.deepStrictEqual(flow.errors, []);
});
