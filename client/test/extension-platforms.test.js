'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const builder = require('../tools/build-extension-platforms');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('ext platforms：数据覆盖 36 平台且 CLI 字段与能力表一致', () => {
  const caps = JSON.parse(read('data/platform-capabilities.json'));
  const doc = builder.build();
  assert.strictEqual(doc.platforms.length, 36);
  assert.strictEqual(doc.platforms.length, caps.platforms.length);
  assert.strictEqual(new Set(doc.platforms.map((p) => p.id)).size, 36, 'id 应唯一');

  const capById = new Map(caps.platforms.map((p) => [p.id, p]));
  for (const p of doc.platforms) {
    const cap = capById.get(p.id);
    assert.ok(cap, `${p.id} 不在能力表`);
    assert.strictEqual(p.cli.status, cap.cli.status, `${p.id} cli.status 漂移`);
    assert.strictEqual(p.cli.command, cap.cli.command || null, `${p.id} cli.command 漂移`);
    assert.ok(p.key && typeof p.key === 'object');
    assert.ok(p.free && typeof p.free === 'object');
    if (p.cli.status === 'official') {
      assert.ok(p.cli.command || p.cli.install, `${p.id} official 但无 command/install`);
    }
  }
});

test('ext platforms：生成文件与构建函数无漂移', () => {
  const expected = builder.render(builder.build());
  assert.strictEqual(read('extension/platform-data.js'), expected, '改能力表后请重跑 node tools/build-extension-platforms.js');
});

test('ext platforms：页面只引用本地脚本，无内联脚本与内联事件', () => {
  const html = read('extension/platforms.html');
  assert.match(html, /<script src="platform-data\.js"><\/script>/);
  assert.match(html, /<script src="platforms\.js"><\/script>/);
  const scriptTags = html.match(/<script\b[^>]*>/gi) || [];
  for (const tag of scriptTags) {
    assert.match(tag, /src="[^"]+"/, '不允许内联 <script>（MV3 CSP）');
    assert.doesNotMatch(tag, /src="https?:\/\//i, '脚本必须本地');
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, '不允许内联事件处理器（MV3 CSP）');
});

test('ext platforms：UI-only——不执行命令、不探测本机安装', () => {
  const js = read('extension/platforms.js');
  assert.doesNotMatch(js, /chrome\.scripting/);
  assert.doesNotMatch(js, /chrome\.tabs\.(executeScript|sendMessage)/);
  assert.doesNotMatch(js, /execSync|spawnSync|child_process|fetch\(/);
  assert.match(js, /navigator\.clipboard\.writeText/);
});

test('ext platforms：manifest 与 popup 入口已接线', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.ok(manifest.options_ui && manifest.options_ui.page === 'platforms.html');
  assert.strictEqual(manifest.options_ui.open_in_tab, true);
  assert.match(read('extension/popup.js'), /platforms\.html/);
  assert.match(read('extension/popup.html'), /id="platforms"/);
});
