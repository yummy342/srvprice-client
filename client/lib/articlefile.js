'use strict';

// 本地 Markdown 文章 → publisher ArticleIn。
//
// 支持极简 front matter（key: value，值可用 [a, b] 或逗号分隔），其余按正文。
// 相对图片（如 `![](assets/a.png)`）在本地读成 data URI 再上传；超过大小上限的丢弃并告警。

const fs = require('fs');
const path = require('path');
const formats = require('./formats');

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif',
};
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;

function parseList(v) {
  const s = String(v || '').trim();
  if (!s) return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}

function parseBool(v) {
  return /^(true|1|yes|on)$/i.test(String(v || '').trim());
}

function parseFrontMatter(text) {
  const s = String(text || '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (!/^---\n/.test(s)) return { meta: {}, body: s };
  const end = s.indexOf('\n---', 4);
  if (end < 0) return { meta: {}, body: s };
  const head = s.slice(4, end);
  const body = s.slice(end + 4).replace(/^\n+/, '');
  const meta = {};
  for (const line of head.split('\n')) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    meta[m[1]] = m[2].trim();
  }
  return { meta, body };
}

function inlineImages(body, baseDir) {
  const notes = [];
  let total = 0;
  const out = String(body || '').replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (m, alt, src) => {
    if (/^https?:\/\//i.test(src) || /^data:image\//i.test(src)) return m;
    const p = path.resolve(baseDir, decodeURIComponent(src));
    const ext = path.extname(p).toLowerCase();
    if (!MIME[ext]) { notes.push(`跳过非图片引用：${src}`); return ''; }
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return '';
      if (st.size > MAX_IMAGE) { notes.push(`图片超过 2MB 已跳过：${src}`); return ''; }
      if (total + st.size > MAX_TOTAL) { notes.push(`图片总量超过 8MB，后续已跳过：${src}`); return ''; }
      total += st.size;
      const b64 = fs.readFileSync(p).toString('base64');
      return `![${alt}](data:${MIME[ext]};base64,${b64})`;
    } catch (_) {
      notes.push(`图片读不到已跳过：${src}`);
      return '';
    }
  });
  return { body: out, notes };
}

// 返回 { title, body_md, targets, account_id, meta, warnings }
function load(file, { platforms } = {}) {
  const abs = path.resolve(String(file));
  if (!fs.existsSync(abs)) throw new Error('找不到文件：' + abs);
  const raw = fs.readFileSync(abs, 'utf8');
  const { meta: fm, body } = parseFrontMatter(raw);
  const baseDir = path.dirname(abs);
  let title = String(fm.title || '').trim();
  let bodyMd = body;
  if (!title) {
    const lines = body.split('\n');
    const i = lines.findIndex((l) => /^#\s+/.test(l));
    if (i >= 0) {
      title = lines[i].replace(/^#\s+/, '').trim();
      bodyMd = lines.slice(i + 1).join('\n').replace(/^\n+/, '');
    }
  }
  if (!title) throw new Error('缺标题：front matter 写 title，或正文首行写「# 标题」');
  if (!bodyMd.trim()) throw new Error('正文为空');

  const targets = parseList(fm.platforms || platforms || '');
  const accountId = String(fm.account_id || 'default');
  const meta = {
    brand: fm.brand || undefined,
    slug: fm.slug || undefined,
    qid: fm.qid || undefined,
    tags: parseList(fm.tags),
    category: fm.category || undefined,
    draft_only: parseBool(fm.draft_only) || undefined,
  };
  const img = inlineImages(bodyMd, baseDir);
  const warnings = img.notes.slice();
  const coverUrl = String(fm.cover_url || '').trim();
  if (fm.cover && !coverUrl) {
    warnings.push('cover 只支持公网 URL；本地封面请在平台编辑器里手动补（或改用 cover_url）');
  }

  const known = Object.keys((formats.matrix().platforms) || {});
  if (targets.length) {
    const bad = targets.filter((t) => !known.includes(t));
    if (bad.length) throw new Error('未知平台：' + bad.join(', ') + '（可用：' + known.join(', ') + '）');
  }
  for (const t of targets) {
    warnings.push(...formats.validate(t, { title, body_md: img.body, tags: meta.tags, category: meta.category, cover_url: coverUrl })
      .map((w) => w.message));
  }

  const cleanMeta = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)) cleanMeta[k] = v;
  }

  return {
    title,
    body_md: img.body,
    targets,
    account_id: accountId,
    cover_url: coverUrl || undefined,
    meta: cleanMeta,
    warnings,
  };
}

module.exports = { load, parseFrontMatter, parseList, inlineImages };
