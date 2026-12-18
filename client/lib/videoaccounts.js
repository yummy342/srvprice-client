'use strict';

/* 视频平台多账号 cookie 管理（按平台存、按账号名做跨平台对齐）。
   设计：
   - 逻辑账号名 = 跨平台同一身份的标签（例如手机号尾号/序号 phone1）；同一账号名在不同平台各存一份 cookie。
   - 存储：%LOCALAPPDATA%/srvprice-client/video-accounts/platforms/<platform>/<name>.json（0600）。
   - 兼容旧版整包快照 video-accounts/<name>.json：按域名过滤后作为各平台账号来源。
   - 切换：只清目标平台的视频域 cookie，再导入该平台该账号的 cookie，避免切小红书账号把抖音登录也清掉。
   - 账号顺序：可写 video-accounts/order.json 指定顺序；否则自然排序（数字优先）。
   - 不打印 cookie 值；只返回计数/域名/过期时间。 */

const fs = require('fs');
const path = require('path');
const userconfig = require('./userconfig');
const bc = require('./bridgeclient');
const bridgePort = require('./bridgeport');

function resolvePort(port) {
  const n = Number(port);
  return Number.isFinite(n) && n > 0 ? n : bridgePort();
}

const PLATFORMS = {
  douyin: { name: '抖音', domains: ['douyin.com'], urls: ['https://creator.douyin.com/'] },
  xiaohongshu: { name: '小红书', domains: ['xiaohongshu.com'], urls: ['https://creator.xiaohongshu.com/'] },
  'weixin-channels': { name: '视频号', domains: ['channels.weixin.qq.com'], urls: ['https://channels.weixin.qq.com/'] },
  kuaishou: { name: '快手', domains: ['kuaishou.com'], urls: ['https://cp.kuaishou.com/'] },
  bilibili: { name: 'B站', domains: ['bilibili.com'], urls: ['https://member.bilibili.com/'] },
};
const VIDEO_DOMAINS = [...new Set(Object.values(PLATFORMS).flatMap((p) => p.domains))];
const VIDEO_URLS = Object.values(PLATFORMS).flatMap((p) => p.urls);
// 判定该平台是否真的登录：游客访问登录页也会种匿名 cookie，不能只看数量。
const AUTH_COOKIES = {
  douyin: ['sessionid', 'sessionid_ss'],
  xiaohongshu: ['web_session'],
  'weixin-channels': ['sessionid'],
  kuaishou: ['passToken'],
  bilibili: ['SESSDATA'],
};
function isPlatform(platform) {
  return typeof platform === 'string' && Object.prototype.hasOwnProperty.call(PLATFORMS, platform);
}
function isAuthed(platform, cookies) {
  const wanted = Object.prototype.hasOwnProperty.call(AUTH_COOKIES, platform) ? AUTH_COOKIES[platform] : [];
  const arr = Array.isArray(cookies) ? cookies : [];
  const nowSec = Date.now() / 1000;
  return arr.some((c) => {
    if (!c || !wanted.includes(c.name)) return false;
    if (String(c.value || '').length === 0) return false;
    const exp = Number(c.expires);
    if (Number.isFinite(exp) && exp > 0 && exp <= nowSec) return false;
    return true;
  });
}

function dir() { return path.join(userconfig.home(), 'video-accounts'); }
function platformsDir() { return path.join(dir(), 'platforms'); }
function legacyFile(name) { return path.join(dir(), name + '.json'); }
function platformFile(platform, name) { return path.join(platformsDir(), platform, name + '.json'); }
function orderFile() { return path.join(dir(), 'order.json'); }
function validName(name) {
  return /^[A-Za-z0-9._-]{1,40}$/.test(String(name || '')) && String(name) !== 'default' && String(name) !== 'platforms' && String(name) !== 'order';
}
function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dft; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch (_) {}
  fs.renameSync(tmp, file);
}
function domainMatches(cookieDomain, domains) {
  const cd = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  if (!cd) return false;
  return domains.some((d) => {
    const x = String(d).replace(/^\./, '').toLowerCase();
    return cd === x || cd.endsWith('.' + x);
  });
}
function filterForPlatform(cookies, platform) {
  const conf = isPlatform(platform) ? PLATFORMS[platform] : null;
  if (!conf) return [];
  return (Array.isArray(cookies) ? cookies : []).filter((c) => c && domainMatches(c.domain, conf.domains));
}
function statsOf(cookies) {
  const arr = Array.isArray(cookies) ? cookies : [];
  const hosts = [...new Set(arr.map((c) => String(c.domain || '').replace(/^\./, '')).filter(Boolean))].sort();
  const exp = arr.map((c) => Number(c.expires) || 0).filter((x) => x > 0);
  return {
    cookie_count: arr.length,
    hosts,
    expires_at: exp.length ? new Date(Math.min(...exp) * 1000).toISOString() : '',
  };
}

