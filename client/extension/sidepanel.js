'use strict';

// srvprice 侧边栏：只放「离开这个浏览器就办不了 / 卡住等你」的事——
// 配对与 bridge 连接状态、当前页平台的账号 cookie 状态、快捷入口（去网页）。
// 所有数据都是现查的（chrome.storage / 本地桥 /health / 当前标签页 / 平台 cookie）——
// 没有演示数据。

const $ = (id) => document.getElementById(id);
const DEFAULT_PORT = 8790;
const BRIDGE_PORTS = [8790, 8791, 8792, 8793];
const SITE = 'https://www.srvprice.com/jxz/';

// 当前页平台识别：按 host 长度降序（子域优先：mp.163.com 先于其它）。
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

  $('pair-meta').textContent = conn
    ? '已连着本地桥（端口 ' + port + '）'
    : '配上 client 后，任务才能在你的浏览器里跑';
}

$('pair-btn').addEventListener('click', async () => {
  $('pair-meta').textContent = '正在配对…';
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
      toast((r && r.error) || '配对失败：确认客户端 start 在运行');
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
  const cntEl = $('cur-cnt');

  if (!plat) {
    siteEl.innerHTML = '未识别当前站点 <span class="tag grey">' + esc(host || '非网页') + '</span>';
    metaEl.textContent = '打开某个平台的页面后，这里显示那个平台的账号和 cookie 还在不在。';
    actEl.replaceChildren();
    cntEl.textContent = '按当前站点显示';
    return;
  }

  const n = await getCookieCount(plat.host);
  siteEl.innerHTML = esc(plat.name) + ' <span class="tag grey">' + esc(plat.host) + '</span>';
  metaEl.innerHTML = n > 0
    ? 'cookie <span class="cookie-ok">存在（' + n + ' 条）</span> · 在浏览器里保持登录，任务才能跑。'
    : 'cookie <span class="cookie-bad">没检测到（可能未登录）</span> · 需要先在这个浏览器里登录。';
  cntEl.textContent = '当前站点：' + plat.name;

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

// ---------------------------------------------------------------- 快捷入口计数（站点数据，失败保留 —）

async function refreshStats() {
  try {
    const d = await fetch('https://www.srvprice.com/jxz/data/deals.json', { cache: 'no-store' }).then((r) => r.json());
    const n = ((d && d.deals) || []).length;
    if (n) $('qs-server').textContent = '特价 ' + n + ' 条';
  } catch (_) { /* 离线保留 — */ }
  try {
    const t = await fetch('https://www.srvprice.com/jxz/data/templates.json', { cache: 'no-store' }).then((r) => r.json());
    const n = ((t && t.templates) || []).length;
    if (n) $('qs-site').textContent = '模板 ' + n + ' 套';
  } catch (_) { /* 离线保留 — */ }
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

// 当前页跟随标签页切换；连接状态 3 秒刷一次。
let deb = null;
function schedulePageRefresh() {
  clearTimeout(deb);
  deb = setTimeout(refreshCurrentPage, 350);
}
try { chrome.tabs.onActivated.addListener(schedulePageRefresh); } catch (_) {}
try { chrome.tabs.onUpdated.addListener((id, info) => { if (info && (info.status === 'complete' || info.url)) schedulePageRefresh(); }); } catch (_) {}
try { chrome.windows.onFocusChanged.addListener(schedulePageRefresh); } catch (_) {}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.bridgeToken || changes.bridgePort)) refreshConn();
});

refreshConn();
refreshCurrentPage();
refreshStats();
setInterval(refreshConn, 3000);
setInterval(refreshCurrentPage, 5000);
// 计数（特价/模板）加载瞬间可能网络抖动失败一次——还是 — 就隔 8 秒重试，最多 5 次
let statsRetry = 0;
setInterval(() => {
  if (statsRetry >= 5) return;
  if ($('qs-server').textContent.indexOf('—') >= 0 || $('qs-site').textContent.indexOf('—') >= 0) {
    statsRetry++;
    refreshStats();
  }
}, 8000);
