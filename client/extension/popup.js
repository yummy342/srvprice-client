'use strict';

// srvprice popup 小窗：一眼看清 + 一键动作（连接/配对、当前页 cookie、快捷入口、开侧边栏/去网页）。
// 原 popup 的平台一览 / 剪贴板 key / CSDN 同步 / 软件发布 / 高级操作 收在「更多」折叠区里。
// 所有数据现查（storage + 本地桥 /health + 当前标签页 + chrome.cookies）；没有演示数据。

const $ = (id) => document.getElementById(id);
const DEFAULT_PORT = 8790;
const BRIDGE_PORTS = [8790, 8791, 8792, 8793];
const SITE = 'https://www.srvprice.com/jxz/';

const PLATFORMS = [
  { host: 'mp.163.com', id: 'netease', name: '网易号', login: 'https://mp.163.com/' },
  { host: 'developer.aliyun.com', id: 'aliyun', name: '阿里云开发者社区', login: 'https://account.aliyun.com/login/' },
  { host: 'cloud.tencent.com', id: 'tencentcloud', name: '腾讯云开发者社区', login: 'https://cloud.tencent.com/login' },
  { host: 'baijiahao.baidu.com', id: 'baijiahao', name: '百家号', login: 'https://baijiahao.baidu.com/' },
  { host: 'mp.weixin.qq.com', id: 'wechat', name: '公众号', login: 'https://mp.weixin.qq.com/' },
  { host: 'creator.xiaohongshu.com', id: 'xiaohongshu', name: '小红书', login: 'https://creator.xiaohongshu.com/login' },
  { host: 'xiaohongshu.com', id: 'xiaohongshu', name: '小红书', login: 'https://www.xiaohongshu.com/' },
  { host: 'creator.douyin.com', id: 'douyin', name: '抖音', login: 'https://creator.douyin.com/' },
  { host: 'douyin.com', id: 'douyin', name: '抖音', login: 'https://www.douyin.com/' },
  { host: 'zhihu.com', id: 'zhihu', name: '知乎', login: 'https://www.zhihu.com/signin' },
  { host: 'toutiao.com', id: 'toutiao', name: '头条号', login: 'https://mp.toutiao.com/auth/page/login' },
  { host: 'weibo.com', id: 'weibo', name: '微博', login: 'https://weibo.com/login.php' },
  { host: 'weibo.cn', id: 'weibo', name: '微博', login: 'https://weibo.com/login.php' },
  { host: 'jianshu.com', id: 'jianshu', name: '简书', login: 'https://www.jianshu.com/sign_in' },
  { host: 'oschina.net', id: 'oschina', name: '开源中国', login: 'https://www.oschina.net/' },
  { host: 'segmentfault.com', id: 'segmentfault', name: '思否', login: 'https://segmentfault.com/user/login' },
  { host: '51cto.com', id: '51cto', name: '51CTO', login: 'https://home.51cto.com/' },
  { host: 'csdn.net', id: 'csdn', name: 'CSDN', login: 'https://passport.csdn.net/login' },
  { host: 'cnblogs.com', id: 'cnblogs', name: '博客园', login: 'https://account.cnblogs.com/signin' },
  { host: 'bilibili.com', id: 'bilibili', name: 'B站', login: 'https://passport.bilibili.com/login' },
  { host: 'juejin.cn', id: 'juejin', name: '掘金', login: 'https://juejin.cn/login' },
].sort((a, b) => b.host.length - a.host.length);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function setDot(id, cls) {
  const el = $(id);
  if (el) el.className = 'dot' + (cls ? ' ' + cls : '');
}

function storageGet(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

async function health(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/health', { cache: 'no-store' });
    return await r.json();
  } catch (_) {
    return null;
  }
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
  return { port: p0 || DEFAULT_PORT, health: null };
}

// ---------------------------------------------------------------- 连接状态

async function refreshConn() {
  const d = await storageGet(['bridgeToken', 'bridgePort']);
  const hasToken = !!d.bridgeToken;
  const { port, health: h } = await findPort(d.bridgePort);
  const conn = !!(h && h.connected);

  $('pair-state').textContent = hasToken ? '已配对' : '未配对';
  setDot('dot-pair', hasToken ? 'ok' : '');
  if (h) {
    $('bridge-state').textContent = (conn ? '通' : '桥在但不通') + ' · 端口 ' + port;
    setDot('dot-bridge', conn ? 'ok' : 'amber');
    $('client-state').textContent = 'v' + (h.version || '?') + ' · 客户端在跑';
    setDot('dot-client', 'ok');
  } else {
    $('bridge-state').textContent = '未连接';
    setDot('dot-bridge', '');
    $('client-state').textContent = hasToken ? '未连接' : '未验装';
    setDot('dot-client', hasToken ? 'amber' : 'grey');
  }
  // 没连上才需要手动配对：连上了就把「一键配对」收起来
  const pairBox = $('pop-pair');
  if (pairBox) pairBox.hidden = conn;
  // 客户端没在跑时，显示下载提示
  const ih = $('installHint');
  if (ih) ih.style.display = h ? 'none' : '';
}