function readPlatform(name, platform) {
  if (!validName(name) || !isPlatform(platform)) return null;
  const pf = platformFile(platform, name);
  if (fs.existsSync(pf)) {
    const d = readJson(pf, null);
    if (!d) return null;
    const raw = Array.isArray(d.cookies) ? d.cookies : [];
    const cookies = filterForPlatform(raw, platform);
    const st = statsOf(cookies);
    return { name, platform, saved_at: d.saved_at || '', domains: PLATFORMS[platform].domains, cookies, ...st };
  }
  const lf = legacyFile(name);
  if (fs.existsSync(lf)) {
    const d = readJson(lf, null);
    const all = d && Array.isArray(d.cookies) ? d.cookies : [];
    const cookies = filterForPlatform(all, platform);
    if (!cookies.length) return null;
    const st = statsOf(cookies);
    return { name, platform, saved_at: d.saved_at || '', domains: PLATFORMS[platform].domains, cookies, ...st, legacy: true };
  }
  return null;
}

function read(name) {
  if (!validName(name)) return null;
  return readJson(legacyFile(name), null);
}

function platformsForAccount(name) {
  const out = {};
  for (const platform of Object.keys(PLATFORMS)) {
    const d = readPlatform(name, platform);
    if (d && d.cookies.length && isAuthed(platform, d.cookies)) {
      out[platform] = { cookies: d.cookies.length, saved_at: d.saved_at || '', expires_at: d.expires_at || '' };
    }
  }
  return out;
}

const LOGIN_URLS = {
  douyin: 'https://creator.douyin.com/',
  xiaohongshu: 'https://creator.xiaohongshu.com/',
  'weixin-channels': 'https://channels.weixin.qq.com/platform',
  kuaishou: 'https://cp.kuaishou.com/',
  bilibili: 'https://member.bilibili.com/platform/home',
};

async function clearPlatforms(platforms, { port } = {}) {
  const p = resolvePort(port);
  const list = (Array.isArray(platforms) ? platforms : String(platforms || '').split(','))
    .map((x) => String(x || '').trim()).filter(Boolean);
  if (!list.length) throw new Error('至少需要一个平台');
  const out = {};
  for (const plat of list) {
    if (!isPlatform(plat)) throw new Error('未知平台：' + plat);
    const cf = PLATFORMS[plat];
    const clr = await bc.execStep({
      step_id: 'video-account-clear-' + plat,
      do: { action: 'cookies_clear', domains: cf.domains, urls: cf.urls },
    }, 120000, { port: p });
    if (!clr || !clr.ok) throw new Error('清理' + cf.name + '旧 cookie 失败：' + ((clr && clr.error) || 'unknown'));
    out[plat] = Number((clr.detail && clr.detail.removed) || 0);
  }
  return out;
}

async function openLoginPages(platforms, { port } = {}) {
  const p = resolvePort(port);
  const list = (Array.isArray(platforms) ? platforms : String(platforms || '').split(','))
    .map((x) => String(x || '').trim()).filter(Boolean);
  if (!list.length) throw new Error('至少需要一个平台');
  for (const plat of list) if (!isPlatform(plat)) throw new Error('未知平台：' + plat);
  const urls = list.map((plat) => LOGIN_URLS[plat]);
  const r = await bc.execStep({
    step_id: 'video-account-login-pages',
    do: { action: 'open_urls', urls, new_window: true },
  }, 120000, { port: p });
  if (!r || !r.ok) throw new Error('打开登录页失败：' + ((r && r.error) || 'unknown'));
  return { urls, detail: r.detail };
}

