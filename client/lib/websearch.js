'use strict';

// 联网取证工具（Tavily）：给 agent 的 web_search / web_read / web_research。
// - 用户自己的 key：本机 secrets（DPAPI，名 'tavily'）保存；环境变量 TAVILY_API_KEY 仅作兜底。
// - 本地 credits 账本：<home>/web-ledger.json（只记 时间/工具/credits/时延/成败，不记 query 与结果）。
// - 默认 basic；advanced 需显式传；research 必须 confirm:true 且只跑 mini（按 110 credits 上限预记）。

const fs = require('fs');
const path = require('path');
const secrets = require('./secrets');
const userconfig = require('./userconfig');

const SECRET_NAME = 'tavily';
const RESERVE_RESEARCH = 110;   // mini 4–110 credits/次，按上限预留
const DEFAULT_MAX_CHARS = 12000;

function apiBase() {
  return String(process.env.TAVILY_API_BASE || 'https://api.tavily.com').replace(/\/+$/, '');
}

function monthlyCap() {
  const n = Number(process.env.TAVILY_MONTHLY_CAP);
  return Number.isFinite(n) && n > 0 ? n : 1000;
}

function pollMs() {
  const n = Number(process.env.TAVILY_POLL_MS);
  return Number.isFinite(n) && n >= 0 ? n : 3000;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mask(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 10) return '****';
  return s.slice(0, 6) + '…' + s.slice(-4);
}

let _keyCache;   // 进程内缓存：DPAPI 解密要 spawn PowerShell（秒级），不能每次 API 调用都解

function getKey() {
  if (_keyCache) return _keyCache;
  const s = secrets.getSecret(SECRET_NAME) || {};
  if (s.api_key) { _keyCache = { key: String(s.api_key), source: 'local' }; return _keyCache; }
  const env = String(process.env.TAVILY_API_KEY || '');
  if (env) { _keyCache = { key: env, source: 'env' }; return _keyCache; }
  _keyCache = { key: '', source: '' };
  return _keyCache;
}

function setKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (!/^tvly-[A-Za-z0-9_-]{10,}$/.test(k)) throw new Error('Tavily key 格式应为 tvly- 开头（在 tavily.com 控制台复制）');
  const r = secrets.setSecret(SECRET_NAME, { api_key: k });
  _keyCache = { key: k, source: 'local' };
  return r;
}

function deleteKey() { _keyCache = undefined; return secrets.deleteSecret(SECRET_NAME); }

// ---------- 本机 credits 账本 ----------
function ledgerFile() {
  return path.join(userconfig.home(), 'web-ledger.json');
}

function ledgerRead() {
  try {
    const j = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
    if (j && Array.isArray(j.entries)) return j;
  } catch (_) { /* 缺失/损坏视为空账本 */ }
  return { version: 1, entries: [] };
}

function ledgerWrite(j) {
  const f = ledgerFile();
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); } catch (_) {}
  const tmp = f + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n');
  fs.renameSync(tmp, f);
}

function monthKey(d) {
  const dt = d ? new Date(d) : new Date();
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
}

function ledgerAdd(entry) {
  const j = ledgerRead();
  j.entries.push(Object.assign({ ts: new Date().toISOString(), month: monthKey() }, entry));
  if (j.entries.length > 1000) j.entries = j.entries.slice(-1000);
  ledgerWrite(j);
}

function monthCredits() {
  const mk = monthKey();
  return ledgerRead().entries
    .filter((e) => e.month === mk)
    .reduce((a, e) => a + (Number(e.credits) || 0), 0);
}

function status() {
  const k = getKey();
  const j = ledgerRead();
  const mk = monthKey();
  const me = j.entries.filter((e) => e.month === mk);
  return {
    ok: true,
    configured: !!k.key,
    key_source: k.source || null,
    key: mask(k.key),
    month: mk,
    month_credits: me.reduce((a, e) => a + (Number(e.credits) || 0), 0),
    month_calls: me.length,
    cap: monthlyCap(),
    ledger_file: ledgerFile(),
    recent: j.entries.slice(-5),
  };
}

function budgetBlock(need) {
  const spent = monthCredits();
  const cap = monthlyCap();
  if (spent + need > cap) {
    return `本机账本本月已记 ${spent}/${cap} credits，再加本次约 ${need} 会超上限（Tavily 控制台/账本对账后可调 TAVILY_MONTHLY_CAP）`;
  }
  return '';
}

