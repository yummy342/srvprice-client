'use strict';

// freemodel 终端用户：从 alli 控制台取 key + base URL（只复制，不写配置）。
// key 只在本进程内存里流转；不打印完整值、不落盘。

const https = require('https');
const { spawnSync } = require('child_process');
const bc = require('./bridgeclient');
const cfg = require('./config');

const CONSOLE_URL = 'https://alli.website/console/#access?tab=keys';
const BASE_URL = 'https://alli.website/v1';
const KEY_STORAGE = 'fm_portal_key';
const MODELS_URL = BASE_URL + '/models';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function bridgeExec(step, timeoutMs = 60000) {
  return bc.execStep(step, timeoutMs);
}

function mask(key) {
  const s = String(key || '');
  if (s.length <= 12) return '****';
  return s.slice(0, 6) + '****' + s.slice(-4);
}

function readKeyFromStorage(ls) {
  const local = (ls && ls.detail && ls.detail.local) || [];
  const hit = local.find((x) => x && x.name === KEY_STORAGE);
  return hit && hit.value ? String(hit.value) : '';
}

async function captureKey(opts = {}) {
  const open = await bridgeExec({
    step_id: 'fm-open',
    do: { action: 'open', url: CONSOLE_URL, new_tab: true }
  }, opts.timeoutMs || 60000);
  if (!open.ok) return { ok: false, error: open.error || '打开 alli 控制台失败' };
  const m = /new_tab:(\d+)/.exec(String(open.detail || ''));
  const tabId = m ? Number(m[1]) : null;

  let key = '';
  for (let i = 0; i < 4 && !key; i++) {
    await sleep(i === 0 ? 1800 : 1500);
    const ls = await bridgeExec({
      step_id: 'fm-ls',
      do: { action: 'local_storage', raw: true }
    }, 30000);
    if (!ls.ok) return { ok: false, error: ls.error || '读取控制台存储失败', tabId };
    key = readKeyFromStorage(ls);
  }
  if (!key) {
    return { ok: false, error: '未找到 fm_portal_key：请在 alli 控制台完成登录后再试', tabId };
  }
  return { ok: true, key, tabId, base_url: BASE_URL, masked: mask(key) };
}

function validateKey(key) {
  return new Promise((resolve) => {
    const u = new URL(MODELS_URL);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { authorization: 'Bearer ' + key },
      timeout: 15000
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        let count = null;
        try {
          const j = JSON.parse(b);
          if (Array.isArray(j.data)) count = j.data.length;
        } catch (_) {}
        resolve({ status: res.statusCode, ok: res.statusCode === 200, models: count });
      });
    });
    req.on('error', (e) => resolve({ status: 0, ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, ok: false, error: 'timeout' }); });
    req.end();
  });
}

function copyText(text) {
  const input = String(text);
  const tries = process.platform === 'win32'
    ? [['clip', []]]
    : process.platform === 'darwin'
      ? [['pbcopy', []]]
      : [['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [bin, argv] of tries) {
    const r = spawnSync(bin, argv, { input, windowsHide: true, timeout: 5000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

async function closeTab(tabId) {
  if (!tabId) return;
  await bridgeExec({ step_id: 'fm-close', do: { action: 'close', tab_id: tabId } }, 10000);
}

module.exports = {
  CONSOLE_URL, BASE_URL, KEY_STORAGE,
  captureKey, validateKey, mask, copyText, closeTab, bridgeExec
};
