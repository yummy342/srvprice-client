'use strict';

// 能力注册表：单一事实源（data/capabilities.json）。
// 所有入口（无参数能力地图、capabilities --json、SKILL.md、MCP 工具、README）都从这里生成。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'capabilities.json');
const STATUS_LABELS = {
  available: '可用',
  beta: '内测',
  needs_login: '需登录',
  coming_soon: '即将上线',
};
let cache = null;

function load() {
  if (cache) return cache;
  cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return cache;
}

function version() {
  return load().registry_version || '0';
}

function hash() {
  return crypto.createHash('sha256').update(fs.readFileSync(FILE)).digest('hex').slice(0, 16);
}

function sections() {
  return load().sections || [];
}

function list() {
  return load().capabilities || [];
}

function get(id) {
  return list().find((c) => c.id === id) || null;
}

function bySection() {
  const out = {};
  for (const s of sections()) out[s.id] = [];
  for (const c of list()) {
    if (!out[c.section]) out[c.section] = [];
    out[c.section].push(c);
  }
  return out;
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '未知';
}

function mapText() {
  const lines = [
    'srvprice client — 你能用它做什么',
    `能力注册表 ${version()}（${hash()}）`,
    '',
  ];
  const grouped = bySection();
  for (const sec of sections()) {
    lines.push(`${sec.name}  —  ${sec.one_liner}`);
    for (const c of grouped[sec.id] || []) {
      const label = statusLabel(c.status);
      const tryCmd = c.demo || c.command || '';
      lines.push(`  • ${c.name} [${label}]  ${c.one_liner}`);
      if (tryCmd) lines.push(`    试试：${tryCmd}`);
    }
    lines.push('');
  }
  lines.push('给 agent 用：srvprice-client capabilities --json');
  lines.push('查看更多命令：srvprice-client --help');
  return lines.join('\n');
}

module.exports = {
  FILE,
  load,
  version,
  hash,
  sections,
  list,
  get,
  bySection,
  statusLabel,
  mapText,
};