// ---------- HTTP ----------
async function apiRequest(pathname, opts = {}) {
  const k = getKey();
  if (!k.key) {
    const e = new Error('未配置 Tavily key：先运行 srvprice-client web setup（本机 DPAPI 保存），或设环境变量 TAVILY_API_KEY');
    e.code = 'no_key';
    throw e;
  }
  const res = await fetch(apiBase() + pathname, {
    method: opts.method || 'POST',
    headers: {
      authorization: 'Bearer ' + k.key,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* 非 JSON 响应 */ }
  return { status: res.status, json, text };
}

function apiError(r) {
  const j = r.json || {};
  const detail = typeof j.detail === 'string' ? j.detail
    : (typeof j.message === 'string' ? j.message
      : (typeof j.error === 'string' ? j.error : ''));
  return `Tavily API ${r.status}${detail ? '：' + detail.slice(0, 200) : ''}`;
}

function usageNow(extra) {
  const spent = monthCredits();
  return Object.assign({ month_credits: spent, cap: monthlyCap() }, extra || {});
}

// ---------- search ----------
async function search(args = {}) {
  const query = String(args.query || '').trim();
  if (!query) return { ok: false, error: 'query 必填' };
  if (query.length > 400) return { ok: false, error: 'query 过长（<=400 字符）' };
  const depth = args.search_depth === 'advanced' ? 'advanced' : 'basic';
  const maxResults = Math.min(20, Math.max(1, Number(args.max_results) || 5));
  const topic = args.topic === 'news' ? 'news' : 'general';
  const body = { query, search_depth: depth, topic, max_results: maxResults, include_usage: true };
  if (topic === 'news' && args.days != null && Number.isFinite(Number(args.days))) {
    body.days = Math.max(1, Math.round(Number(args.days)));
  }
  if (Array.isArray(args.include_domains) && args.include_domains.length) {
    body.include_domains = args.include_domains.map(String).filter(Boolean).slice(0, 20);
  }
  if (Array.isArray(args.exclude_domains) && args.exclude_domains.length) {
    body.exclude_domains = args.exclude_domains.map(String).filter(Boolean).slice(0, 20);
  }
  const est = depth === 'advanced' ? 2 : 1;
  const block = budgetBlock(est);
  if (block) return { ok: false, error: block };

  const t0 = Date.now();
  let r;
  try { r = await apiRequest('/search', { body }); }
  catch (e) {
    if (e.code === 'no_key') return { ok: false, error: e.message };
    ledgerAdd({ tool: 'web_search', ok: false, error_type: 'network', credits: 0, credits_est: est });
    return { ok: false, error: 'Tavily API 请求失败：' + (e.message || e) };
  }
  const ms = Date.now() - t0;
  if (r.status !== 200 || !r.json) {
    ledgerAdd({ tool: 'web_search', ok: false, error_type: 'http_' + r.status, credits: 0, credits_est: est });
    return { ok: false, error: apiError(r) };
  }
  const d = r.json;
  const apiCredits = d.usage && Number.isFinite(Number(d.usage.credits)) ? Number(d.usage.credits) : null;
  const credits = Math.max(apiCredits || 0, est);
  ledgerAdd({ tool: 'web_search', ok: true, ms, depth, credits, credits_api: apiCredits, credits_est: est });
  const results = (d.results || []).map((x) => {
    const o = {
      title: String(x.title || ''), url: String(x.url || ''),
      content: String(x.content || '').slice(0, 1200),
    };
    if (x.score != null) o.score = x.score;
    if (x.published_date) o.published_date = x.published_date;
    return o;
  });
  return {
    ok: true, query, search_depth: depth,
    ...(d.answer ? { answer: String(d.answer) } : {}),
    results, credits, ms, usage: usageNow(),
  };
}

// ---------- read (extract) ----------
async function read(args = {}) {
  let urls = Array.isArray(args.urls) ? args.urls : (args.url ? [args.url] : []);
  urls = urls.map((u) => String(u || '').trim()).filter(Boolean);
  if (!urls.length) return { ok: false, error: 'urls 必填（1-20 个 http/https 链接）' };
  if (urls.length > 20) return { ok: false, error: 'urls 一次最多 20 个' };
  for (const u of urls) {
    let p;
    try { p = new URL(u); } catch (_) { return { ok: false, error: '无效 URL：' + u.slice(0, 80) }; }
    if (!/^https?:$/.test(p.protocol)) return { ok: false, error: '只支持 http/https URL：' + u.slice(0, 80) };
  }
  const depth = args.extract_depth === 'advanced' ? 'advanced' : 'basic';
  const maxChars = Math.min(50000, Math.max(500, Number(args.max_chars) || DEFAULT_MAX_CHARS));
  const est = Math.ceil(urls.length / 5) * (depth === 'advanced' ? 2 : 1);
  const block = budgetBlock(est);
  if (block) return { ok: false, error: block };

  const t0 = Date.now();
  let r;
  try { r = await apiRequest('/extract', { body: { urls, extract_depth: depth, include_usage: true } }); }
  catch (e) {
    if (e.code === 'no_key') return { ok: false, error: e.message };
    ledgerAdd({ tool: 'web_read', ok: false, error_type: 'network', credits: 0, credits_est: est });
    return { ok: false, error: 'Tavily API 请求失败：' + (e.message || e) };
  }
  const ms = Date.now() - t0;
  if (r.status !== 200 || !r.json) {
    ledgerAdd({ tool: 'web_read', ok: false, error_type: 'http_' + r.status, credits: 0, credits_est: est });
    return { ok: false, error: apiError(r) };
  }
  const d = r.json;
  const results = (d.results || []).map((x) => {
    const full = String(x.raw_content || x.content || '');
    const content = full.slice(0, maxChars);
    const o = { url: String(x.url || ''), title: String(x.title || ''), content };
    if (full.length > maxChars) o.truncated = true;
    return o;
  });
  const failed = (d.failed_results || []).map((x) => ({ url: String((x && x.url) || ''), error: String((x && (x.error || x.message)) || '').slice(0, 200) }));
  const estDone = Math.ceil(results.length / 5) * (depth === 'advanced' ? 2 : 1);
  const apiCredits = d.usage && Number.isFinite(Number(d.usage.credits)) ? Number(d.usage.credits) : null;
  const credits = Math.max(apiCredits || 0, estDone);
  ledgerAdd({ tool: 'web_read', ok: true, ms, depth, urls: urls.length, succeeded: results.length, credits, credits_api: apiCredits, credits_est: estDone });
  return {
    ok: true, extract_depth: depth, results, failed_results: failed,
    credits, ms, usage: usageNow(),
  };
}

// ---------- research（显式确认，只 mini） ----------
async function pollResearch(rid, opts = {}) {
  const maxMs = opts.maxMs != null ? opts.maxMs : 60000;
  const t0 = Date.now();
  for (;;) {
    let r;
    try { r = await apiRequest('/research/' + encodeURIComponent(rid), { method: 'GET', timeoutMs: 30000 }); }
    catch (e) {
      if (e.code === 'no_key') return { ok: false, error: e.message };
      return { ok: false, error: 'Tavily API 请求失败：' + (e.message || e), request_id: rid };
    }
    if (r.status !== 200 || !r.json) return { ok: false, error: apiError(r), request_id: rid };
    const d = r.json;
    if (d.status === 'completed') {
      return {
        ok: true, status: 'completed', request_id: rid,
        content: String(d.content || ''),
        ...(d.sources ? { sources: d.sources } : {}),
        note: '引用编号 [n] 需抽查；credits 已按上限 110 预记，/usage 月度对账',
      };
    }
    if (d.status === 'failed') return { ok: false, error: 'research 失败', request_id: rid };
    if (Date.now() - t0 >= maxMs) {
      return { ok: true, status: d.status || 'in_progress', request_id: rid,
        hint: '研究仍在进行：用同一工具传 { request_id } 再查' };
    }
    await sleep(pollMs());
  }
}

async function research(args = {}) {
  if (args.request_id) return pollResearch(String(args.request_id));
  const input = String(args.input || '').trim();
  if (!input) return { ok: false, error: 'input 必填（研究问题）；查已有任务请传 request_id' };
  if (args.confirm !== true) {
    return { ok: false, error: 'research 有费用（mini 4–110 credits/次，按上限 110 预留）；确认后传 confirm: true 才执行' };
  }
  const model = String(args.model || 'mini');
  if (model !== 'mini') return { ok: false, error: '当前只允许 model=mini（pro 15–250 credits 未开放）' };
  const block = budgetBlock(RESERVE_RESEARCH);
  if (block) return { ok: false, error: block };

  let r;
  try { r = await apiRequest('/research', { body: { input, model: 'mini' } }); }
  catch (e) {
    if (e.code === 'no_key') return { ok: false, error: e.message };
    return { ok: false, error: 'Tavily API 请求失败：' + (e.message || e) };
  }
  if (r.status !== 200 || !r.json) return { ok: false, error: apiError(r) };
  const d = r.json;
  const rid = d.request_id;
  if (!rid) return { ok: false, error: 'Tavily 未返回 request_id：' + JSON.stringify(d).slice(0, 200) };
  ledgerAdd({ tool: 'web_research', ok: true, status: d.status || 'pending', credits: RESERVE_RESEARCH, credits_est: RESERVE_RESEARCH, request_id: rid });
  if (d.status === 'completed' && d.content) {
    return { ok: true, status: 'completed', request_id: rid, content: String(d.content),
      credits_reserved: RESERVE_RESEARCH, usage: usageNow() };
  }
  const polled = await pollResearch(rid);
  return Object.assign({ credits_reserved: RESERVE_RESEARCH, usage: usageNow() }, polled);
}

module.exports = {
  SECRET_NAME, RESERVE_RESEARCH, DEFAULT_MAX_CHARS,
  apiBase, monthlyCap, mask, getKey, setKey, deleteKey,
  ledgerFile, ledgerRead, ledgerAdd, monthCredits, status,
  search, read, research, pollResearch,
};
