'use strict';

/* 互动限速与审批策略（video engage tick 执行前调用）。
   边界：
   - 策略文件 engage-policy.json（缺省用内置默认值）；运行时状态 engage-policy-state.json（账号冷却）。
   - 只约束互动队列，不触碰发布队列；冷却只按账号生效，其他账号不受影响。
   - 对外部引流（source=discover）默认要求人工审批（approval=approved），draft 一律拦下。 */

const fs = require('fs');
const path = require('path');
const userconfig = require('./userconfig');
const { readJson, writeJsonAtomic, normUrl } = require('./engageutil');

const DEFAULT_POLICY = {
  version: 1,
  daily_limits: { comment: 10, reply: 15, like: 30 },
  min_interval_seconds: 90,
  same_url_max_per_account: { comment: 1 },
  external_requires_approval: true,
  cooldown_seconds: 3600,
  forbidden_patterns: [
    { code: 'url', re: 'https?://|www\\.', label: '链接' },
    { code: 'phone', re: '(?<!\\d)1[3-9]\\d{9}(?!\\d)', label: '手机号' },
    { code: 'wechat', re: '微信|weixin|wechat|(?<![a-z])wx(?![a-z])|(?<![a-z])vx(?![a-z])', label: '微信号/微信' },
    { code: 'qrcode', re: '二维码|扫码', label: '二维码' },
  ],
};

function policyFile() { return path.join(userconfig.home(), 'engage-policy.json'); }
function stateFile() { return path.join(userconfig.home(), 'engage-policy-state.json'); }

function loadPolicy() {
  const file = readJson(policyFile(), {});
  // 深拷贝默认值：daily_limits / same_url_max_per_account / forbidden_patterns 不能与模块默认共享引用。
  const p = JSON.parse(JSON.stringify(DEFAULT_POLICY));
  if (file && typeof file === 'object') {
    for (const k of Object.keys(DEFAULT_POLICY)) {
      if (file[k] === undefined) continue;
      if (k === 'daily_limits') p[k] = Object.assign({}, p[k], file[k] || {});
      else if (k === 'same_url_max_per_account' && file[k] && typeof file[k] === 'object') p[k] = Object.assign({}, p[k], file[k]);
      else p[k] = file[k];
    }
  }
  return p;
}

function loadState() {
  const s = readJson(stateFile(), {});
  if (!s || typeof s !== 'object') return { accounts: {} };
  if (!s.accounts || typeof s.accounts !== 'object') s.accounts = {};
  return s;
}
function saveState(s) { writeJsonAtomic(stateFile(), s); }

function checkText(text, policy) {
  const t = String(text || '');
  if (!t.trim()) return { ok: false, code: 'empty_text', reason: '文案为空' };
  const pats = (policy && Array.isArray(policy.forbidden_patterns)) ? policy.forbidden_patterns : DEFAULT_POLICY.forbidden_patterns;
  for (const p of pats) {
    if (!p || typeof p.re !== 'string' || p.re.length > 200) continue;
    let re;
    try { re = new RegExp(p.re, 'i'); } catch (_) { continue; }
    if (re.test(t)) return { ok: false, code: 'forbidden_text', reason: '文案含禁止内容（' + (p.label || p.code) + '）' };
  }
  return { ok: true };
}