$('pair').addEventListener('click', async () => {
  const meta = $('pair-meta');
  if (meta) meta.textContent = '正在配对…';
  let port = DEFAULT_PORT;
  try {
    const d = await storageGet(['bridgePort']);
    const r = await findPort(d.bridgePort);
    if (r.health) port = r.port;
    else if (d.bridgePort) port = Number(d.bridgePort) || DEFAULT_PORT;
  } catch (_) { /* 用默认端口 */ }
  chrome.runtime.sendMessage({ type: 'srvprice:autopair', port }, (r) => {
    void chrome.runtime.lastError;
    if (r && r.ok) {
      toast('配对成功，已连接本地桥');
      refreshConn();
    } else {
      toast((r && r.error) || '配对失败：确认客户端在运行');
      if (meta) meta.textContent = '确认本地客户端在跑（srvprice-client up）';
      refreshConn();
    }
  });
});

// ---------------------------------------------------------------- 当前页

function matchPlatform(host) {
  const h = String(host || '').toLowerCase();
  for (const p of PLATFORMS) {
    if (h === p.host || h.endsWith('.' + p.host)) return p;
  }
  return null;
}

async function getCookieCount(domain) {
  try {
    const list = await chrome.cookies.getAll({ domain });
    return Array.isArray(list) ? list.length : 0;
  } catch (_) {
    return 0;
  }
}

async function refreshCurrentPage() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({ active: true, currentWindow: true }); } catch (_) { tabs = []; }
  const tab = tabs && tabs[0];
  let host = '';
  try {
    const u = new URL((tab && tab.url) || '');
    if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname.toLowerCase();
  } catch (_) { host = ''; }
  const plat = matchPlatform(host);

  const siteEl = $('cur-site');
  const metaEl = $('cur-meta');
  const actEl = $('cur-actions');

  if (!plat) {
    siteEl.innerHTML = '当前页：未识别站点 <span class="tag grey">' + esc(host || '非网页') + '</span>';
    metaEl.textContent = '打开某个平台的页面后，这里显示那个平台的账号和 cookie 还在不在。';
    actEl.replaceChildren();
    return;
  }

  const n = await getCookieCount(plat.host);
  siteEl.innerHTML = '当前页：' + esc(plat.name) + ' <span class="tag grey">' + esc(plat.host) + '</span>';
  metaEl.innerHTML = n > 0
    ? 'cookie <span class="cookie-ok">存在（' + n + ' 条）</span> · 在浏览器里保持登录，任务才能跑。'
    : 'cookie <span class="cookie-bad">没检测到（可能未登录）</span> · 需要先在这个浏览器里登录。';

  const b1 = document.createElement('button');
  b1.className = 'btn small';
  b1.textContent = n > 0 ? '打开平台页' : '打开登录页';
  b1.addEventListener('click', () => { chrome.tabs.create({ url: plat.login }); });

  const b2 = document.createElement('button');
  b2.className = 'btn ghost small';
  b2.textContent = '全部账号 → 网页';
  b2.addEventListener('click', () => { chrome.tabs.create({ url: SITE + '#/console?tab=accounts' }); });

  actEl.replaceChildren(b1, b2);
}

// ---------------------------------------------------------------- 交互

document.querySelectorAll('[data-open]').forEach((b) => {
  b.addEventListener('click', () => { chrome.tabs.create({ url: b.dataset.open }); });
});

if ($('qbtn-geo')) {
  $('qbtn-geo').addEventListener('click', () => {
    toast('GEO 报告：命令行运行 srvprice-client geo report');
  });
}

$('open-side').addEventListener('click', async () => {
  try {
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: w.id });
    window.close();
  } catch (e) {
    toast('打不开侧栏：' + ((e && e.message) || e));
  }
});

$('open-web').addEventListener('click', () => {
  chrome.tabs.create({ url: SITE });
  window.close();
});

// ---------------------------------------------------------------- 更多（原 popup 功能，保留）

$('platforms').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('platforms.html') });
});

$('csdn').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dist/popup/index.html') });
});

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
setInterval(refreshCsdn, 4000);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.mcpEnabled || changes.mcpToken || changes.mcpServerUrl)) refreshCsdn();
});
refreshCsdn();

function refreshPerm() {
  chrome.permissions.contains({ permissions: ['debugger'] }, (has) => {
    void chrome.runtime.lastError;
    const b = $('perm');
    if (b) b.style.display = has ? 'none' : '';
    const h = $('permHint');
    if (h) h.textContent = has
      ? '已授权 debugger：需要真实点击/输入（CDP）的操作可用。'
      : 'debugger 权限只在需要真实点击/输入（CDP）时按需授权。';
  });
}
$('perm').addEventListener('click', () => {
  chrome.permissions.request({ permissions: ['debugger'] }, (ok) => {
    void chrome.runtime.lastError;
    if (!ok) toast('未授权调试权限：真实点击/输入不可用，其余功能正常');
    refreshPerm();
  });
});
refreshPerm();

// 从剪贴板抓 key：只在用户点击时读一次，不自动读剪贴板。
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

// ---------------------------------------------------------------- 刷新节奏

let deb = null;
function schedulePageRefresh() {
  clearTimeout(deb);
  deb = setTimeout(refreshCurrentPage, 350);
}
try { chrome.tabs.onActivated.addListener(schedulePageRefresh); } catch (_) {}
try { chrome.tabs.onUpdated.addListener((id, info) => { if (info && (info.status === 'complete' || info.url)) schedulePageRefresh(); }); } catch (_) {}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.bridgeToken || changes.bridgePort)) refreshConn();
});

refreshConn();
refreshCurrentPage();
setInterval(refreshConn, 3000);
setInterval(refreshCurrentPage, 5000);
