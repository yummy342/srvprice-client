'use strict';

// 平台格式适配：标题长度、Markdown → 纯文本、必填项检查。
// 规则来源 data/publish-matrix.json（由 publisher config.PLATFORMS 生成）。

const fs = require('fs');
const path = require('path');

let _matrix = null;
function matrixPath() {
  return process.env.SRVPRICE_PUBLISH_MATRIX ||
    path.join(__dirname, '..', 'data', 'publish-matrix.json');
}

function matrix() {
  if (_matrix) return _matrix;
  try {
    _matrix = JSON.parse(fs.readFileSync(matrixPath(), 'utf8'));
  } catch (_) {
    _matrix = { platforms: {} };
  }
  return _matrix;
}

function platformConf(platform) {
  return (matrix().platforms || {})[platform] || null;
}

// 按 Unicode 码点截断，保证结果长度 <= max；截断时加省略号。
function clipTitle(title, max) {
  const s = String(title || '').replace(/\s+/g, ' ').trim();
  const n = Number(max) || 0;
  if (!n || [...s].length <= n) return s;
  const chars = [...s];
  return chars.slice(0, Math.max(0, n - 1)).join('').trimEnd() + '…';
}

// Markdown → 平台可接受的纯文本：
//   - 标题/引用/分隔线去掉标记
//   - 粗体/斜体/行内代码去掉包裹
//   - 链接保留文字，丢弃 URL
//   - 图片整行丢弃（正文配图由平台编辑器/MCP 单独处理）
//   - 代码块去掉围栏，保留代码
//   - 列表前缀统一成「· 」
function markdownToPlain(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inFence = false;
  for (const raw of lines) {
    let line = raw;
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) { out.push(line); continue; }
    if (/^\s*!\[[^\]]*\]\([^)]*\)\s*$/.test(line)) continue;
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^\s{0,3}>\s?/, '');
    line = line.replace(/^\s{0,3}([-*+])\s+/, '· ');
    line = line.replace(/^\s*(\d+)\.\s+/, '$1. ');
    line = line.replace(/^\s{0,3}([-*_])\1{2,}\s*$/, '');
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    line = line.replace(/(\*\*|__)(.*?)\1/g, '$2');
    line = line.replace(/(\*|_)([^*_]+)\1/g, '$2');
    line = line.replace(/`([^`]+)`/g, '$1');
    line = line.replace(/<[^>]+>/g, '');
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// 返回 { title, body_md, format, notes:[] }；不改入参。
function prepare(platform, article) {
  const conf = platformConf(platform) || { title_max: 100, format: 'markdown' };
  const notes = [];
  const rawTitle = String(article.title || '').trim();
  const title = clipTitle(rawTitle, conf.title_max);
  if (title !== rawTitle) {
    notes.push(`标题超过 ${conf.title_max} 字，已截断（原 ${[...rawTitle].length} 字）`);
  }
  let body = String(article.body_md || '');
  if (conf.format === 'plain') {
    body = markdownToPlain(body);
  }
  return {
    title,
    body_md: body,
    format: conf.format || 'markdown',
    requires: conf.requires || {},
    notes,
  };
}

// 必填项检查：返回 warnings 数组（不阻断；由 flow doctor / skill 决定）。
function validate(platform, article) {
  const conf = platformConf(platform) || {};
  const req = conf.requires || {};
  const warnings = [];
  const body = String(article.body_md || '');
  if (req.cover && !article.cover && !article.cover_url) {
    warnings.push({ code: 'cover_required', platform, message: `${conf.name || platform} 需要封面` });
  }
  if (req.category && !article.category) {
    warnings.push({ code: 'category_required', platform, message: `${conf.name || platform} 需要分类` });
  }
  if (req.tags && !(article.tags && article.tags.length)) {
    warnings.push({ code: 'tags_required', platform, message: `${conf.name || platform} 需要标签` });
  }
  if (conf.title_max && [...String(article.title || '')].length > conf.title_max) {
    warnings.push({
      code: 'title_too_long', platform,
      message: `标题 ${[...String(article.title || '')].length} 字 > ${conf.title_max}`,
    });
  }
  if (conf.format === 'plain' && /(^|\n)#{1,6}\s|\*\*/.test(body)) {
    warnings.push({ code: 'markdown_in_plain', platform, message: '纯文本平台，正文含 Markdown 标记' });
  }
  return warnings;
}

module.exports = {
  matrix, platformConf, clipTitle, markdownToPlain, prepare, validate,
};
