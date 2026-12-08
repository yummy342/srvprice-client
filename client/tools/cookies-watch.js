'use strict';

// Cookie 守望进程（2026-12-09）
// 作用：用户在 srv 专用 Chrome 里登录后，自动把各平台 Cookie 存到
//   %LOCALAPPDATA%\srvprice-client\cookies-state.json（0600，不打印值）；
//   Chrome/运行时重启后，扩展一重新连上桥就自动回填，避免再次掉登录。
// 用法：node tools/cookies-watch.js
//   需要运行时已 up（桥在 8791，扩展已连接）。
// 日志：%LOCALAPPDATA%\srvprice-client\logs\cookies-watch.log（只记数量，不记值）。

const fs = require('fs');
const path = require('path');
const bc = require('../lib/bridgeclient');
const cfg = require('../lib/config');
const userconfig = require('../lib/userconfig');
const formats = require('../lib/formats');
const cookiestore = require('../lib/cookiestore');

const HOME = userconfig.home();
const STATE = cookiestore.stateFile();
const LOG = path.join(HOME, 'logs', 'cookies-watch.log');
const EXPORT_EVERY_MS = 120000;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, line);
  } catch (_) {}
}

function port() {
  const rt = userconfig.runtime();
  return rt.bridge_port || cfg.defaultPort();
}

function targets() {
  const m = formats.matrix().platforms || {};
  const urls = new Set();
  const domains = new Set();
  for (const [, v] of Object.entries(m)) {
    if (!v.login_url) continue;
    urls.add(v.login_url);
    for (const d of (v.domains || [])) domains.add(d);
    try {
      const h = new URL(v.login_url).hostname.replace(/^www\./, '');
      if (h) domains.add(h);
    } catch (_) {}
  }
  return { urls: [...urls], domains: [...domains] };
}

async function health() {
  return bc.postJson('/health', {}, 4000, { port: port() });
}

async function exportAll() {
  const t = targets();
  const r = await bc.execStep({ step_id: 'cw-export', do: { action: 'cookies_export', urls: t.urls, domains: t.domains } }, 120000, { port: port() });
  if (!r || !r.ok || !r.detail) return { ok: false, error: (r && r.error) || 'export failed' };
  const cookies = r.detail.cookies || [];
  if (cookies.length) {
    cookiestore.ensure();
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ saved_at: new Date().toISOString(), cookies }), { mode: 0o600 });
    fs.renameSync(tmp, STATE);
  }
  return { ok: true, count: cookies.length };
}

async function restore() {
  if (!fs.existsSync(STATE)) return { ok: false, error: 'no_state' };
  let j;
  try { j = JSON.parse(fs.readFileSync(STATE, 'utf8')); }
  catch (e) { return { ok: false, error: 'bad_state' }; }
  const list = Array.isArray(j) ? j : (j.cookies || []);
  if (!list.length) return { ok: true, count: 0 };
  const r = await bc.execStep({ step_id: 'cw-import', do: { action: 'cookies_import', cookies: list } }, 300000, { port: port() });
  // 个别过期/分区 cookie 失败不影响整体回填，只要成功导入过就算 ok。
  const detail = (r && r.detail) || {};
  return Object.assign({ ok: !!(r && (r.ok || Number(detail.imported) > 0)), error: r && r.error }, detail);
}

(async () => {
  let lastConnected = null;
  let lastExport = 0;
  log('watch start port=' + port());
  for (;;) {
    const h = await health().catch(() => null);
    const connected = !!(h && h.ok && h.connected);
    if (connected && lastConnected !== true) {
      const r = await restore().catch((e) => ({ ok: false, error: e.message }));
      log(r.ok
        ? `restore ok imported=${r.imported != null ? r.imported : r.count} failed=${r.failed != null ? r.failed : 0}`
        : `restore skip ${r.error || ''}`);
      lastExport = 0;
    }
    lastConnected = connected;
    if (connected && Date.now() - lastExport > EXPORT_EVERY_MS) {
      lastExport = Date.now();
      const r = await exportAll().catch((e) => ({ ok: false, error: e.message }));
      log(r.ok ? `export ok cookies=${r.count}` : `export fail ${r.error || ''}`);
    }
    await new Promise((r) => setTimeout(r, 20000));
  }
})().catch((e) => { log('fatal ' + e.message); process.exit(1); });