function localDate(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

function jobTime(j) {
  return Number(j.done_at ? Date.parse(j.done_at) : 0)
    || Number(j.last_attempt_ts || 0)
    || Number(j.updated_at ? Date.parse(j.updated_at) : 0)
    || 0;
}

// 执行前检查：返回 {ok:true} 或 {ok:false, code, reason}。
function check(job, queue, opts = {}) {
  const policy = opts.policy || loadPolicy();
  const now = Number(opts.now || Date.now());
  const q = Array.isArray(queue) ? queue : [];
  const approval = job.approval === undefined || job.approval === null ? 'approved' : String(job.approval);
  if (approval === 'rejected' || (approval !== 'approved' && (policy.external_requires_approval || job.source === 'discover'))) {
    return { ok: false, code: 'approval', reason: '任务未审批（approval=' + approval + '），需人工 approve 后才执行' };
  }
  if (job.action === 'comment' || job.action === 'reply') {
    const tx = checkText(job.text, policy);
    if (!tx.ok) return tx;
  }
  const st = loadState();
  const acct = st.accounts[String(job.account || '')];
  if (acct && Number(acct.cooldown_until) > now) {
    return { ok: false, code: 'cooldown', reason: '账号 ' + job.account + ' 冷却中（' + (acct.reason || '风险') + '，至 ' + new Date(Number(acct.cooldown_until)).toISOString() + '）' };
  }
  const limit = Number((policy.daily_limits || {})[job.action] || 0);
  const today = localDate(now);
  if (limit > 0) {
    const used = q.filter((x) => x.account === job.account && x.action === job.action && x.status === 'done' && localDate(jobTime(x)) === today).length;
    if (used >= limit) return { ok: false, code: 'daily_limit', reason: '账号 ' + job.account + ' 今日 ' + job.action + ' 已达上限 ' + limit };
  }
  const intervalMs = Number(policy.min_interval_seconds || 0) * 1000;
  if (intervalMs > 0) {
    let last = 0;
    for (const x of q) {
      if (x.account !== job.account) continue;
      if (Number(x.attempts || 0) <= 0) continue;
      if (x.id === job.id) continue;
      const t = jobTime(x);
      if (t > last) last = t;
    }
    if (last && now - last < intervalMs) {
      return { ok: false, code: 'interval', reason: '账号 ' + job.account + ' 距上次动作不足 ' + policy.min_interval_seconds + ' 秒' };
    }
  }
  const sameMax = Number((policy.same_url_max_per_account || {})[job.action] || 0);
  if (sameMax > 0) {
    // 只统计已进入执行的（running/done）。把 pending 同伴算进来会让两条同 URL 的待执行任务互相拦住。
    const jobUrl = normUrl(job.url);
    const used = q.filter((x) => x.platform === job.platform && normUrl(x.url) === jobUrl && x.account === job.account
      && x.action === job.action && x.id !== job.id
      && (x.approval === undefined || x.approval === 'approved')
      && ['running', 'done'].includes(x.status)).length;
    if (used >= sameMax) return { ok: false, code: 'same_url', reason: '同视频同账号 ' + job.action + ' 已达上限 ' + sameMax };
  }
  return { ok: true };
}

function recordCooldown(account, reason, opts = {}) {
  const policy = opts.policy || loadPolicy();
  const now = Number(opts.now || Date.now());
  const sec = Number(opts.seconds || policy.cooldown_seconds || 3600);
  const s = loadState();
  s.accounts[String(account || '')] = { cooldown_until: now + sec * 1000, reason: String(reason || ''), set_at: new Date(now).toISOString() };
  saveState(s);
  return s.accounts[String(account || '')];
}

function clearCooldown(account) {
  const s = loadState();
  delete s.accounts[String(account || '')];
  saveState(s);
}

function logDecision(job, decision) {
  try {
    const dir = path.join(userconfig.home(), 'engage-logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'policy-decisions.jsonl'), JSON.stringify({
      at: new Date().toISOString(), job_id: job.id, platform: job.platform, account: job.account,
      action: job.action, ok: !!decision.ok, code: decision.code || '', reason: decision.reason || '',
    }) + '\n');
  } catch (_) {}
}

function summary(queue, opts = {}) {
  const policy = opts.policy || loadPolicy();
  const now = Number(opts.now || Date.now());
  const today = localDate(now);
  const q = Array.isArray(queue) ? queue : [];
  const usage = {};
  for (const x of q) {
    if (x.status !== 'done' || localDate(jobTime(x)) !== today) continue;
    const a = String(x.account || '');
    if (!usage[a]) usage[a] = {};
    usage[a][x.action] = (usage[a][x.action] || 0) + 1;
  }
  const state = loadState();
  const cooldowns = {};
  for (const [acct, info] of Object.entries(state.accounts || {})) {
    if (Number(info.cooldown_until) > now) cooldowns[acct] = info;
  }
  return { policy, today, usage, cooldowns };
}

module.exports = {
  DEFAULT_POLICY, policyFile, stateFile, loadPolicy, loadState, saveState,
  checkText, check, recordCooldown, clearCooldown, logDecision, summary, localDate,
};
