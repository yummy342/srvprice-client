#!/usr/bin/env node
'use strict';

// 从 data/platform-capabilities.json 生成扩展只读数据 extension/platform-data.js。
// 扩展侧只做 UI-only 展示：不执行命令、不登录、不抓取；本机安装状态也不探测。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'data', 'platform-capabilities.json');
const OUT = path.join(ROOT, 'extension', 'platform-data.js');

function build() {
  const cap = JSON.parse(fs.readFileSync(SRC, 'utf8'));
  const platforms = (cap.platforms || []).map((p) => {
    const cli = p.cli || { status: 'unknown' };
    return {
      id: p.id,
      label: p.label,
      group: p.group,
      priority: p.priority || null,
      cli: {
        status: cli.status || 'unknown',
        command: cli.command || null,
        install: cli.install || null,
        verify: cli.verify || null,
        notes: cli.notes || '',
        extension_fallback: cli.extension_fallback !== false
      },
      key: {
        status: (p.key && p.key.status) || 'unknown',
        page: (p.key && p.key.page) || null
      },
      free: {
        status: (p.free && p.free.status) || 'unknown',
        mode: (p.free && p.free.mode) || null,
        claim_url: (p.free && p.free.claim_url) || null
      },
      pricing: {
        url: (p.pricing && p.pricing.url) || null
      }
    };
  });
  return {
    version: 1,
    source_updated_at: cap.updated_at || null,
    note: 'UI-only：本页只展示与复制命令，不执行；有官方 CLI 优先用 CLI，扩展只做网页控制台/领取入口。',
    platforms
  };
}

function render(doc) {
  return '// 由 tools/build-extension-platforms.js 从 data/platform-capabilities.json 生成，勿手改。\n'
    + 'self.SRVPRICE_PLATFORMS = ' + JSON.stringify(doc, null, 2) + ';\n';
}

if (require.main === module) {
  const doc = build();
  fs.writeFileSync(OUT, render(doc));
  const official = doc.platforms.filter((p) => p.cli.status === 'official').length;
  console.log(`已生成 ${path.relative(ROOT, OUT)}（${doc.platforms.length} 平台，官方 CLI ${official}）`);
}

module.exports = { build, render };
