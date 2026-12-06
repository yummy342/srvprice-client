'use strict';

// tokenexchage 只读检查：listings / my-subs / my-offerings。
// key 只从浏览器 sessionStorage 读取并用于请求头/query，不打印、不落盘。
// 不提供 buy / deposit / settle 等写命令。

const https = require('https');
const bc = require('./bridgeclient');
const cfg = require('./config');

const BASE = 'https://tokenexchage.com';
const CONSOLE_URL = BASE + '/';
const KEY_STORAGE = 'tx_api_key';              // 旧控制台
const KEY_STORAGES = ['tx_api_key', 'fm_key'];  // 新版 SPA 用 localStorage.fm_key

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function bridgeExec(step, timeoutMs = 60000) {
  return bc.execStep(step, timeoutMs);
}

async function captureKey() {
  const open = await bridgeExec({ step_id: 'tx-open', do: { action: 'open', url: CONSOLE_URL, new_tab: true } });
  if (!open.ok) return { ok: false, error: open.error || '打开 tokenexchage 失败' };
  const m = /new_tab:(\d+)/.exec(String(open.detail || ''));
  const tabId = m ? Number(m[1]) : null;
  let key = '';
  for (let i = 0; i < 4 && !key; i++) {
    await sleep(i === 0 ? 1800 : 1500);
    const ls = await bridgeExec({ step_id: 'tx-ls', do: { action: 'local_storage', raw: true } }, 30000);
    if (!ls.ok) return { ok: false, error: ls.error || '读取控制台存储失败', tabId };
    const det = ls.detail || {};
    const all = (det.local || []).concat(det.session || []);
    const hit = all.find((x) => x && KEY_STORAGES.includes(x.name) && x.value);
    if (hit) key = String(hit.value);
  }
  if (!key) return { ok: false, error: '未找到 sessionStorage.tx_api_key：请先在 tokenexchage 登录', tabId };
  return { ok: true, key, tabId, base_url: BASE };
}

function closeTab(tabId) {
  if (!tabId) return Promise.resolve();
  return bridgeExec({ step_id: 'tx-close', do: { action: 'close', tab_id: tabId } }, 10000);
}

function getJson(path, apiKey) {
  return new Promise((resolve) => {
    const u = new URL(path, BASE);
    if (apiKey) u.searchParams.set('api_key', apiKey);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { accept: 'application/json' },
      timeout: 20000
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, json: json, text: b.slice(0, 500) });
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    req.end();
  });
}

function sanitize(v) {
  if (Array.isArray(v)) return v.map(sanitize);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (/^(api_key|platform_key|key|password|token|secret)$/i.test(k)) continue;
    out[k] = sanitize(val);
  }
  return out;
}

module.exports = { BASE, CONSOLE_URL, KEY_STORAGE, KEY_STORAGES, captureKey, closeTab, getJson, sanitize };
