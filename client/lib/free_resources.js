'use strict';

// 免费聚合 client · 最小资源目录（data/free-resources.json）
// 口径来自 internal-docs/free-aggregator-plan-v2-20261216.md + report(3) §六。
// category: 1=API / 2=CLI / 3=MCP·SDK / 4=网页·App·订阅 / 5=异步入口
// 只有 1/2/3 且条款允许的才 counts_as_fuel=true。

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'data', 'free-resources.json');
const CATEGORIES = [1, 2, 3, 4, 5];
const CHANNELS = ['api', 'cli', 'mcp', 'bridge', 'notice'];
const ONBOARD_MODES = ['auto', 'extension', 'none'];
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{6,}|nvapi-[A-Za-z0-9_-]{6,}|tvly-[A-Za-z0-9_-]{6,}|ms-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9._-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xo[xbaprs]-[A-Za-z0-9-]{10,})\b/i;

function load() {
  return JSON.parse(fs.readFileSync(FILE, 'utf8'));
}

function items() {
  return load().items || [];
}

function validate(doc) {
  const errs = [];
  if (!doc || !Array.isArray(doc.items)) return ['catalog: items missing'];
  const seen = new Set();
  for (const it of doc.items) {
    if (!it || !it.id) { errs.push('item without id'); continue; }
    const id = it.id;
    if (seen.has(id)) errs.push(id + ': duplicate id');
    seen.add(id);
    if (!it.label) errs.push(id + ': missing label');
    if (!CATEGORIES.includes(it.category)) errs.push(id + ': bad category');
    if (!CHANNELS.includes(it.channel)) errs.push(id + ': bad channel');
    if (typeof it.counts_as_fuel !== 'boolean') errs.push(id + ': counts_as_fuel must be boolean');
    if (it.counts_as_fuel && (![1, 2, 3].includes(it.category) || !['api', 'cli', 'mcp'].includes(it.channel))) {
      errs.push(id + ': counts_as_fuel requires category 1-3 and channel api/cli/mcp');
    }
    if (!it.free_what) errs.push(id + ': missing free_what');
    if (!it.amount || typeof it.amount.text !== 'string') errs.push(id + ': missing amount.text');
    if (!it.source_url || !/^https:\/\//.test(it.source_url)) errs.push(id + ': missing https source_url');
    if (!it.verified_at || !it.review_by) errs.push(id + ': missing verified_at/review_by');
    else if (!Number.isFinite(Date.parse(it.verified_at)) || !Number.isFinite(Date.parse(it.review_by))) {
      errs.push(id + ': unparseable verified_at/review_by');
    }
    if (!it.data_policy) errs.push(id + ': missing data_policy');
    if (typeof it.sensitive_safe !== 'boolean') errs.push(id + ': sensitive_safe must be boolean');
    if (!it.onboarding || !ONBOARD_MODES.includes(it.onboarding.mode)) errs.push(id + ': bad onboarding.mode');
    if (!('phone_required' in it) || ![true, false, null].includes(it.phone_required)) errs.push(id + ': phone_required must be true/false/null');
    if (it.onboarding && it.onboarding.mode === 'auto' && it.phone_required !== false) errs.push(id + ': auto requires phone_required=false');
    if (it.onboarding && it.onboarding.mode === 'extension' && it.phone_required !== true) errs.push(id + ': extension requires phone_required=true');
    if (SECRET_RE.test(JSON.stringify(it))) errs.push(id + ': looks like a secret inside the catalog');
  }
  const rest = Object.assign({}, doc, { items: undefined });
  if (SECRET_RE.test(JSON.stringify(rest))) errs.push('catalog: looks like a secret inside the catalog');
  return errs;
}

// query({ fuelOnly, category, channel, onboarding }, list?) — list 可传已加载的 items，避免重复读盘
function query(opts, list) {
  opts = opts || {};
  list = Array.isArray(list) ? list : items();
  if (opts.fuelOnly) list = list.filter((x) => x.counts_as_fuel);
  if (opts.category) {
    const c = (Array.isArray(opts.category) ? opts.category : String(opts.category).split(','))
      .map((x) => Number(String(x).trim()))
      .filter((n) => Number.isFinite(n));
    list = list.filter((x) => c.includes(x.category));
  }
  if (opts.channel) list = list.filter((x) => x.channel === opts.channel);
  if (opts.onboarding) list = list.filter((x) => x.onboarding && x.onboarding.mode === opts.onboarding);
  return list;
}

// 按 id 或别名（不分大小写）查一条
function find(idOrAlias, list) {
  const q = String(idOrAlias || '').trim().toLowerCase();
  if (!q) return null;
  const arr = Array.isArray(list) ? list : items();
  return arr.find((x) => String(x.id).toLowerCase() === q
    || (Array.isArray(x.aliases) && x.aliases.some((a) => String(a).toLowerCase() === q))) || null;
}

// review_by 只到日期时按当日 UTC 结束算（当天不算过期）；不可解析视为已过期
function isStale(it, now) {
  if (!it || !it.review_by) return true;
  let deadline = Date.parse(it.review_by);
  if (!Number.isFinite(deadline)) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(it.review_by)) deadline += 24 * 3600 * 1000 - 1;
  return deadline < (now == null ? Date.now() : now);
}

function summary(list) {
  const arr = Array.isArray(list) ? list : items();
  const fuel = arr.filter((x) => x.counts_as_fuel);
  const byOnboard = { auto: 0, extension: 0, none: 0 };
  const byChannel = {};
  let stale = 0;
  for (const x of arr) {
    const m = x.onboarding && x.onboarding.mode;
    if (m && byOnboard[m] != null) byOnboard[m]++;
    byChannel[x.channel] = (byChannel[x.channel] || 0) + 1;
    if (isStale(x)) stale++;
  }
  return { total: arr.length, fuel: fuel.length, stale, byOnboard, byChannel };
}

function clean(s) {
  return String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

function line(it) {
  const flags = [];
  if (it.counts_as_fuel) flags.push('fuel');
  flags.push('c' + it.category, it.channel);
  if (it.onboarding) flags.push(it.onboarding.mode);
  if (it.sensitive_safe) flags.push('sensitive_safe');
  else flags.push('not_sensitive_safe');
  return `${clean(it.id)} [${flags.join('|')}] ${clean(it.label)} — ${clean(it.free_what)}（${clean(it.amount && it.amount.text)}）`;
}

module.exports = {
  FILE, CATEGORIES, CHANNELS, ONBOARD_MODES, SECRET_RE,
  load, items, validate, query, find, isStale, summary, line,
};
