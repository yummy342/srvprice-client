'use strict';

// 发布数据抽取：标题前缀定位 + 片段截取 + 审核/阅读/违规正则。
// 纯函数，便于单测；配置语义见 stats/platforms.json。

const TITLE_KEY_LEN = 12;
const MIN_KEY_LEN = 6;
const DEFAULT_SNIP_CHARS = 800;

const normText = (s) => String(s || '').replace(/\s+/g, '');

// 原始文本 + 去空白文本一起传，取数字用原文（保留空格），标题定位用去空白文本。
function makeSegs(texts) {
  return (texts || []).map((t) => ({ raw: String(t || ''), norm: normText(t) }));
}

const reCache = new WeakMap();
function compiled(sc) {
  let c = reCache.get(sc);
  if (c) return c;
  const rx = (src) => { try { return src ? new RegExp(src) : null; } catch (_) { return null; } };
  c = {
    rowEnd: rx(sc.row_end_re),
    audits: (sc.audit || []).map((a) => ({ re: rx(a.re), status: a.status })).filter((a) => a.re),
    view: rx(sc.view_re),
    violation: rx(sc.violation_re),
  };
  reCache.set(sc, c);
  return c;
}

function extractStats(sc, segs, title) {
  const key = normText(title).slice(0, TITLE_KEY_LEN);
  if (key.length < MIN_KEY_LEN) return null;
  const c = compiled(sc);
  const snipChars = Number(sc.snippet_chars || DEFAULT_SNIP_CHARS);
  const cut = (src, start, raw) => {
    let s = src.slice(start, start + snipChars);
    if (c.rowEnd) {
      const em = c.rowEnd.exec(src.slice(start + key.length));
      if (em) s = src.slice(start, start + key.length + em.index);
    }
    if (raw && sc.audit_chars) return { snip: s, auditSnip: s.slice(0, Number(sc.audit_chars)) };
    return { snip: s, auditSnip: s };
  };
  let picked = null;
  for (const seg of segs) {
    const ridx = seg.raw.indexOf(key);
    if (ridx >= 0) { picked = cut(seg.raw, ridx, true); break; }
    const nidx = seg.norm.indexOf(key);
    if (nidx >= 0) { picked = cut(seg.norm, nidx, false); break; }
  }
  if (!picked) return null;
  const { snip, auditSnip } = picked;
  let audit = null;
  for (const a of c.audits) {
    if (a.re.test(auditSnip)) { audit = a.status; break; }
  }
  if (!audit && sc.audit_default) audit = sc.audit_default;
  let views = null;
  if (c.view) {
    const vm = c.view.exec(snip);
    if (vm) views = Number(vm[1]);
  }
  let violation = '';
  if (c.violation) {
    const vx = c.violation.exec(snip);
    if (vx) violation = String(vx[1] || '').trim();
  }
  if (!audit && views == null) return null;
  return { audit, views, violation };
}

function parseTabId(detail) {
  const m = /new_tab:(\d+)/.exec(String(detail || ''));
  return m ? Number(m[1]) : null;
}

// 逐篇模式会直接打开台账里的 URL：只允许公网 https，避免拿登录态浏览器访问本机/内网。
function isPublicHttpsUrl(raw) {
  let u;
  try { u = new URL(raw); } catch (_) { return false; }
  if (u.protocol !== 'https:') return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return false;
  return true;
}

module.exports = {
  normText, makeSegs, extractStats, parseTabId, isPublicHttpsUrl,
  TITLE_KEY_LEN, MIN_KEY_LEN,
};
