'use strict';

// 专用 Chrome 启动器：独立 profile + CDP 装载扩展，用户不用手工装扩展。
//
// Chrome 159 已彻底忽略 --load-extension（实测：任何 profile、任何 feature flag 都不加载）。
// 改用 DevTools Protocol 的 Extensions.loadUnpacked（浏览器 target），装进专用 profile 后
// 会持久化；后续启动只需检查是否已安装。若旧版 Chrome 不支持该命令，返回错误由
// doctor 转成一次性手动加载的人工动作。

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function candidates() {
  const list = [];
  if (process.env.SRVPRICE_CHROME) list.push(process.env.SRVPRICE_CHROME);
  if (process.platform === 'win32') {
    list.push(
      path.join(process.env['ProgramFiles'] || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Google/Chrome/Application/chrome.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')
    );
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    list.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium');
  }
  return list.filter(Boolean);
}

function findChrome(explicit) {
  if (explicit && explicit !== 'auto' && fs.existsSync(explicit)) return explicit;
  for (const p of candidates()) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) {}
  }
  return '';
}

// 调试端口随机起点：固定 9222 容易被同机进程猜到并接管登录态
function debugPortCandidates(preferred) {
  const list = [];
  if (preferred) list.push(Number(preferred));
  const offset = Math.floor(Math.random() * 20);
  for (let i = 0; i < 20; i++) {
    const p = 9222 + ((offset + i) % 20);
    if (!list.includes(p)) list.push(p);
  }
  return list;
}

function chromeArgs({ profileDir, debugPort, url }) {
  const args = [
    '--user-data-dir=' + path.resolve(profileDir),
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + Number(debugPort),
  ];
  if (url) args.push(url);
  return args;
}

function launch({ exe, profileDir, debugPort, url = 'about:blank' }) {
  const chrome = findChrome(exe);
  if (!chrome) throw new Error('找不到 Chrome：设置 SRVPRICE_CHROME 指向 chrome.exe');
  fs.mkdirSync(profileDir, { recursive: true });
  const args = chromeArgs({ profileDir, debugPort, url });
  // Chrome 不需要发布凭据；不要把会话 token 继承给浏览器进程
  const env = Object.assign({}, process.env);
  delete env.PUBLISHER_TOKEN;
  delete env.CSDN_PUBLISH_MCP_TOKEN;
  const child = spawn(chrome, args, { detached: true, stdio: 'ignore', env });
  child.unref();
  return { ok: true, pid: child.pid, exe: chrome, args };
}

function samePath(a, b) {
  try {
    const norm = (p) => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
    return !!a && !!b && norm(a) === norm(b);
  } catch (_) { return false; }
}

// 浏览器级 CDP 调用（Extensions.* 只挂在浏览器 target 上）
function cdp(debugPort, method, params = {}, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    (async () => {
      let ver;
      try {
        ver = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {
          signal: AbortSignal.timeout(2000), cache: 'no-store',
        }).then((r) => r.json());
      } catch (e) { return done({ error: { message: 'chrome_debug_unreachable: ' + e.message } }); }
      if (!ver || !ver.webSocketDebuggerUrl) return done({ error: { message: 'chrome_debug_no_ws' } });
      let WebSocket;
      try { WebSocket = require('ws'); } catch (e) { return done({ error: { message: 'ws_missing' } }); }
      const ws = new WebSocket(ver.webSocketDebuggerUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch (_) {} done({ error: { message: 'cdp_timeout' } }); }, timeoutMs);
      ws.on('open', () => ws.send(JSON.stringify({ id: 1, method, params })));
      ws.on('message', (buf) => {
        let m = null;
        try { m = JSON.parse(buf.toString()); } catch (_) { return; }
        if (m.id === 1) { clearTimeout(timer); try { ws.close(); } catch (_) {} done(m); }
      });
      ws.on('error', (e) => { clearTimeout(timer); done({ error: { message: e.message } }); });
    })();
  });
}

