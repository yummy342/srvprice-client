'use strict';

const $ = (id) => document.getElementById(id);
const DEFAULT_PORT = 8790;
const BRIDGE_PORTS = [8790, 8791, 8792, 8793];

function setStatus(text, cls) {
  const el = $('status');
  el.textContent = text;
  el.className = cls || '';
}

function getStorage() {
  return new Promise((resolve) => chrome.storage.local.get(['bridgePort', 'bridgeToken'], resolve));
}

function health(port) {
  return fetch(`http://127.0.0.1:${port}/health`, { cache: 'no-store' })
    .then((r) => r.json())
    .catch(() => null);
}

async function findPort(preferred) {
  const order = [];
  const p0 = Number(preferred || 0);
  if (p0) order.push(p0);
  for (const p of BRIDGE_PORTS) if (!order.includes(p)) order.push(p);
  for (const p of order) {
    const h = await health(p);
    if (h && h.ok) return { port: p, health: h };
  }
  return { port: Number(preferred || DEFAULT_PORT), health: null };
}

function showInstallHint(show) {
  const el = $('installHint');
  if (el) el.style.display = show ? '' : 'none';
}

async function refresh() {
  const d = await getStorage();
  const { port, health: h } = await findPort(d.bridgePort);
  showInstallHint(!h);
  chrome.runtime.sendMessage({ type: 'srvprice:status' }, (r) => {
    void chrome.runtime.lastError;
    if (h && h.connected) {
      // 桥只会在 token+来源校验通过后置 connected —— 这是权威信号
      setStatus('● 已连接本地桥（端口 ' + port + '）', 'on');
    } else if (r && r.connected) {
      setStatus('● 已连接本地桥', 'on');
    } else if (!d.bridgeToken) {
      setStatus('还没配对：点「打开配对页」完成配对', 'off');
    } else if (!h) {
      setStatus('连不上本地桥：运行 srvprice-client up 后重试', 'off');
    } else {
      setStatus('未连接：稍等自动重连，或点「打开配对页」重新配对', 'off');
    }
  });
}

$('pair').addEventListener('click', () => {
  setStatus('正在配对…', 'wait');
  chrome.runtime.sendMessage({ type: 'srvprice:autopair' }, (r) => {
    void chrome.runtime.lastError;
    if (r && r.ok) {
      setStatus('● 配对成功，已连接本地桥', 'on');
      setTimeout(refresh, 500);
    } else {
      setStatus((r && r.error) || '配对失败：确认客户端 start 在运行', 'off');
    }
  });
});

$('check').addEventListener('click', refresh);

// 打开侧边栏（需要 sidePanel 权限；action 已有 popup，所以从弹窗里这个按钮打开）
$('side').addEventListener('click', async () => {
  try {
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: w.id });
    window.close();
  } catch (e) {
    setStatus('打不开侧栏：' + ((e && e.message) || e), 'off');
  }
});

// UI-only：打开平台/CLI 一览页，只展示与复制命令，不在扩展里执行任何命令。
$('platforms').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('platforms.html') });
});

// 内置 CSDN 同步助手：入口打开它自带的设置/登录状态页（同一个扩展内）。
$('csdn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dist/popup/index.html') });
});

// 软件发布：GitHub 授权 / 企业微信 / 飞书凭据引导页。
$('release').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('release-guide.html') });
});

async function refreshCsdn() {
  const el = $('csdnStatus');
  if (!el) return;
  let d = {};
  try { d = await chrome.storage.local.get(['mcpEnabled', 'mcpToken', 'mcpServerUrl']); } catch (_) {}
  if (!(d && d.mcpEnabled && d.mcpToken)) {
    el.textContent = '未配置：点下方按钮填写 Token 并启用';
    el.className = 'hint wait';
    return;
  }
  const server = String(d.mcpServerUrl || 'ws://127.0.0.1:3721');
  const httpBase = server.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '');
  let connected = false;
  try {
    const r = await fetch(httpBase + '/mcp-bridge/status', {
      headers: { Authorization: 'Bearer ' + d.mcpToken },
      cache: 'no-store'
    });
    const j = await r.json();
    connected = !!(j && j.connected);
  } catch (_) { /* 本地 MCP 未启动 */ }
  el.textContent = connected
    ? '● 已连接 MCP（' + server + '）'
    : '● 已启用，但 MCP 未连接（' + server + '）';
  el.className = 'hint ' + (connected ? 'on' : 'off');
}
setInterval(refreshCsdn, 3000);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.mcpEnabled || changes.mcpToken || changes.mcpServerUrl)) refreshCsdn();
});
refreshCsdn();

// debugger 是可选权限：只在需要真实点击/输入（CDP）时按用户点击授权
function refreshPerm() {
  chrome.permissions.contains({ permissions: ['debugger'] }, (has) => {
    void chrome.runtime.lastError;
    $('perm').style.display = has ? 'none' : '';
  });
}
$('perm').addEventListener('click', () => {
  chrome.permissions.request({ permissions: ['debugger'] }, (ok) => {
    void chrome.runtime.lastError;
    if (!ok) setStatus('未授权调试权限：真实点击/输入不可用，其余功能正常', 'off');
    refreshPerm();
  });
});
refreshPerm();

// 从剪贴板抓 key：只在用户点击时读一次，不自动读剪贴板。
// 适配 OpenRouter 这类 DOM 里只放打码值、完整值只在剪贴板的站点。
function looksLikeKey(v) {
  const s = String(v || '').trim();
  if (s.length < 20 || s.length > 400) return false;
  if (/\s/.test(s)) return false;
  if (!/^[A-Za-z0-9._:+/=-]+$/.test(s)) return false;
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) return false;
  return true;
}

$('clip').addEventListener('click', async () => {
  const hint = $('clipHint');
  const say = (t, cls) => { hint.textContent = t; hint.className = 'hint ' + (cls || ''); };
  try {
    say('读取剪贴板…', 'wait');
    const text = await navigator.clipboard.readText();
    const value = String(text || '').trim();
    if (!looksLikeKey(value)) {
      say('剪贴板里不像 API Key（长度/字符不匹配），未写入。', 'off');
      return;
    }
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = (tabs && tabs[0] && tabs[0].url) || '';
    say('正在写入本机 vault…', 'wait');
    chrome.runtime.sendMessage({ type: 'srvprice:vault-secret', value, url }, (r) => {
      void chrome.runtime.lastError;
      if (r && r.ok) {
        const warn = r.item === 'MODEL_WEB_KEY' ? '（当前页不是已登记平台，存为通用条目）' : '';
        say('已存入 ' + r.item + '（' + (r.masked || '') + '）' + warn, 'on');
      } else {
        say('写入失败：' + ((r && (r.error || r.message)) || '本地桥未连接'), 'off');
      }
    });
  } catch (e) {
    say('读不到剪贴板：确认已手动复制 key 后重试。', 'off');
  }
});

$('ver').textContent = '扩展 v' + chrome.runtime.getManifest().version;

refresh();
setInterval(refresh, 1500);