function has(name, platform) {
  if (!validName(name)) return false;
  if (platform) {
    const d = readPlatform(name, platform);
    return !!(d && d.cookies.length && isAuthed(platform, d.cookies));
  }
  return Object.keys(platformsForAccount(name)).length > 0;
}

function getOrder() {
  const o = readJson(orderFile(), []);
  return Array.isArray(o) ? o.filter(validName) : [];
}
function setOrder(names) {
  const arr = (Array.isArray(names) ? names : String(names || '').split(','))
    .map((x) => String(x || '').trim()).filter(validName);
  const uniq = [...new Set(arr)];
  writeJson(orderFile(), uniq);
  return uniq;
}
function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}
function collectNames() {
  const names = new Set();
  try {
    for (const f of fs.readdirSync(dir())) {
      if (f.endsWith('.json') && !['order.json'].includes(f)) names.add(f.slice(0, -5));
    }
  } catch (_) {}
  try {
    for (const pf of fs.readdirSync(platformsDir())) {
      let files = [];
      try { files = fs.readdirSync(path.join(platformsDir(), pf)); } catch (_) {}
      for (const f of files) if (f.endsWith('.json')) names.add(f.slice(0, -5));
    }
  } catch (_) {}
  return [...names].filter(validName);
}
function orderedNames() {
  const existing = collectNames();
  const order = getOrder().filter((n) => existing.includes(n));
  const rest = existing.filter((n) => !order.includes(n)).sort(naturalCompare);
  return [...order, ...rest];
}
function list() {
  return orderedNames().map((name) => {
    const platforms = platformsForAccount(name);
    const total = Object.values(platforms).reduce((s, x) => s + x.cookies, 0);
    return { name, total, platforms };
  }).filter((x) => x.total > 0);
}
function matrix() {
  const names = orderedNames();
  const slots = [];
  for (const name of names) {
    const platforms = platformsForAccount(name);
    const namesOnly = Object.keys(platforms);
    if (!namesOnly.length) continue;
    slots.push({
      slot: slots.length + 1, account: name, platforms: namesOnly,
      cookie_counts: Object.fromEntries(namesOnly.map((p) => [p, platforms[p].cookies])),
    });
  }
  return { total: slots.length, slots };
}

async function save(name, { platform, platforms, port } = {}) {
  if (!validName(name)) throw new Error('账号名只能用字母数字 . _ -，且不能是 default / platforms / order');
  if (platform && !isPlatform(platform)) throw new Error('未知平台：' + platform);
  const plist = Array.isArray(platforms) ? platforms
    : (typeof platforms === 'string' && platforms ? platforms.split(',').map((s) => s.trim()).filter(Boolean) : []);
  for (const pl of plist) if (!isPlatform(pl)) throw new Error('未知平台：' + pl);
  const p = resolvePort(port);
  const single = !!platform;
  const targets = single ? [platform] : (plist.length ? plist : Object.keys(PLATFORMS));
  const pending = [];
  const counts = {};
  for (const plat of targets) {
    const cf = PLATFORMS[plat];
    const r = await bc.execStep({
      step_id: 'video-account-save-' + plat,
      do: { action: 'cookies_export', domains: cf.domains, urls: cf.urls },
    }, 120000, { port: p });
    if (!r || !r.ok) {
      if (single) return { ok: false, error: '导出 cookie 失败：' + ((r && r.error) || 'unknown') };
      throw new Error('导出 cookie 失败(' + plat + ')：' + ((r && r.error) || 'unknown'));
    }
    const rawCookies = filterForPlatform(r.detail && r.detail.cookies, plat);
    const authed = isAuthed(plat, rawCookies);
    if (single && !authed) {
      return { ok: false, error: '未检测到' + cf.name + '登录态：请先在专用 Chrome 登录该平台账号' };
    }
    counts[plat] = authed ? rawCookies.length : 0;
    if (authed) pending.push({ plat, cf, cookies: rawCookies });
  }
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  if (!total) return { ok: false, error: '没有导出到视频平台 cookie：请先在专用 Chrome 登录' };
  // 先全部导出成功，再只写检测到登录态的平台；未登录平台保留旧快照，避免把已有快照覆写为空。
  for (const { plat, cf, cookies } of pending) {
    writeJson(platformFile(plat, name), {
      name, platform: plat, saved_at: new Date().toISOString(), domains: cf.domains, logged_in: true, cookies,
    });
  }
  const skipped = Object.keys(counts).filter((p2) => !pending.some((x) => x.plat === p2));
  return { ok: true, name, platform: platform || null, platforms: counts, skipped_platforms: skipped, cookies: total, dir: dir() };
}