async function waitDebug(debugPort, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = await fetch(`http://127.0.0.1:${debugPort}/json/version`, {
        signal: AbortSignal.timeout(1000), cache: 'no-store',
      }).then((r) => r.json());
      if (v && v.webSocketDebuggerUrl) return true;
    } catch (_) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function evalInWs(wsUrl, expression, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let WebSocket;
    try { WebSocket = require('ws'); } catch (e) { return done({ error: { message: 'ws_missing' } }); }
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (_) {} done({ error: { message: 'eval_timeout' } }); }, timeoutMs);
    ws.on('open', () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    })));
    ws.on('message', (buf) => {
      let m = null;
      try { m = JSON.parse(buf.toString()); } catch (_) { return; }
      if (m.id === 1) { clearTimeout(timer); try { ws.close(); } catch (_) {} done(m); }
    });
    ws.on('error', (e) => { clearTimeout(timer); done({ error: { message: e.message } }); });
  });
}

async function findExtensionTarget(debugPort, extensionId) {
  const targets = await listTargets(debugPort);
  if (!targets) return null;
  return targets.find((t) => t.type === 'service_worker' &&
    String(t.url || '').startsWith('chrome-extension://' + extensionId + '/')) || null;
}

// 把「桥端口 + token」直接写进扩展 storage，并让它连我们的桥。
// 不能依赖扩展自动扫描：同机可能有多个节点，扫描会先撞上别人的桥。
//
// MV3 的 SW 空闲会休眠（/json/list 里看不到 target），所以在扩展页面里做：
// popup.html 有完整 chrome.* 权限，写 storage 后发 srvprice:reconnect 唤醒后台。
async function provisionExtension(debugPort, extensionId, { token, port }) {
  const expr = `new Promise((resolve)=>{` +
    `chrome.storage.local.set({bridgeToken:${JSON.stringify(token)},bridgePort:${Number(port)}},()=>{` +
    `chrome.runtime.sendMessage({type:'srvprice:reconnect'},(r)=>{` +
    `void chrome.runtime.lastError; resolve('ok:'+!!(r&&r.ok));});});})`;
  // 快路径：SW 正在运行
  const sw = await findExtensionTarget(debugPort, extensionId);
  if (sw && sw.webSocketDebuggerUrl) {
    const r = await evalInWs(sw.webSocketDebuggerUrl, expr);
    const v = r && r.result && r.result.result && r.result.result.value;
    if (v) return { ok: String(v).startsWith('ok'), detail: v };
  }
  // 常规路径：打开扩展页（会唤醒 SW）
  let page = null;
  try {
    const res = await fetch(
      `http://127.0.0.1:${debugPort}/json/new?` + encodeURIComponent(`chrome-extension://${extensionId}/popup.html`),
      { method: 'PUT' });
    page = await res.json();
  } catch (e) {
    return { ok: false, error: 'open_extension_page_failed: ' + e.message };
  }
  if (!page || !page.webSocketDebuggerUrl) return { ok: false, error: 'no_extension_page' };
  const r = await evalInWs(page.webSocketDebuggerUrl, expr);
  const v = r && r.result && r.result.result && r.result.result.value;
  // 关闭临时页
  try { await fetch(`http://127.0.0.1:${debugPort}/json/close/${page.id}`); } catch (_) {}
  return { ok: v ? String(v).startsWith('ok') : false, detail: v || r };
}

async function listExtensions(debugPort) {
  const r = await cdp(debugPort, 'Extensions.getExtensions', {});
  if (r && r.result && Array.isArray(r.result.extensions)) return r.result.extensions;
  return null;
}

