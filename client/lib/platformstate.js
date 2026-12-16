'use strict';

// 平台登录态持久记录：platform-state.json。
// 只存探测结论与时间（logged_in/checked_at/reason/probe_source/cookie 过期时间），
// 不存 cookie 值或任何凭据。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

function statePath() {
  return path.join(cfg.appDir(), 'platform-state.json');
}

function keyOf(platform, account = 'default') {
  return String(platform) + '|' + String(account || 'default');
}

function readAll() {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return j && typeof j === 'object' && j.platforms && typeof j.platforms === 'object'
      ? j : { schema: 1, platforms: {} };
  } catch (_) {
    return { schema: 1, platforms: {} };
  }
}

function writeAll(data) {
  cfg.ensureDir(cfg.appDir());
  const out = Object.assign({ schema: 1, updated_at: new Date().toISOString(), platforms: {} }, data);
  fs.writeFileSync(statePath(), JSON.stringify(out, null, 2) + '\n');
  return out;
}

function isAuthedPayload(r) {
  if (r === true) return true;
  if (!r || typeof r !== 'object') return false;
  if (r.authenticated === true || r.loggedIn === true || r.logged_in === true) return true;
  if (r.auth && typeof r.auth === 'object') return isAuthedPayload(r.auth);
  return false;
}

// 登录墙文本映射（无 MCP checkAuth 的平台用页面 probe 文本）。
function classifyLoginText(text) {
  const s = String(text || '');
  if (/短信验证|sms|安全验证/.test(s)) return { logged_in: true, reason: 'sms_verify_required' };
  if (/扫码登录|密码登录|请先登录|请登录|未登录|登录后/.test(s)) return { logged_in: false, reason: 'login_wall' };
  return { logged_in: null, reason: 'unknown' };
}

function get(platform, account = 'default', { maxAgeMs = 5 * 60 * 1000, now = Date.now() } = {}) {
  const all = readAll();
  const rec = all.platforms[keyOf(platform, account)];
  if (!rec) return null;
  if (!maxAgeMs) return rec;
  const t = Date.parse(rec.checked_at || '');
  if (!Number.isFinite(t)) return null;
  if (now - t > maxAgeMs) return null;
  return rec;
}

function set(platform, account, rec) {
  const all = readAll();
  const key = keyOf(platform, account);
  all.platforms[key] = Object.assign({}, all.platforms[key] || {}, rec, {
    platform, account: account || 'default',
  });
  writeAll(all);
  return all.platforms[key];
}

// 记录一次 probe 结果。probe 抛错（infra）时不清空已有 logged_in，只记 last_probe_error。
function recordProbeResult(platform, account, result, { now = new Date(), source = 'mcp.checkAuth' } = {}) {
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  if (result && result.error === 'infra_error') {
    const prev = readAll().platforms[keyOf(platform, account)] || {};
    return set(platform, account, Object.assign({}, prev, {
      last_probe_at: at, last_probe_error: String(result.message || 'infra_error'),
      probe_source: source,
    }));
  }
  const logged = isAuthedPayload(result);
  return set(platform, account, {
    logged_in: logged,
    checked_at: at,
    last_probe_at: at,
    last_probe_error: null,
    reason: result && result.reason ? result.reason : (logged ? 'ok' : 'not_logged_in'),
    probe_source: source,
  });
}

async function probeWithMcp(platform, mcp, account = 'default', { now = new Date(), source = 'mcp.checkAuth' } = {}) {
  if (!mcp || typeof mcp.checkAuth !== 'function') {
    return recordProbeResult(platform, account, { error: 'infra_error', message: 'mcp unavailable' }, { now, source });
  }
  try {
    const r = await mcp.checkAuth(platform);
    return recordProbeResult(platform, account, r, { now, source });
  } catch (e) {
    return recordProbeResult(platform, account, { error: 'infra_error', message: e.message }, { now, source });
  }
}

// 把 supervisor.snapshot() 里的 platforms 映射落盘（listPlatforms(false) 的结论）。
function recordFromSnapshot(platforms, account = 'default', { now = new Date(), source = 'mcp.listPlatforms' } = {}) {
  if (!platforms || typeof platforms !== 'object') return [];
  const out = [];
  for (const [platform, info] of Object.entries(platforms)) {
    if (!info || typeof info !== 'object') continue;
    if (info.authenticated === undefined || info.authenticated === null) continue;
    out.push(recordProbeResult(platform, account, { authenticated: !!info.authenticated }, { now, source }));
  }
  return out;
}

// cookie 只记录来源/文件/时间元数据，不碰内容。
function recordCookieSave({ account = 'default', platforms = [], file = '', savedAt = new Date() } = {}) {
  const at = (savedAt instanceof Date ? savedAt : new Date(savedAt)).toISOString();
  const out = [];
  for (const p of platforms) {
    const platform = typeof p === 'string' ? p : (p && p.platform);
    if (!platform) continue;
    out.push(set(platform, account, {
      cookie_saved_at: at,
      cookie_source: 'cookies save',
      cookie_file: file ? path.basename(String(file)) : '',
    }));
  }
  return out;
}

function summary() {
  const all = readAll();
  const out = { updated_at: all.updated_at || null, accounts: {} };
  for (const [key, rec] of Object.entries(all.platforms)) {
    const [platform, account] = key.split('|');
    const a = account || 'default';
    out.accounts[a] = out.accounts[a] || {};
    out.accounts[a][platform] = {
      logged_in: rec.logged_in === true ? true : (rec.logged_in === false ? false : null),
      checked_at: rec.checked_at || rec.last_probe_at || null,
      reason: rec.last_probe_error ? 'infra_error' : (rec.reason || null),
      probe_source: rec.probe_source || null,
      cookie_saved_at: rec.cookie_saved_at || null,
    };
  }
  return out;
}

module.exports = {
  statePath, keyOf, readAll, writeAll, isAuthedPayload, classifyLoginText,
  get, set, recordProbeResult, probeWithMcp, recordFromSnapshot, recordCookieSave, summary,
};