async function use(name, { platform, port } = {}) {
  if (!validName(name)) return { ok: false, error: '账号名非法：' + name };
  if (platform && !isPlatform(platform)) return { ok: false, error: '未知平台：' + platform };
  const p = resolvePort(port);
  const owned = platform ? [platform] : Object.keys(PLATFORMS).filter((plat) => {
    const d = readPlatform(name, plat);
    return d && d.cookies.length && isAuthed(plat, d.cookies);
  });
  if (!owned.length) {
    return { ok: false, error: platform ? ('该账号没有' + PLATFORMS[platform].name + ' 登录态：' + name) : ('没有账号 cookie 快照：' + name) };
  }
  const targets = owned;
  const breakdown = {};
  let imported = 0, failed = 0, cleared = 0;
  for (const plat of targets) {
    const cf = PLATFORMS[plat];
    const d = readPlatform(name, plat);
    const cookiesRaw = d && Array.isArray(d.cookies) ? d.cookies : [];
    const cookies = cookiesRaw.length && isAuthed(plat, cookiesRaw) ? cookiesRaw : [];
    if (platform && !cookies.length) return { ok: false, error: '该账号没有' + cf.name + ' 登录态：' + name };
    const clr = await bc.execStep({
      step_id: 'video-account-clear-' + plat,
      do: { action: 'cookies_clear', domains: cf.domains, urls: cf.urls },
    }, 120000, { port: p });
    if (!clr || !clr.ok) return { ok: false, error: '清理' + cf.name + '旧 cookie 失败：' + ((clr && clr.error) || 'unknown') };
    const cRemoved = Number((clr.detail && clr.detail.removed) || 0);
    const cFailed = Number((clr.detail && clr.detail.failed) || 0);
    if (cFailed > 0) return { ok: false, error: '清理' + cf.name + '旧 cookie 不完整（失败 ' + cFailed + ' 条），已停止导入避免串号' };
    cleared += cRemoved;
    let impCount = 0, impFail = 0;
    if (cookies.length) {
      const imp = await bc.execStep({
        step_id: 'video-account-cookies-' + plat,
        do: { action: 'cookies_import', cookies },
      }, 300000, { port: p });
      if (!imp || !imp.ok) return { ok: false, error: '导入' + cf.name + '账号 cookie 失败：' + ((imp && imp.error) || 'unknown') };
      impCount = Number((imp.detail && imp.detail.imported) || 0);
      impFail = Number((imp.detail && imp.detail.failed) || 0);
    }
    imported += impCount; failed += impFail;
    breakdown[plat] = { cleared: cRemoved, imported: impCount, failed: impFail };
  }
  const untouched = Object.keys(PLATFORMS).filter((x) => !targets.includes(x));
  return { ok: true, name, platform: platform || null, imported, failed, cleared, platforms: breakdown, untouched_platforms: untouched };
}

module.exports = {
  PLATFORMS, VIDEO_DOMAINS, VIDEO_URLS, LOGIN_URLS, AUTH_COOKIES, isAuthed, isPlatform,
  dir, platformsDir, platformFile, legacyFile, orderFile, validName,
  read, readPlatform, platformsForAccount, has, list, matrix, getOrder, setOrder,
  clearPlatforms, openLoginPages, save, use,
};