// 把扩展装进专用 profile（持久化）。已装则复用；禁用则启用。
async function ensureUnpacked(debugPort, extensionDir) {
  const dir = path.resolve(extensionDir);
  const list = await listExtensions(debugPort);
  const hit = list ? list.find((e) => samePath(e.path, dir)) : null;
  const loadOnce = () => cdp(debugPort, 'Extensions.loadUnpacked', { path: dir });
  // ★ Chrome 159：CDP loadUnpacked 首次只注册、不启动 SW（serviceworker-internals
  //   里没有该 scope）。再调用一次可确定性地启动它（实测）。
  const kick = async () => {
    await new Promise((r) => setTimeout(r, 400));
    try { await loadOnce(); } catch (_) {}
  };
  if (hit) {
    const sw = await findExtensionTarget(debugPort, hit.id);
    if (!sw) await kick();
    return { ok: true, id: hit.id, reused: true };
  }
  let r = await loadOnce();
  if (!r || r.error) {
    return { ok: false, error: (r && r.error && r.error.message) || 'loadUnpacked_failed' };
  }
  const id = r.result && r.result.id;
  await kick();
  return { ok: true, id, reused: false };
}

// 检查扩展是否已安装在本 profile（按路径匹配；已停用也算 installed，但 enabled=false）
async function extensionInfo(debugPort, extensionDir) {
  const list = await listExtensions(debugPort);
  if (!list) return null;
  const dir = extensionDir ? path.resolve(extensionDir) : '';
  const hit = list.find((e) => (dir && samePath(e.path, dir)) ||
    /srvprice client bridge/i.test(String(e.name || '')));
  return hit || null;
}

async function listTargets(debugPort, timeoutMs = 2000) {
  try {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs), cache: 'no-store',
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) {
    return null;
  }
}

async function verify(debugPort, { waitMs = 15000, extensionDir } = {}) {
  const deadline = Date.now() + waitMs;
  let last = { running: false, extension_loaded: false, extension_id: null, workers: [] };
  while (Date.now() < deadline) {
    const targets = await listTargets(debugPort);
    if (targets) {
      const workers = (targets || [])
        .filter((t) => t && t.type === 'service_worker' && /^chrome-extension:\/\//.test(t.url || ''))
        .map((t) => ({ id: t.id, url: t.url, title: t.title }));
      const ext = await extensionInfo(debugPort, extensionDir);
      const swHit = workers.some((w) => /\/background\.js(\?|$)/.test(w.url));
      last = {
        running: true,
        // 优先 Extensions.getExtensions（MV3 SW 空闲会休眠；内置扩展也有 background.js）。
        // 旧版 Chrome 没有该 domain 时退回 SW 探测。
        extension_loaded: ext ? ext.enabled !== false : swHit,
        extension_id: ext ? ext.id : null,
        extension: ext ? { id: ext.id, name: ext.name, version: ext.version, enabled: ext.enabled !== false } : null,
        workers,
      };
      if (last.extension_loaded) return last;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return last;
}

function chromeProcessForProfile(profileDir) {
  if (process.platform !== 'win32') return [];
  try {
    // 路径通过环境变量传入，避免拼进 PowerShell 字符串（防 $(...) 注入）
    const ps = [
      'Get-CimInstance Win32_Process -Filter "name=\'chrome.exe\'" |',
      ' Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:SRVPRICE_CHROME_PROFILE) } |',
      ' Select-Object -ExpandProperty ProcessId',
    ].join('');
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps,
    ], {
      encoding: 'utf8', timeout: 8000, windowsHide: true,
      env: Object.assign({}, process.env, { SRVPRICE_CHROME_PROFILE: path.resolve(profileDir) }),
    });
    return String(out || '').split(/\s+/).filter(Boolean).map(Number);
  } catch (_) {
    return [];
  }
}

function stop({ pids }) {
  if (!pids || !pids.length) return { killed: [] };
  const killed = [];
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 8000 });
      } else {
        process.kill(pid, 'SIGTERM');
      }
      killed.push(pid);
    } catch (_) { /* 已退出 */ }
  }
  return { killed };
}

module.exports = {
  findChrome, chromeArgs, launch, verify, listTargets, chromeProcessForProfile, stop,
  cdp, waitDebug, listExtensions, ensureUnpacked, extensionInfo, samePath,
  evalInWs, findExtensionTarget, provisionExtension, debugPortCandidates,
};
