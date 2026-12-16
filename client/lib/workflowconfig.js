'use strict';

// 每日发布 workflow 配置：workflow.json（AppData/Local/srvprice-client/）。
// 只存发布偏好（文章目录、平台、默认 tags/category/cover、通知命令），不存凭据。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const DEFAULTS = {
  article_dir: '',
  file_pattern: '{{date}}.md',
  platforms: [],
  publish: true,
  tags: [],
  category: '',
  cover_url: '',
  account_id: 'default',
  notify_cmd: '',
};

function file() { return path.join(cfg.appDir(), 'workflow.json'); }

function normalize(v) {
  const out = Object.assign({}, DEFAULTS, v || {});
  out.platforms = Array.isArray(out.platforms)
    ? out.platforms
    : String(out.platforms || '').split(',').map((s) => s.trim()).filter(Boolean);
  out.tags = Array.isArray(out.tags)
    ? out.tags
    : String(out.tags || '').split(',').map((s) => s.trim()).filter(Boolean);
  out.publish = out.publish !== false && out.publish !== 'false';
  out.account_id = String(out.account_id || 'default');
  out.file_pattern = String(out.file_pattern || DEFAULTS.file_pattern);
  return out;
}

function load() {
  try {
    return normalize(JSON.parse(fs.readFileSync(file(), 'utf8')));
  } catch (_) {
    return normalize({});
  }
}

function save(patch = {}) {
  const cur = load();
  const next = normalize(Object.assign({}, cur, patch || {}));
  cfg.ensureDir(cfg.appDir());
  fs.writeFileSync(file(), JSON.stringify(next, null, 2) + '\n');
  return next;
}

// --set 解析：支持 JSON 对象，或 key=value（布尔/数组自动转换）。
function parseSetArgs(argv) {
  const patch = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--set') continue;
    const raw = argv[i + 1] || '';
    if (!raw) continue;
    if (raw.trim().startsWith('{')) {
      try { Object.assign(patch, JSON.parse(raw)); continue; } catch (_) {}
    }
    const eq = raw.indexOf('=');
    if (eq < 0) continue;
    const k = raw.slice(0, eq).trim();
    const v = raw.slice(eq + 1);
    if (k === 'platforms' || k === 'tags') patch[k] = v.split(',').map((s) => s.trim()).filter(Boolean);
    else if (v === 'true' || v === 'false') patch[k] = v === 'true';
    else patch[k] = v;
  }
  return patch;
}

function todayStr(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + p(now.getMonth() + 1) + '-' + p(now.getDate());
}

function resolveArticleFile(config, dateStr) {
  const date = String(dateStr || todayStr());
  const dir = String(config.article_dir || '').trim();
  if (!dir) {
    throw new Error('workflow 配置缺 article_dir：先运行 srvprice-client workflow config --set article_dir=<目录>');
  }
  const name = String(config.file_pattern || DEFAULTS.file_pattern).replace(/\{\{date\}\}/g, date);
  const abs = path.isAbsolute(name) ? name : path.resolve(dir, name);
  if (fs.existsSync(abs)) return abs;
  // 兜底：目录下文件名包含日期的 md（YYYY-MM-DD.md / YYYYMMDD-xxx.md）
  try {
    const compact = date.replace(/-/g, '');
    const hit = fs.readdirSync(dir).filter((f) => /\.md$/i.test(f) && (f.includes(date) || f.includes(compact))).sort()[0];
    if (hit) return path.resolve(dir, hit);
  } catch (_) {}
  throw new Error('找不到 ' + date + ' 的文章：' + abs);
}

module.exports = { file, DEFAULTS, load, save, parseSetArgs, todayStr, resolveArticleFile };
