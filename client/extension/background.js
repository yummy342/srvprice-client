'use strict';

// 扩展后台：连本地桥（127.0.0.1:8790），做鉴权、转发 exec、回传 state、播报 voice。
// 安全：只连 127.0.0.1；hello 带每次安装的 token + chrome-extension:// 来源；
//       收到的 state 只含 {url,page,step_id,visible_text_hash}。
//
// 2026-12-06：内置 CSDN 多平台同步助手（原 csdn-sync-extension 1.2.1 的 dist 构建）。
// 它作为经典脚本在同一个 service worker 里初始化，自己连 ws://127.0.0.1:3721。
// 出问题时可先注释下面一行，srvprice 主链路不受影响。
//
// CSDN bundle 的 onMessage 是 catch-all 且返回 Promise。当前 Chrome 忽略 Promise 返回值，
// 为防将来 Chrome 支持 Promise 回执后它抢答 srvprice:* 消息，加载期间给它包一层过滤。
const __msgApi = chrome.runtime.onMessage;
const __origAddMessageListener = __msgApi.addListener;
try {
  __msgApi.addListener = function (fn) {
    if (typeof fn !== 'function') return __origAddMessageListener(fn);
    return __origAddMessageListener(function (msg, sender, sendResponse) {
      if (msg && typeof msg === 'object' && typeof msg.type === 'string' && msg.type.startsWith('srvprice:')) {
        return undefined; // srvprice 的内部消息不归 CSDN 管
      }
      return fn(msg, sender, sendResponse);
    });
  };
  self.__srvpriceCsdnMsgFilter = true; // 便于自检：过滤层是否挂上
} catch (_) {}
try {
  importScripts('dist/background/index.js');
} catch (e) {
  console.warn('[srvprice] CSDN 同步模块加载失败：', e && e.message);
}
try { __msgApi.addListener = __origAddMessageListener; } catch (_) {}

// 扩展热载/Service Worker 重启时，旧 WS 可能还没被 MCP 服务端释放，第一次连接会被
// "Extension already connected" 拒绝。启动 5 秒后补一次重连提醒，让它自愈。
setTimeout(async () => {
  try {
    const d = await chrome.storage.local.get(['mcpEnabled', 'mcpToken']);
    if (d && d.mcpEnabled && d.mcpToken) {
      chrome.alarms.create('mcp-reconnect', { when: Date.now() + 500, periodInMinutes: 1 });
    }
  } catch (_) { /* storage/alarms 不可用时忽略 */ }
}, 5000);

const DEFAULT_PORT = 8790;
// 客户端会自动选端口（8790 可能被 aiglade 占用）。配对时按候选列表扫描，
// 不再假设桥一定在 8790。
const BRIDGE_PORTS = [8790, 8791, 8792, 8793];
let ws = null;
let failedConnects = 0;

// 记录模式（P1 自学习）：开关 + 语义事件缓冲
let recorder = null;
const recEvents = [];
const REC_MAX = 300;

async function recordBroadcast(type) {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (_) { return; }
  for (const t of tabs) {
    if (!t.id || !t.url || !/^https?:/.test(t.url)) continue;
    try {
      await chrome.tabs.sendMessage(t.id, { type });
    } catch (_) {
      // 扩展热载后旧 content script 已失效：记录开始前补注入一次
      if (type === 'srvprice:record-start') {
        try {
          await chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['content.js'] });
          await chrome.tabs.sendMessage(t.id, { type });
        } catch (_) { /* 非厂商页或注入受限，忽略 */ }
      }
    }
  }
}
let reconnectTimer = null;
let pingTimer = null;

function storageGet(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

async function getConn() {
  const d = await storageGet(['bridgeToken', 'bridgePort']);
  return { token: d.bridgeToken || '', port: Number(d.bridgePort || DEFAULT_PORT) };
}

function setBadge(on) {
  try { chrome.action.setBadgeText({ text: on ? 'ON' : '' }); } catch (_) {}
}

// 一键配对：扩展自己读配对页的 nonce → 换 token（不依赖页面里的 content script）。
// 客户端在跑就自动完成；用户不需要复制任何东西。
async function autoPair(port) {
  // 只试指定/默认端口，不再扫描 8790-8793：同机多节点时会撞上别人的桥
  // （会把别的节点的扩展踢下线）。自动扫描只用于 CLI 的 CDP 配对。
  const p = Number(port || DEFAULT_PORT);
  try {
    const html = await fetch(`http://127.0.0.1:${p}/pair`, {
      cache: 'no-store', signal: AbortSignal.timeout(1500)
    }).then((r) => r.text());
    const m = html.match(/name="srvprice-pair-nonce" content="([a-f0-9]{32})"/);
    if (!m) return '';
    const j = await fetch(`http://127.0.0.1:${p}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: m[1] }),
      signal: AbortSignal.timeout(3000)
    }).then((r) => r.json());
    if (!j || !j.ok) return '';
    await new Promise((resolve) => {
      chrome.storage.local.set({ bridgeToken: j.token, bridgePort: j.port || p }, resolve);
    });
    return j.token;
  } catch (_) {
    return '';
  }
}

let connecting = false;

async function connect() {
  // ★ 防重入：两次 connect 并发时，第一个 socket 的 onopen 会对着被第二个
  //   覆盖后的 ws 发 hello —— 那个还处于 CONNECTING，直接抛
  //   InvalidStateError: Still in CONNECTING state（现场 2026-11-20）。
  if (connecting) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  connecting = true;
  try {
    let { token, port } = await getConn();
    if (!token) {
      token = await autoPair(port);
      if (!token) {
        scheduleReconnect();
        connecting = false;   // ★ 防止 connecting 卡死：早期失败也要复位，否则后续 connect 全部早退
        return;
      }
    }
    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    } catch (_) {
      scheduleReconnect();
      connecting = false;   // ★ 同上：构造 WebSocket 抛错时复位
      return;
    }
    ws = sock;
    // ★ 所有回调都用自己这个 sock，不用全局 ws（全局随时可能被下一次连接替换）
    sock.onopen = () => {
      if (sock.readyState !== 1) return;
      sock.send(JSON.stringify({
        type: 'hello',
        token,
        origin: chrome.runtime.getURL('').replace(/\/$/, '')
      }));
    };
    sock.onmessage = async (ev) => {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === 'hello_ok') {
        failedConnects = 0;
        setBadge(true);
        startPing();
        return;
      }
      if (msg.type === 'exec') {
        let res;
        try { res = await forwardExec(msg.step); } catch (e) { res = { ok: false, error: String((e && e.message) || e) }; }
        res = res || { ok: false, error: 'empty result' };
        if (sock.readyState === 1) {
          sock.send(JSON.stringify({
            type: 'step_result',
            id: msg.id,
            ok: !!res.ok,
            error: res.error || null,
            detail: res.detail || null
          }));
        }
        return;
      }
      if (msg.type === 'record_start') {
        recorder = { id: String(msg.id || ''), started_at: Date.now() };
        recEvents.length = 0;
        recordBroadcast('srvprice:record-start');
        if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'record_started', id: recorder.id }));
        return;
      }
      if (msg.type === 'record_stop') {
        recorder = null;
        recordBroadcast('srvprice:record-stop');
        if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'record_stopped', count: recEvents.length }));
        return;
      }
      if (msg.type === 'reload') {
        // 开发期自载：客户端改完扩展文件后发这条，扩展自己重载，不用用户点刷新
        setTimeout(() => { try { chrome.runtime.reload(); } catch (_) {} }, 300);
        return;
      }
      if (msg.type === 'csdn-config') {
        // 一次性写入 CSDN MCP 配置（token 由本地桥从 vault 注入，不打印/不落日志）
        const cfg = (msg && msg.config) || {};
        const reply = { type: 'csdn-config_result', id: msg.id };
        try {
          const wantEnabled = cfg.enabled !== false;
          const prev = await chrome.storage.local.get(['mcpToken']);
          const tok = cfg.token ? String(cfg.token) : String(prev.mcpToken || '');
          if (wantEnabled && !tok) {
            reply.ok = false;
            reply.error = '缺少 token';
          } else {
            const data = { mcpEnabled: wantEnabled };
            if (tok) data.mcpToken = tok;
            if (cfg.serverUrl) data.mcpServerUrl = String(cfg.serverUrl);
            await chrome.storage.local.set(data);
            // 注意：CSDN 自己用的是 1 分钟周期告警；这里必须带 periodInMinutes，
            // 否则会把周期告警替换成一次性告警，破坏它每分钟的自愈。
            try { chrome.alarms.create('mcp-reconnect', { when: Date.now() + 800, periodInMinutes: 1 }); } catch (_) {}
            reply.ok = true;
          }
        } catch (e) {
          reply.ok = false;
          reply.error = String((e && e.message) || e);
        }
        if (sock.readyState === 1) sock.send(JSON.stringify(reply));
        return;
      }
      if (msg.type === 'ext-disable') {
        // 维护：启用/停用指定扩展（需要 management 权限；默认停用，用于把旧 CSDN 扩展下线，可回滚）
        // extId 是目标扩展 ID，msg.id 必须留给 RPC 回执匹配。
        const reply = { type: 'ext-disable_result', id: msg.id };
        try {
          await new Promise((resolve) => {
            chrome.management.setEnabled(String(msg.extId || ''), msg.enabled === true, () => {
              const err = chrome.runtime.lastError && chrome.runtime.lastError.message;
              reply.ok = !err;
              reply.error = err || null;
              resolve();
            });
          });
        } catch (e) {
          reply.ok = false;
          reply.error = String((e && e.message) || e);
        }
        if (sock.readyState === 1) sock.send(JSON.stringify(reply));
        return;
      }
      if (msg.type === 'tabs') {
        listVendorTabs().then((rows) => {
          if (sock.readyState === 1) {
            sock.send(JSON.stringify({ type: 'tabs_result', id: msg.id, tabs: rows }));
          }
        });
        return;
      }
      if (msg.type === 'use-tab') {
        targetTabId = Number(msg.tabId) || null;
        if (sock.readyState === 1) {
          sock.send(JSON.stringify({ type: 'use_tab_result', id: msg.id, ok: !!targetTabId, tabId: targetTabId }));
        }
        return;
      }
      if (msg.type === 'close-tabs') {
        closeTabs(msg.ids).then((r) => {
          if (sock.readyState === 1) {
            sock.send(JSON.stringify({ type: 'close_tabs_result', id: msg.id, ok: r.ok, closed: r.closed }));
          }
        });
        return;
      }
      if (msg.type === 'screenshot') {
        captureVendorTab().then((r) => {
          if (sock.readyState === 1) {
            sock.send(JSON.stringify({
              type: 'screenshot_result',
              id: msg.id,
              ok: !!r.ok,
              error: r.error || null,
              dataUrl: r.dataUrl || null
            }));
          }
        });
        return;
      }
      if (msg.type === 'probe') {
        probeActiveTab().then((r) => {
          if (sock.readyState === 1) {
            sock.send(JSON.stringify({
              type: 'probe_result',
              id: msg.id,
              ok: !!r.ok,
              error: r.error || null,
              detail: r.detail || null
            }));
          }
        });
        return;
      }
      if (msg.type === 'voice') {
        try {
          chrome.tts.speak(String(msg.text || ''), { enqueue: true });
        } catch (_) {}
      }
      if (msg.type === 'overlay') {
        // 浮层广播到所有标签页（用户可能在控制台的任意一个页签；只发活动页会漏）
        chrome.tabs.query({}, (tabs) => {
          for (const t of tabs || []) {
            if (!t.id) continue;
            chrome.tabs.sendMessage(t.id, { type: 'srvprice:overlay', overlay: msg.overlay }, () => {
              void chrome.runtime.lastError;
            });
          }
        });
      }
    };
    sock.onclose = (ev) => {
      if (ws === sock) {
        setBadge(false);
        stopPing();
        ws = null;
      }
      const code = ev && ev.code;
      failedConnects += 1;
      if (code === 4003) {
        // token 与桥不匹配（换了端口/重建了桥）：清掉凭据，重新配对
        chrome.storage.local.remove(['bridgeToken', 'bridgePort'], () => scheduleReconnect(1000));
        return;
      }
      // 1006（桥没起/端口暂时不通）不能清凭据：CLI 可能刚通过 CDP 写入了本节点
      // 的端口和 token，清掉会把它抹掉。保持重试即可。
      scheduleReconnect(code === 4004 ? 10000 : undefined);
    };
    sock.onerror = () => { try { sock.close(); } catch (_) {} };
  } finally {
    connecting = false;
  }
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping' }));
  }, 20000);
}
function stopPing() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
}
function scheduleReconnect(ms) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, Number.isFinite(ms) ? ms : 5000);
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tabs && tabs[0];
}

// 选一个厂商控制台标签页（优先 volcengine/aliyun/...，否则当前标签）
let targetTabId = null;
// ★ 2026-11-20：国外五家控制台也纳入（AWS / DigitalOcean / Hetzner / Vultr / Linode-Akamai）
const VENDOR_RE = /volcengine\.com|aliyun\.com|tencent\.com|tencentmaas\.com|baijiahao\.baidu\.com|baidu\.com|ucloud|jdcloud|ctyun|west\.cn|aws\.amazon\.com|digitalocean\.com|hetzner\.(com|cloud)|vultr\.com|linode\.com|akamai\.com|bigmodel\.cn|(^https?:\/\/|\.)z\.ai|deepseek\.com|minimax\.(cn|io)|moonshot\.(cn|ai)|kimi\.(ai|com)|stepfun\.com|aistudio\.google\.com|ai\.google\.dev|groq\.com|openrouter\.ai|mistral\.ai|baichuan-ai\.com|qiniu\.com|qnaigc\.com|poixe\.com|novita\.ai|siliconflow\.(cn|com)|aihubmix\.com|dmxapi\.cn|npmjs.com|github.com|csdn.net|zhihu.com|toutiao.com|weixin\.qq\.com|juejin\.cn|xiaohongshu\.com|douyin\.com|bilibili\.com|jianshu\.com|segmentfault\.com|oschina\.net|51cto\.com|cnblogs\.com|weibo\.com|netease\.com|sohu\.com/i;

async function pickVendorTab() {
  try {
    // ★ 固定目标标签页：一次选定后，探针/执行/截图都用同一个 tab，
    //   否则多开控制台页签时会一个点、一个截到空白页。
    if (targetTabId) {
      try {
        const t = await chrome.tabs.get(targetTabId);
        // ★ 2026-12-01：显式选中的目标页一律信任（含加载中 url 为空、SSO 跳转到登录域）。
        //   原来按 VENDOR_RE 复核会丢掉跳到 accounts.google.com 之类的目标，探针改去探别的页签。
        if (t && t.id) return t;
      } catch (_) {}
      targetTabId = null;
    }
    const at = await activeTab();
    if (at && at.url && VENDOR_RE.test(at.url)) {
      targetTabId = at.id;
      return at;
    }
    const tabs = await chrome.tabs.query({});
    const t = (tabs || []).find((x) => x.url && VENDOR_RE.test(x.url));
    if (t) targetTabId = t.id;
    return t || at || null;
  } catch (_) {
    return null;
  }
}

function listVendorTabs() {
  return new Promise((resolve) => {
    chrome.tabs.query({}, (tabs) => {
      const rows = (tabs || []).filter((t) => t.url && VENDOR_RE.test(t.url)).map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: !!t.active,
        window_id: t.windowId,
        target: t.id === targetTabId
      }));
      resolve(rows);
    });
  });
}

// 关闭流程跑完/跑废后残留的页面（用户要求：已完成页面要关掉）
async function closeTabs(ids) {
  const closed = [];
  for (const raw of ids || []) {
    const id = Number(raw);
    if (!id) continue;
    try {
      await chrome.tabs.remove(id);
      closed.push(id);
      if (targetTabId === id) targetTabId = null;
    } catch (_) { /* 已经关掉/不存在 */ }
  }
  return { ok: true, closed };
}

// CDP 真实点击（受信任事件）：先注入取元素中心坐标，再用 debugger 发鼠标按下/抬起
// 只聚焦元素，不点击（给外部可信键盘输入用，不需要 debugger 权限）
async function focusElement(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const match = (step.do && step.do.match) || {};
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [match],
      func: (m) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const txt = (el) => ((el.innerText || el.textContent || '') + '').trim();
        const lab = (el) => (txt(el) + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
        const want = String(m.text || m.label || '');
        // 穿透 shadow root（图标按钮常在组件 shadow DOM 里）
        const roots = [document];
        for (let i = 0; i < roots.length && roots.length < 50; i++) {
          let els = [];
          try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
          for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
        }
        const allIn = (sel) => {
          const out = [];
          for (const r of roots) { try { out.push(...r.querySelectorAll(sel)); } catch (_) {} }
          return out;
        };
        const list = allIn('button,a,[role="button"],input,textarea,[aria-label],[title]').filter(vis);
        const best = list.find((el) => lab(el) === want) || list.find((el) => lab(el).includes(want)) || null;
        if (!best) {
          const hints = [];
          for (const el of allIn('[aria-label],[title]')) {
            const a = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
            if (/copy|clipboard|复制/i.test(a)) hints.push(a.slice(0, 60));
            if (hints.length >= 8) break;
          }
          return { notFound: true, hints };
        }
        // aria-label 常挂在内层 span 上：向上找可聚焦的按钮/链接
        let target = best;
        for (let i = 0; i < 6 && target && target !== document.body; i++) {
          const tag = target.tagName;
          if (tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'TEXTAREA' ||
              (target.getAttribute && target.getAttribute('role') === 'button')) break;
          target = target.parentElement;
        }
        try { (target || best).focus(); } catch (_) {}
        return { tag: (target || best).tagName, aria: best.getAttribute('aria-label') || '', id: (target || best).id || '' };
      }
    });
    const r = results && results[0] && results[0].result;
    if (r && r.notFound) return { ok: false, error: 'element not found', detail: r.hints || [] };
    return r ? { ok: true, detail: r } : { ok: false, error: 'element not found' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function realClick(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const match = (step.do && step.do.match) || {};
  let pt = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [match],
      func: async (m) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const txt = (el) => ((el.innerText || el.textContent || '') + '').trim();
        // ★ 2026-12-01：图标按钮没有文本，用 aria-label/title 兜底（如 OpenRouter 的复制按钮）
        const lab = (el) => (txt(el) + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '')).trim();
        const want = String(m.text || m.label || '');
        const cls = m.cls ? String(m.cls).toLowerCase() : '';
        // 穿透 shadow root（图标按钮常在组件 shadow DOM 里）
        const roots = [document];
        for (let i = 0; i < roots.length && roots.length < 50; i++) {
          let els = [];
          try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
          for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
        }
        const allIn = (sel) => {
          const out = [];
          for (const r of roots) { try { out.push(...r.querySelectorAll(sel)); } catch (_) {} }
          return out;
        };
        // 优先按钮/链接（“下一步”这种文字可能在步骤条里也出现）
        const prim = allIn('button,a,[role="button"]')
          .filter((el) => vis(el) && (!cls || String(el.className || '').toLowerCase().includes(cls)));
        let best = prim.find((el) => lab(el) === want) ||
          prim.find((el) => lab(el).includes(want)) || null;
        if (!best) {
          const cands = allIn('div,label,li,span,strong');
          for (const el of cands) {
            if (!vis(el)) continue;
            if (cls && !String(el.className || '').toLowerCase().includes(cls)) continue;
            const t = lab(el);
            if (!t.includes(want)) continue;
            if (!best || t.length < lab(best).length) best = el;
          }
        }
        if (!best) return null;
        // 目标可能在视口外：先滚到中间再量坐标（否则 CDP 点空）
        try { best.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
        await new Promise((r) => setTimeout(r, 350));
        const r = best.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, id: best.id || '' };
      }
    });
    pt = results && results[0] && results[0].result;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (!pt) return { ok: false, error: 'element not found' };
  try {
    await dbgAttach(tab.id);
    // 后台标签也能触发剪贴板写入：把页提到前台并模拟焦点
    try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
    try { await dbgSend(tab.id, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (_) {}
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1
    });
    await new Promise((r) => setTimeout(r, 120));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1
    });
    return { ok: true, detail: { x: Math.round(pt.x), y: Math.round(pt.y) } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// CDP 真实输入：聚焦目标输入框后用 Input.insertText 输入（React 受控组件也认）
async function realType(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  let pt = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [d.match || {}, String(d.value == null ? '' : d.value)],
      func: (m, value) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const ins = Array.from(document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]),textarea')).filter(vis);
        let target = null;
        if (m.id_hint) {
          const h = String(m.id_hint).toLowerCase();
          target = ins.find((el) => String(el.id || '').toLowerCase().includes(h) ||
            String(el.name || '').toLowerCase().includes(h)) || null;
        }
        if (!target && m.near_text) {
          const all = Array.from(document.querySelectorAll('th,label,span,div,strong'));
          let a = null;
          for (const el of all) {
            if (!vis(el)) continue;
            if (!((el.innerText || el.textContent || '').trim().includes(String(m.near_text)))) continue;
            if (!a || (el.innerText || '').length < (a.innerText || '').length) a = el;
          }
          if (a) {
            // 文档顺序最近的下一个可见输入框
            for (const inp of ins) {
              if (a.compareDocumentPosition(inp) & Node.DOCUMENT_POSITION_FOLLOWING) { target = inp; break; }
            }
          }
        }
        if (!target && m.label) {
          const w = String(m.label).toLowerCase();
          target = ins.find((el) => [el.getAttribute('placeholder'), el.getAttribute('aria-label'),
            el.getAttribute('name'), el.id,
            el.labels && el.labels.length ? el.labels[0].innerText : '']
            .map((x) => String(x || '').toLowerCase()).join(' ').includes(w)) || null;
        }
        if (!target) return null;
        target.focus();
        window.__srvpriceTargetId = target.id || target.tagName;
        // 清空旧值（受控组件用原生 setter + input 事件）
        const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(target, '');
        target.dispatchEvent(new Event('input', { bubbles: true }));
        const r = target.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, id: target.id || '' };
      }
    });
    pt = results && results[0] && results[0].result;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (!pt) return { ok: false, error: 'input not found' };
  try {
    await dbgAttach(tab.id);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    }
    // 点坐标可能落在覆盖层上：有 id 时直接 focus 目标输入框
    if (pt.id) {
      try {
        await dbgSend(tab.id, 'Runtime.evaluate', {
          expression: `(function(){var e=document.getElementById(${JSON.stringify(pt.id)}); if(e) e.focus();})()`
        });
      } catch (_) {}
    }
    // 逐字符 char 事件（有些组件忽略 insertText，但认键盘输入）
    const text = String(d.value == null ? '' : d.value);
    for (const ch of text) {
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', {
        type: 'char', text: ch, unmodifiedText: ch, key: ch
      });
    }
    let diag = {};
    try {
      const r = await dbgSend(tab.id, 'Runtime.evaluate', {
        expression: 'JSON.stringify({active: document.activeElement && (document.activeElement.id || document.activeElement.tagName), valueLen: (document.querySelector("#name")||{value:""}).value.length})',
        returnByValue: true
      });
      diag = JSON.parse(r.result.value);
    } catch (_) {}
    return { ok: true, detail: Object.assign({ typed: text.length }, diag) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// CDP 按键（关下拉/弹窗）
async function pressKey(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const key = String((step.do && step.do.key) || 'Escape');
  const codes = { Escape: 27, Enter: 13, Tab: 9 };
  try {
    await dbgAttach(tab.id);
    for (const type of ['keyDown', 'keyUp']) {
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: codes[key] || 0,
        nativeVirtualKeyCode: codes[key] || 0
      });
    }
    return { ok: true, detail: key };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// 按坐标点击后原生输入（给 antd/arco 这类下拉内嵌输入框用）
async function typeAt(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const x = Number(d.x);
  const y = Number(d.y);
  const text = String(d.value == null ? '' : d.value);
  if (!x || !y) return { ok: false, error: 'x/y required' };
  try {
    await dbgAttach(tab.id);
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 120));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 200));
    await dbgSend(tab.id, 'Input.insertText', { text });
    return { ok: true, detail: { x, y, typed: text.length } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// 按 placeholder 聚焦并用 CDP 原生输入（受控组件只认键盘事件）
async function fillByPlaceholder(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const needle = String(d.placeholder || '');
  const text = String(d.value == null ? '' : d.value);
  if (!needle) return { ok: false, error: 'placeholder required' };
  try {
    await dbgAttach(tab.id);
    const found = await dbgSend(tab.id, 'Runtime.evaluate', {
      expression: `(function(){var ins=document.querySelectorAll('input,textarea');for(var i=0;i<ins.length;i++){var ph=String(ins[i].getAttribute('placeholder')||'');if(ph.indexOf(${JSON.stringify(needle)})>=0){ins[i].focus();try{ins[i].select();}catch(e){}return true;}}return false;})()`,
      returnByValue: true
    });
    if (!(found && found.result && found.result.value)) {
      return { ok: false, error: 'placeholder not found: ' + needle };
    }
    await dbgSend(tab.id, 'Input.insertText', { text });
    return { ok: true, detail: { placeholder: needle } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// CDP 按坐标点击（关闭无文字的 X 等）
async function clickAt(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const x = Number(step.do && step.do.x);
  const y = Number(step.do && step.do.y);
  if (!x || !y) return { ok: false, error: 'x/y required' };
  try {
    await dbgAttach(tab.id);
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 120));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    return { ok: true, detail: { x, y } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// DOM 直接点击（在页面上下文里调 .click()；用 scripting，不需要 debugger 权限）
async function domClick(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const text = String((step.do && step.do.text) || '');
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [text],
      func: (want) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          } catch (_) { return false; }
        };
        const cands = Array.from(document.querySelectorAll('button,a,[role="button"],label,input[type="radio"],input[type="checkbox"]'));
        for (const el of cands) {
          if (!vis(el)) continue;
          const t = ((el.innerText || el.textContent || el.value || '') + '').trim();
          if (t === want) { el.click(); return true; }
        }
        // 兜底：任意可见元素精确文本（Juejin 的分类项是 div/span），取面积最小的那个
        const deep = Array.from(document.querySelectorAll('div,span,li,strong,p'))
          .filter(vis)
          .filter((el) => ((el.innerText || el.textContent || '') + '').trim() === want)
          .sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
        if (deep[0]) { deep[0].click(); return true; }
        return false;
      }
    });
    const clicked = !!(results && results[0] && results[0].result);
    return { ok: clicked, detail: { clicked } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 页面内填值（原生 setter + input/change 事件），不需要 debugger 权限
async function pointerClick(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [String(d.selector || ''), String(d.text || (d.match || {}).text || '')],
      func: (sel, want) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          } catch (_) { return false; }
        };
        let el = null;
        if (sel) {
          try { el = Array.from(document.querySelectorAll(sel)).filter(vis)[0] || null; } catch (_) { el = null; }
        }
        if (!el && want) {
          const cands = Array.from(document.querySelectorAll('button,a,[role="button"],label,li,div,span'))
            .filter(vis)
            .filter((x) => ((x.innerText || x.textContent || '') + '').trim() === want)
            .sort((a, b) => {
              const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
              return ra.width * ra.height - rb.width * rb.height;
            });
          el = cands[0] || null;
        }
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const base = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
        try { el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, base))); } catch (_) {}
        el.dispatchEvent(new MouseEvent('mousedown', base));
        try { el.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, base))); } catch (_) {}
        el.dispatchEvent(new MouseEvent('mouseup', base));
        el.dispatchEvent(new MouseEvent('click', base));
        return true;
      },
    });
    const ok = !!(results && results[0] && results[0].result);
    return { ok, detail: { clicked: ok } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function hoverText(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const text = String((step.do && (step.do.text || (step.do.match || {}).text)) || '');
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [text],
      func: (want) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          } catch (_) { return false; }
        };
        const cands = Array.from(document.querySelectorAll('button,a,[role="button"],label,li,div,span'))
          .filter(vis)
          .filter((el) => ((el.innerText || el.textContent || '') + '').trim() === want)
          .sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
        const el = cands[0];
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const opts = { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
        el.dispatchEvent(new MouseEvent('mouseover', opts));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, cancelable: true, clientX: opts.clientX, clientY: opts.clientY }));
        el.dispatchEvent(new MouseEvent('mousemove', opts));
        return true;
      },
    });
    const ok = !!(results && results[0] && results[0].result);
    return { ok, detail: { hovered: ok } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function domType(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const value = String(d.value == null ? '' : d.value);
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [d.match || {}, value],
      func: (m, val) => {
        const vis = (el) => {
          try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (_) { return false; }
        };
        const ins = Array.from(document.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]),textarea')).filter(vis);
        let el = null;
        if (m.placeholder) {
          // 支持 "搜索标签|添加标签" 这种多候选占位符
          const ps = String(m.placeholder).toLowerCase().split('|').map((x) => x.trim()).filter(Boolean);
          for (const p of ps) {
            el = ins.find((x) => String(x.getAttribute('placeholder') || '').toLowerCase().includes(p)) || null;
            if (el) break;
          }
        }
        if (!el && m.id_hint) {
          const h = String(m.id_hint).toLowerCase();
          el = ins.find((x) => String(x.id || '').toLowerCase().includes(h) || String(x.name || '').toLowerCase().includes(h)) || null;
        }
        if (!el && m.near_text) {
          const all = Array.from(document.querySelectorAll('label,span,div,strong,th'));
          let a = null;
          for (const n of all) {
            if (!vis(n)) continue;
            if (!((n.innerText || n.textContent || '').trim().includes(String(m.near_text)))) continue;
            if (!a || (n.innerText || '').length < (a.innerText || '').length) a = n;
          }
          if (a) {
            for (const x of ins) {
              if (a.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING) { el = x; break; }
            }
          }
        }
        if (!el && m.selector) {
          try {
            const cand = Array.from(document.querySelectorAll(String(m.selector))).filter(vis);
            el = cand[0] || null;
          } catch (_) { el = null; }
        }
        if (!el) return false;
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, val); else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
    });
    return { ok: !!(results && results[0] && results[0].result), detail: { filled: !!(results && results[0] && results[0].result) } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 按行定位：在包含 row_text 的那一行里点指定按钮。
// 表格每行都有同名按钮（如“修改”）时用：先找文字等于 button_text 的按钮，
// 再向上找最近的、文本分词里含 row_text 的祖先，取最短的那个当“行”。
async function rowClick(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const rowText = String(d.row_text || '');
  const btnText = String(d.button_text || '');
  if (!rowText || !btnText) return { ok: false, error: 'row_click 需要 row_text 与 button_text' };
  let pt = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [rowText, btnText],
      func: (rowText, btnText) => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const txt = (el) => ((el.innerText || el.textContent || '') + '').trim();
        const toks = (t) => t.split(/\s+/).filter(Boolean);
        const btns = Array.from(document.querySelectorAll('button,a,[role="button"]'))
          .filter((el) => vis(el) && txt(el) === btnText);
        let best = null;
        for (const b of btns) {
          let p = b.parentElement;
          for (let i = 0; i < 9 && p; i++, p = p.parentElement) {
            const t = txt(p);
            if (!toks(t).includes(rowText)) continue;
            if (!best || t.length < best.len) best = { el: b, len: t.length };
            break;
          }
        }
        if (!best) return { error: 'row not found: ' + rowText };
        best.el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = best.el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    });
    pt = results && results[0] && results[0].result;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  if (!pt) return { ok: false, error: 'no result' };
  if (pt.error) return { ok: false, error: pt.error };
  try {
    await dbgAttach(tab.id);
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 120));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    return { ok: true, detail: { x: Math.round(pt.x), y: Math.round(pt.y) } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    await dbgDetach(tab.id);
  }
}

// 在目标标签页上轮询 verify / fail_when（用于导航后，页面上下文已经换过一次）
async function verifyTab(tabId, step) {
  const vt = String((step.verify || {}).text || '').split('|').map((s) => s.trim()).filter(Boolean);
  const ft = String((step.fail_when || {}).text || '').split('|').map((s) => s.trim()).filter(Boolean);
  const to = Math.max(4000, Number((step.verify || {}).timeout_ms || 8000));
  const deadline = Date.now() + to;
  let lastErr = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 600));
    try {
      // 单次探测也要有上限：页面加载中时 executeScript 可能一直不 settle
      const chk = await Promise.race([
        chrome.scripting.executeScript({
          target: { tabId },
          args: [vt, ft],
          func: (vTexts, fTexts) => {
            const roots = [document];
            const walk = (r) => {
              let els = [];
              try { els = r.querySelectorAll('*'); } catch (_) { return; }
              for (const el of els) {
                if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
              }
            };
            walk(document);
            let t = (document.body && document.body.innerText) || '';
            for (const r of roots) if (r !== document) t += ' ' + (r.innerText || r.textContent || '');
            return {
              hit: vTexts.length ? vTexts.some((x) => t.includes(x)) : true,
              fail: fTexts.some((x) => t.includes(x)),
              failHit: fTexts.find((x) => t.includes(x)) || '',
            };
          }
        }),
        new Promise((r) => setTimeout(() => r(null), 2000))
      ]);
      if (!chk) continue;
      const c = (chk[0] && chk[0].result) || {};
      if (c.fail) return { ok: false, error: 'fail_when 命中：' + (c.failHit || ft.join('|')) };
      if (c.hit) return { ok: true, detail: 'verified' };
    } catch (e) { lastErr = e; }
  }
  return {
    ok: false,
    error: 'verify 未命中：' + (vt.join('|') || '(无 verify)') +
      (lastErr ? '（' + String((lastErr && lastErr.message) || lastErr) + '）' : '')
  };
}

// 导出登录态（Playwright storage_state 形状）
//   cookie 优先走 chrome.cookies（含 HttpOnly，不依赖 debugger 可选权限；
//   组织托管的浏览器可能拒绝授予 debugger，2026-11-24 实测遇到）；
//   没有 cookies 权限时退回 CDP。localStorage 现取当前页。
//   do = { action: 'storage_state', domain: 'csdn.net' }
// 用 url 取“这个页面实际会带的 cookie”（含 .csdn.net 域 cookie），比 domain 过滤可靠
function cookiesViaApi(filter) {
  return new Promise((resolve, reject) => {
    try {
      chrome.cookies.getAll(filter, (list) => {
        const e = chrome.runtime.lastError;
        if (e) return reject(new Error(e.message));
        resolve(list || []);
      });
    } catch (e) { reject(e); }
  });
}

async function dumpStorageState(step) {
  // 按 URL 片段找目标页（扩展重载会清掉 targetTabId，不能只靠它）
  let tab = null;
  const urlHint = String((step.do && step.do.url_contains) || '');
  if (urlHint) {
    const tabs = await chrome.tabs.query({});
    tab = (tabs || []).find((t) => t.url && String(t.url).includes(urlHint)) || null;
    if (tab) targetTabId = tab.id;
  }
  if (!tab) tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const domain = String((step.do && step.do.domain) || '');
  // chrome.cookies 返回 'unspecified'（没设 SameSite）时 Playwright 不认，统一落 'Lax'
  const SAME_SITE = {
    no_restriction: 'None', none: 'None', lax: 'Lax', strict: 'Strict', unspecified: 'Lax'
  };
  let cookies = [];
  const seen = new Map();
  const addCookie = (c) => {
    if (!c) return;
    const key = [c.domain, c.path, c.name].join('|');
    if (!seen.has(key)) seen.set(key, c);
  };
  const getOne = (name) => new Promise((resolve) => {
    try {
      chrome.cookies.get({ url: tab.url, name }, (c) => {
        const e = chrome.runtime.lastError;
        resolve(e ? null : c);
      });
    } catch (_) { resolve(null); }
  });
  try {
    // ★ 托管 Chrome 里 chrome.cookies.getAll 会返回空/残缺（2026-11-24 CSDN 实测），
    //   但 chrome.cookies.get 正常。所以按名字逐个取：
    //   1) 页面 document.cookie 里能看到的全部名字（含非 HttpOnly 的登录信息）
    //   2) 常见 HttpOnly 会话名（UserToken 等页面看不到）
    let pageNames = [];
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => String(document.cookie || '')
      });
      const raw = (res && res[0] && res[0].result) || '';
      pageNames = raw.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean);
    } catch (_) {}
    const extra = Array.isArray(step.do && step.do.extra_names)
      ? step.do.extra_names
      : ['UserToken', 'SESSION', 'sessionid', 'csrftoken', 'auth_token', 'token'];
    const names = [...new Set([...pageNames, ...extra])];
    for (const name of names) addCookie(await getOne(name));
    // 兜底：getAll 能返回什么就补什么（有的 Chrome 版本正常）
    for (const q of [tab.url ? { url: tab.url } : null, domain ? { domain } : null]) {
      if (!q) continue;
      try { for (const c of await cookiesViaApi(q)) addCookie(c); } catch (_) {}
    }
  } catch (_) {}
  if (!seen.size) {
    // 没有 cookies 权限（或托管策略禁用）→ 退回 CDP
    let raw = [];
    try {
      await dbgAttach(tab.id);
      try {
        await dbgSend(tab.id, 'Network.enable', {});
        const r = await dbgSend(tab.id, 'Network.getAllCookies', {});
        raw = (r && r.cookies) || [];
      } finally {
        await dbgDetach(tab.id);
      }
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    for (const c of raw) addCookie(c);
  }
  cookies = [...seen.values()]
    .filter((c) => !domain || String(c.domain || '').includes(domain))
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      expires: typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate)
        : (typeof c.expires === 'number' ? c.expires : -1),
      httpOnly: !!c.httpOnly,
      secure: !!c.secure,
      sameSite: SAME_SITE[String(c.sameSite || '').toLowerCase()] || 'Lax'
    }));
  const origins = [];
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const items = [];
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            items.push({ name: k, value: localStorage.getItem(k) });
          }
        } catch (_) {}
        return { origin: location.origin, items };
      }
    });
    const rr = res && res[0] && res[0].result;
    if (rr && rr.origin && rr.items && rr.items.length) {
      origins.push({ origin: rr.origin, localStorage: rr.items });
    }
  } catch (_) {}
  return { ok: true, detail: { cookies, origins } };
}

// ── Cookie 批量导出/导入（2026-12-09）──────────────────────────────────
// 用途：把日常 Chrome 的登录态搬到 srvprice 专用 Chrome，避免重新登录。
// 扩展只能读写自己所在浏览器的 cookie：源浏览器导出 → 目标浏览器导入。
//   do = { action: 'cookies_export', urls: [..], domains: [..] }
//   do = { action: 'cookies_import', cookies: [ {name,value,domain,path,expires,httpOnly,secure,sameSite} ] }
// 返回只含计数/域名列表，不打印 cookie 值。
function cookieSetUrl(c) {
  const host = String(c.domain || '').replace(/^\./, '');
  return (c.secure === false ? 'http' : 'https') + '://' + host + (c.path || '/');
}
function sameSiteForSet(v) {
  const s = String(v || '').toLowerCase();
  if (s === 'none' || s === 'no_restriction') return 'no_restriction';
  if (s === 'strict') return 'strict';
  return 'lax';
}
async function cookiesExportStep(step) {
  const urls = Array.isArray(step.do.urls) ? step.do.urls : [];
  const domains = Array.isArray(step.do.domains) ? step.do.domains : [];
  const seen = new Map();
  const add = (c) => {
    if (!c || !c.name) return;
    seen.set([c.storeId || '', c.domain, c.path, c.name].join('|'), c);
  };
  for (const q of [...urls.map((u) => ({ url: u })), ...domains.map((d) => ({ domain: d }))]) {
    try { for (const c of await cookiesViaApi(q)) add(c); } catch (_) {}
  }
  if (!seen.size) {
    // 托管 Chrome 里 getAll 可能为空 → 退回 CDP 全量，再按 url/domain 过滤
    try {
      const tabs = await chrome.tabs.query({});
      const tab = (tabs || []).find((t) => /^https?:/.test(t.url || '')) || null;
      if (tab && tab.id) {
        await dbgAttach(tab.id);
        try {
          await dbgSend(tab.id, 'Network.enable', {});
          const r = await dbgSend(tab.id, 'Network.getAllCookies', {});
          const raw = (r && r.cookies) || [];
          const hosts = urls.map((u) => { try { return new URL(u).hostname; } catch (_) { return ''; } }).filter(Boolean);
          const doms = domains.map((d) => String(d).replace(/^\./, ''));
          for (const c of raw) {
            const cd = String(c.domain || '').replace(/^\./, '');
            const ok = (!hosts.length && !doms.length)
              || hosts.some((h) => cd === h || cd.endsWith('.' + h) || h.endsWith('.' + cd))
              || doms.some((d) => cd === d || cd.endsWith('.' + d));
            if (ok) add(c);
          }
        } finally { await dbgDetach(tab.id); }
      }
    } catch (_) {}
  }
  const cookies = [...seen.values()].map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    expires: typeof c.expirationDate === 'number' ? Math.floor(c.expirationDate)
      : (typeof c.expires === 'number' ? c.expires : -1),
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    sameSite: c.sameSite === 'no_restriction' ? 'None' : (c.sameSite === 'strict' ? 'Strict' : 'Lax')
  }));
  return { ok: true, detail: { cookies } };
}
// 读取浏览器里 srvprice.com 的登录 Cookie（Cookie 只在内存里转交给本机 CLI，
// 由服务端转发给 srvprice.com /api/auth/me 校验；CLI/服务端都不落盘、不打印）。
async function srvpriceSessionStep() {
  const nowSec = Date.now() / 1000;
  const seen = [];
  const add = (c) => {
    if (!c || !c.name) return;
    if (typeof c.expirationDate === 'number' && c.expirationDate > 0 && c.expirationDate < nowSec) return;
    seen.push(c);
  };
  try {
    for (const c of await cookiesViaApi({ domain: 'srvprice.com' })) add(c);
  } catch (_) {}
  if (!seen.length) {
    // 托管 Chrome 下 getAll 可能为空 → 退回 CDP 全量再过滤
    try {
      const tabs = await chrome.tabs.query({});
      const tab = (tabs || []).find((t) => /^https?:/.test(t.url || '')) || null;
      if (tab && tab.id) {
        await dbgAttach(tab.id);
        try {
          await dbgSend(tab.id, 'Network.enable', {});
          const r = await dbgSend(tab.id, 'Network.getAllCookies', {});
          for (const c of ((r && r.cookies) || [])) {
            if (String(c.domain || '').replace(/^\./, '').endsWith('srvprice.com')) add(c);
          }
        } finally { await dbgDetach(tab.id); }
      }
    } catch (_) {}
  }
  const map = new Map();
  for (const c of seen) map.set(c.name, c.value);
  if (!map.size) {
    return { ok: false, error: '未找到 srvprice.com 登录 Cookie：请先在浏览器登录 www.srvprice.com' };
  }
  const cookie = [...map.entries()].map(([k, v]) => k + '=' + v).join('; ');
  return { ok: true, detail: { cookie, count: map.size } };
}

async function cookiesImportStep(step) {
  const list = Array.isArray(step.do.cookies) ? step.do.cookies : [];
  let imported = 0, failed = 0;
  for (const c of list) {
    try {
      if (!c || !c.name || c.value === undefined || c.value === null) throw new Error('bad cookie');
      const d = {
        url: cookieSetUrl(c),
        name: String(c.name),
        value: String(c.value),
        path: c.path || '/',
        secure: c.secure !== false,
        httpOnly: !!c.httpOnly,
        sameSite: sameSiteForSet(c.sameSite)
      };
      if (String(c.domain || '').startsWith('.')) d.domain = String(c.domain);
      if (d.sameSite === 'no_restriction') d.secure = true;
      const exp = Number(c.expires);
      if (Number.isFinite(exp) && exp > 0) d.expirationDate = Math.floor(exp);
      await new Promise((res, rej) => {
        chrome.cookies.set(d, (x) => {
          const e = chrome.runtime.lastError;
          if (e || !x) rej(new Error((e && e.message) || 'set failed')); else res(x);
        });
      });
      imported++;
    } catch (_) { failed++; }
  }
  return { ok: failed === 0, detail: { imported, failed, total: list.length } };
}

// 清理指定域名/URL 下的 cookie（切换视频账号前先清旧登录态，防串号）。
//   do = { action: 'cookies_clear', domains: [..], urls: [..] }
async function cookiesClearStep(step) {
  const domains = Array.isArray(step.do.domains) ? step.do.domains : (step.do.domain ? [step.do.domain] : []);
  const urls = Array.isArray(step.do.urls) ? step.do.urls : [];
  const seen = new Map();
  for (const q of [...domains.map((d) => ({ domain: String(d).replace(/^\./, '') })), ...urls.map((u) => ({ url: u }))]) {
    try {
      for (const c of await cookiesViaApi(q)) {
        seen.set([c.storeId || '', c.domain, c.path, c.name].join('|'), c);
      }
    } catch (_) {}
  }
  let removed = 0, failed = 0;
  for (const c of seen.values()) {
    const d = { url: cookieSetUrl(c), name: String(c.name) };
    if (c.storeId) d.storeId = c.storeId;
    await new Promise((res) => {
      try {
        chrome.cookies.remove(d, (x) => {
          const e = chrome.runtime.lastError;
          if (e || !x) failed++; else removed++;
          res();
        });
      } catch (_) { failed++; res(); }
    });
  }
  const ok = failed === 0 && removed === seen.size;
  return {
    ok,
    error: ok ? null : ('cookies_clear 不完整：removed=' + removed + ' matched=' + seen.size + ' failed=' + failed),
    detail: { removed, failed, matched: seen.size },
  };
}

// 本地文件上传（视频）：通过 chrome.debugger 的 DOM.setFileInputFiles 给 input[type=file] 设置真实本地文件。
// 需要可选权限 debugger（扩展弹窗“启用高级操作”授予）；完成后自动 detach。
async function uploadLocal(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const raw = Array.isArray(d.files) ? d.files : (d.files ? [d.files] : [d.file_path || d.file]);
  const files = raw.map(String).filter(Boolean).map((f) => (/^[A-Za-z]:\//.test(f) ? f.replace(/\//g, '\\') : f));
  if (!files.length) return { ok: false, error: 'file_path / files 必填' };
  const sel = String(d.selector || 'input[type=file]');
  let attached = false;
  let up;
  try {
    await dbgAttach(tab.id);
    attached = true;
  } catch (e) {
    if (!/already attached/i.test(String((e && e.message) || e))) return { ok: false, error: String((e && e.message) || e) };
  }
  try {
    await dbgSend(tab.id, 'DOM.enable', {});
    const sels = sel.split('|').map((x) => x.trim()).filter(Boolean);
    // 优先用 Runtime.evaluate 拿到元素对象（可穿透 open shadow DOM，如视频号 wujie-app）
    let objectId = '';
    try {
      const expr = `(() => {
        const sels = ${JSON.stringify(sels)};
        const roots = [document];
        const walk = (r) => { let els = []; try { els = r.querySelectorAll('*'); } catch (_) { return; }
          for (const el of els) { if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); } } };
        walk(document);
        for (const s of sels) { for (const r of roots) { let el = null; try { el = r.querySelector(s); } catch (_) {} if (el) return el; } }
        if (!sels.includes('input[type=file]')) {
          for (const r of roots) { let el = null; try { el = r.querySelector('input[type=file]'); } catch (_) {} if (el) return el; }
        }
        return null;
      })()`;
      const ev = await dbgSend(tab.id, 'Runtime.evaluate', { expression: expr, returnByValue: false });
      objectId = (ev && ev.result && ev.result.objectId) || '';
    } catch (_) {}
    if (objectId) {
      await dbgSend(tab.id, 'DOM.setFileInputFiles', { objectId, files });
      up = { ok: true, detail: 'upload_local:' + files.length };
    } else {
      const doc = await dbgSend(tab.id, 'DOM.getDocument', { depth: 1 });
      const firstNode = async (s) => {
        try {
          const q = await dbgSend(tab.id, 'DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: s });
          return (q && q.nodeIds && q.nodeIds[0]) || 0;
        } catch (_) { return 0; }
      };
      let nodeId = 0;
      for (const s of sels) { nodeId = await firstNode(s); if (nodeId) break; }
      if (!nodeId && sel !== 'input[type=file]') nodeId = await firstNode('input[type=file]');
      if (!nodeId) { up = { ok: false, error: 'no file input: ' + sel }; }
      else {
        await dbgSend(tab.id, 'DOM.setFileInputFiles', { nodeId, files });
        up = { ok: true, detail: 'upload_local:' + files.length };
      }
    }
  } catch (e) {
    up = { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (attached) await dbgDetach(tab.id);
  }
  if (!up || !up.ok) return up || { ok: false, error: 'upload failed' };
  if (step.verify && step.verify.text) return await verifyTab(tab.id, step);
  return up;
}

// 等元素出现/消失（轮询，不依赖注入上下文存活）；verify.text 命中才算成功。
async function waitSelector(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const sels = String(d.selector || '').split('|').map((x) => x.trim()).filter(Boolean);
  if (!sels.length) return { ok: false, error: 'selector required' };
  const wantGone = d.action === 'wait_selector_gone';
  const timeout = Math.max(1000, Number(d.timeout_ms || d.timeoutMs || 120000));
  const startedAt = Date.now();
  const deadline = startedAt + timeout;
  let seen = false;
  const graceMs = Math.max(0, Number(d.grace_ms != null ? d.grace_ms : 2500));
  while (Date.now() < deadline) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [sels],
        func: (list) => {
          const roots = [document];
          const walk = (root) => {
            let els = [];
            try { els = root.querySelectorAll('*'); } catch (_) { return; }
            for (const el of els) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
          };
          walk(document);
          const vis = (el) => {
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          return list.some((s) => roots.some((root) => {
            try { return Array.from(root.querySelectorAll(s)).some(vis); } catch (_) { return false; }
          }));
        },
      });
      const visible = !!(r && r[0] && r[0].result);
      if (visible) seen = true;
      if (wantGone) {
        // 等消失前先给一个出现宽限期，避免上传指示器尚未挂载时第一次轮询就误判“已消失”。
        if (!visible && (seen || Date.now() >= (startedAt + graceMs))) {
          if (step.verify && step.verify.text) return await verifyTab(tab.id, step);
          return { ok: true, detail: 'selector gone: ' + sels[0] };
        }
      } else if (visible) {
        if (step.verify && step.verify.text) return await verifyTab(tab.id, step);
        return { ok: true, detail: 'selector visible: ' + sels[0] };
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return { ok: false, error: 'wait_selector 超时(' + timeout + 'ms): ' + sels[0] };
}

// 按选择器取元素中心/比例坐标做真实鼠标点击（用于闭合 shadow DOM 的发布按钮，如小红书 xhs-publish-btn）。
async function clickSelectorAt(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const sel = String(d.selector || '');
  if (!sel) return { ok: false, error: 'selector required' };
  const pctX = d.pct_x != null ? Number(d.pct_x) : 0.5;
  const pctY = d.pct_y != null ? Number(d.pct_y) : 0.5;
  let rect = null;
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [sel],
      func: (s) => {
        const roots = [document];
        const walk = (root) => {
          let els = [];
          try { els = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of els) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
        };
        walk(document);
        let el = null;
        for (const root of roots) {
          try { el = root.querySelector(s); } catch (_) { el = null; }
          if (el) break;
        }
        if (!el) return null;
        try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
        const b = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        const vis = b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
        const inView = b.x + b.width > 0 && b.y + b.height > 0 && b.x < window.innerWidth && b.y < window.innerHeight;
        return { x: b.x, y: b.y, w: b.width, h: b.height, vis, inView };
      },
    });
    rect = r && r[0] && r[0].result;
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  if (!rect || !rect.vis) return { ok: false, error: 'selector not visible: ' + sel };
  if (!rect.inView) return { ok: false, error: 'selector outside viewport after scroll: ' + sel };
  const x = rect.x + rect.w * pctX;
  const y = rect.y + rect.h * pctY;
  let attached = false;
  try {
    await dbgAttach(tab.id); attached = true;
    try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
    try { await dbgSend(tab.id, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (_) {}
    await new Promise((r) => setTimeout(r, 150));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await new Promise((r) => setTimeout(r, 100));
    await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (attached) await dbgDetach(tab.id);
  }
  return { ok: true, detail: { selector: sel, x: Math.round(x), y: Math.round(y) } };
}

async function hitFailText(tabId, step) {
  const fails = String(((step && step.fail_when) || {}).text || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (!fails.length) return '';
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId }, args: [fails],
      func: (fails) => {
        const roots = [document];
        const walk = (root) => {
          let els = [];
          try { els = root.querySelectorAll('*'); } catch (_) { return; }
          for (const e of els) if (e.shadowRoot) { roots.push(e.shadowRoot); walk(e.shadowRoot); }
        };
        walk(document);
        let t = (document.body && document.body.innerText) || '';
        for (const root of roots) if (root !== document) t += ' ' + (root.innerText || root.textContent || '');
        return fails.find((x) => t.includes(x)) || '';
      },
    });
    return (r && r[0] && r[0].result) || '';
  } catch (_) { return ''; }
}

// 互赞：找到点赞按钮；已赞（liked_selector 命中）则直接返回，不重复点导致取消。
//   do = { action:'engage_like', selector:'a|b', liked_selector:'a.like-active', timeout_ms:12000 }
async function engageLike(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const preFail = await hitFailText(tab.id, step);
  if (preFail) return { ok: false, error: 'fail_when 命中：' + preFail };
  const d = step.do || {};
  const sels = String(d.selector || '').split('|').map((x) => x.trim()).filter(Boolean);
  const likedSels = String(d.liked_selector || '').split('|').map((x) => x.trim()).filter(Boolean);
  if (!sels.length) return { ok: false, error: 'selector required' };
  const timeout = Math.max(1000, Number(d.timeout_ms || 12000));
  const deadline = Date.now() + timeout;
  let info = null;
  while (Date.now() < deadline) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [sels, likedSels],
        func: (sels, likedSels) => {
          const vis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
          };
          for (const s of likedSels) {
            if (Array.from(document.querySelectorAll(s)).some(vis)) return { liked: true };
          }
          for (const s of sels) {
            const el = Array.from(document.querySelectorAll(s)).find(vis);
            if (el) {
              const b = el.getBoundingClientRect();
              return { liked: false, found: true, x: b.left + b.width / 2, y: b.top + b.height / 2,
                tag: el.tagName, cls: String(el.className || '').slice(0, 80) };
            }
          }
          return null;
        },
      });
      info = r && r[0] && r[0].result;
      if (info) break;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!info) return { ok: false, error: '未找到点赞按钮：' + sels[0] };
  if (info.liked) return { ok: true, detail: { already_liked: true } };
  const preFail2 = await hitFailText(tab.id, step);
  if (preFail2) return { ok: false, error: 'fail_when 命中：' + preFail2 };
  const isLiked = async () => {
    if (!likedSels.length) return false;
    const r = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [likedSels],
      func: (likedSels) => likedSels.some((s) => Array.from(document.querySelectorAll(s)).some((el) => {
        const b = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return b.width > 0 && b.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      })),
    });
    return !!(r && r[0] && r[0].result);
  };
  // 先 JS click；未检测到已赞态再退回 CDP 真实鼠标点击
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [sels],
      func: (sels) => {
        const vis = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
        for (const s of sels) {
          const el = Array.from(document.querySelectorAll(s)).find(vis);
          if (el) { try { el.click(); } catch (_) {} return true; }
        }
        return false;
      },
    });
  } catch (_) {}
  await new Promise((r) => setTimeout(r, 800));
  let ok = await isLiked();
  if (!ok && likedSels.length) {
    let attached = false;
    try {
      await dbgAttach(tab.id); attached = true;
      try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: info.x, y: info.y });
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: info.x, y: info.y, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 100));
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: info.x, y: info.y, button: 'left', clickCount: 1 });
    } catch (_) {} finally { if (attached) await dbgDetach(tab.id); }
    for (let i = 0; i < 8 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 400));
      ok = await isLiked();
    }
  }
  if (likedSels.length && !ok) return { ok: false, error: '点击后未检测到已赞状态（liked_selector 未命中）' };
  return { ok: true, detail: { clicked: true, verified: likedSels.length ? ok : null } };
}

// 互评：打开输入框（可选 open_selector）→ 填评论文本 → 提交（点按钮或 Enter）→ 可选等评论出现。
//   do = { action:'engage_comment', open_selector:'', input_selector:'textarea|...', submit_selector:'',
//          submit_text:'发送|发布', text:'...', timeout_ms:12000, verify_text:true }
async function engageComment(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const preFail = await hitFailText(tab.id, step);
  if (preFail) return { ok: false, error: 'fail_when 命中：' + preFail };
  const d = step.do || {};
  const text = String(d.text || '');
  if (!text.trim()) return { ok: false, error: '评论内容为空' };
  const split = (s) => String(s || '').split('|').map((x) => x.trim()).filter(Boolean);
  const openSels = split(d.open_selector);
  const inSels = split(d.input_selector);
  const submitSels = split(d.submit_selector);
  if (!inSels.length) return { ok: false, error: 'input_selector required' };
  const visFn = `const vis=(el)=>{if(!el)return false;const r=el.getBoundingClientRect();const st=getComputedStyle(el);return r.width>0&&r.height>0&&st.visibility!=='hidden'&&st.display!=='none';};`;
  if (openSels.length) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [openSels],
        func: (sels) => {
          const vis = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          for (const s of sels) {
            const el = Array.from(document.querySelectorAll(s)).find(vis);
            if (el) { try { el.click(); } catch (_) {} return true; }
          }
          return false;
        },
      });
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  // 等输入框出现并填入
  const deadline = Date.now() + Math.max(1500, Number(d.timeout_ms || 12000));
  let filled = null;
  while (Date.now() < deadline && !filled) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [inSels, text],
        func: (sels, text) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          for (const s of sels) {
            const el = Array.from(document.querySelectorAll(s)).find(vis);
            if (!el) continue;
            el.focus();
            if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
              setter.call(el, text);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else if (el.isContentEditable) {
              try { document.execCommand('selectAll', false, null); } catch (_) {}
              try { document.execCommand('insertText', false, text); } catch (_) {}
              if (!String(el.innerText || '').includes(text.slice(0, 4))) el.innerText = text;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            } else {
              el.textContent = text;
              el.dispatchEvent(new InputEvent('input', { bubbles: true }));
            }
            const b = el.getBoundingClientRect();
            return { tag: el.tagName, x: b.left + b.width / 2, y: b.top + b.height / 2 };
          }
          return null;
        },
      });
      filled = r && r[0] && r[0].result;
    } catch (_) {}
    if (!filled) await new Promise((r) => setTimeout(r, 400));
  }
  if (!filled) return { ok: false, error: '未找到评论输入框：' + inSels[0] };
  const preFail2 = await hitFailText(tab.id, step);
  if (preFail2) return { ok: false, error: 'fail_when 命中：' + preFail2 };
  await new Promise((r) => setTimeout(r, 300));
  // 提交：先按按钮选择器/按钮文字点，找不到再 CDP 回车
  let submitted = false;
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [submitSels, String(d.submit_text || '')],
      func: (sels, submitText) => {
        const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
        for (const s of sels) {
          const el = Array.from(document.querySelectorAll(s)).find(vis);
          if (el) { try { el.click(); } catch (_) {} return true; }
        }
        if (submitText) {
          const cands = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
            .filter((el) => vis(el) && (el.innerText || '').trim() === submitText)
            .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          if (cands[0]) { try { cands[0].click(); } catch (_) {} return true; }
        }
        return false;
      },
    });
    submitted = !!(r && r[0] && r[0].result);
  } catch (_) {}
  if (!submitted) {
    let attached = false;
    try {
      await dbgAttach(tab.id); attached = true;
      try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      submitted = true;
    } catch (_) {} finally { if (attached) await dbgDetach(tab.id); }
  }
  if (!submitted) return { ok: false, error: '找不到评论提交按钮，回车提交也失败' };
  // 等评论出现在页面
  let seen = !d.verify_text;
  const probe = Array.from(text.replace(/\s+/g, ' ')).slice(0, 16).join('');
  for (let i = 0; i < 15 && !seen; i++) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [probe],
        func: (probe) => String(document.body.innerText || '').replace(/\s+/g, ' ').includes(probe),
      });
      seen = !!(r && r[0] && r[0].result);
    } catch (_) {}
  }
  if (!seen) return { ok: false, error: '评论提交后未在页面看到内容（可能被风控/审核/选择器失效）' };
  return { ok: true, detail: { submitted: true, verified: !!d.verify_text } };
}

// 在可见输入框里填文本（textarea/input 走原生 setter，contenteditable 走 insertText）。
async function engageFillVisible(tabId, sels, text, timeout) {
  const deadline = Date.now() + Math.max(1500, Number(timeout || 12000));
  while (Date.now() < deadline) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId }, args: [sels, text],
        func: (sels, text) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          for (const s of sels) {
            const list = Array.from(document.querySelectorAll(s)).filter(vis);
            const el = list[list.length - 1] || null;
            if (!el) continue;
            el.focus();
            if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
              setter.call(el, text);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            } else if (el.isContentEditable) {
              try { document.execCommand('selectAll', false, null); } catch (_) {}
              try { document.execCommand('insertText', false, text); } catch (_) {}
              if (!String(el.innerText || '').includes(text.slice(0, 4))) el.innerText = text;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
            } else {
              el.textContent = text;
              el.dispatchEvent(new InputEvent('input', { bubbles: true }));
            }
            const b = el.getBoundingClientRect();
            return { tag: el.tagName, x: b.left + b.width / 2, y: b.top + b.height / 2 };
          }
          return null;
        },
      });
      const filled = r && r[0] && r[0].result;
      if (filled) return filled;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

// 互评回复：展开评论区 → 定位目标评论（comment_id / 关键词 / 最新 / 第 N 条）→ 点回复 → 填文案 → 提交 → 校验。
//   do = { action:'engage_reply', open_selector, item_selector, reply_btn_selector, input_selector, submit_selector,
//          submit_text, mode:'comment_id|keyword|latest|index', comment_id, keyword, text, timeout_ms, verify_text }
async function engageReply(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const preFail = await hitFailText(tab.id, step);
  if (preFail) return { ok: false, error: 'fail_when 命中：' + preFail };
  const d = step.do || {};
  const text = String(d.text || '');
  if (!text.trim()) return { ok: false, error: '回复内容为空' };
  const split = (s) => String(s || '').split('|').map((x) => x.trim()).filter(Boolean);
  const openSels = split(d.open_selector);
  const itemSels = split(d.item_selector);
  const triggerSels = split(d.reply_btn_selector);
  const inSels = split(d.input_selector);
  const submitSels = split(d.submit_selector);
  if (!itemSels.length) return { ok: false, error: 'item_selector required' };
  if (!inSels.length) return { ok: false, error: 'input_selector required' };
  const mode = String(d.mode || (d.comment_id ? 'comment_id' : (d.keyword ? 'keyword' : 'latest'))).toLowerCase();
  const commentId = String(d.comment_id || '');
  const keyword = String(d.keyword || '');
  const timeout = Math.max(1500, Number(d.timeout_ms || 12000));
  if (openSels.length) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [openSels],
        func: (sels) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          for (const s of sels) {
            const el = Array.from(document.querySelectorAll(s)).find(vis);
            if (el) { try { el.click(); } catch (_) {} return true; }
          }
          return false;
        },
      });
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1200));
  }
  // 定位目标评论并点「回复」
  const deadline = Date.now() + timeout;
  let trigger = null;
  let lastReason = '';
  while (Date.now() < deadline && !trigger) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [itemSels, triggerSels, mode, commentId, keyword],
        func: (itemSels, triggerSels, mode, commentId, keyword) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          // 评论可能渲染在 shadow DOM 里（B站 bili-comments 等），与 engage_scrape_comments 同样深走。
          const rootsOf = (root) => {
            const out = [];
            const walk = (r) => {
              if (!r) return;
              out.push(r);
              if (r.shadowRoot) walk(r.shadowRoot);
              let els = []; try { els = r.querySelectorAll('*'); } catch (_) { return; }
              for (const e of els) if (e.shadowRoot) walk(e.shadowRoot);
            };
            walk(root);
            return out;
          };
          const allIn = (root, sel) => {
            const out = [];
            for (const r of rootsOf(root)) {
              try { for (const e of r.querySelectorAll(sel)) out.push(e); } catch (_) {}
            }
            return out;
          };
          let items = [];
          for (const s of itemSels) {
            const found = allIn(document, s).filter(vis);
            if (found.length) { items = found; break; }
          }
          if (!items.length) return { found: false, reason: 'no_items' };
          let target = null;
          if (mode === 'comment_id' && commentId) {
            target = items.find((el) => {
              const attrs = [el.id, el.getAttribute('data-id'), el.getAttribute('data-comment-id'), el.getAttribute('data-cid'), el.getAttribute('href')].join(' ');
              return attrs.includes(commentId) || String(el.innerText || '').includes(commentId);
            }) || null;
          } else if (mode === 'keyword' && keyword) {
            target = items.find((el) => String(el.innerText || '').includes(keyword)) || null;
          } else if (mode === 'index') {
            const idx = Math.max(0, Number(commentId || 0) || 0);
            target = items[idx] || null;
          } else {
            target = items[items.length - 1] || null;
          }
          if (!target) return { found: false, reason: 'no_target' };
          let btn = null;
          for (const s of triggerSels) {
            btn = allIn(target, s).find(vis) || null;
            if (btn) break;
          }
          if (!btn) {
            const cands = allIn(target, 'button,[role="button"],a,span,div')
              .filter((el) => vis(el) && /^(回复|回复评论|Reply)$/i.test(String(el.innerText || '').trim()))
              .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
            btn = cands[0] || null;
          }
          if (!btn) return { found: false, reason: 'no_reply_button' };
          try { btn.scrollIntoView({ block: 'center' }); } catch (_) {}
          try { btn.click(); } catch (_) {}
          const b = btn.getBoundingClientRect();
          return { found: true, x: b.left + b.width / 2, y: b.top + b.height / 2, snippet: String(target.innerText || '').replace(/\s+/g, ' ').slice(0, 60) };
        },
      });
      const res = r && r[0] && r[0].result;
      if (res && res.found) trigger = res;
      else { lastReason = (res && res.reason) || ''; await new Promise((r2) => setTimeout(r2, 400)); }
    } catch (_) { await new Promise((r2) => setTimeout(r2, 400)); }
  }
  if (!trigger) return { ok: false, error: '未找到可回复的目标评论（' + (mode === 'keyword' ? '关键词=' + keyword : mode === 'comment_id' ? 'id=' + commentId : mode === 'index' ? '序号=' + commentId : '最新') + (lastReason ? '，' + lastReason : '') + '）' };
  await new Promise((r) => setTimeout(r, 300));
  let filled = await engageFillVisible(tab.id, inSels, text, timeout);
  // 内联回复框未出现时：用 CDP 真实点击刚才的「回复」按钮再试
  if (!filled) {
    let attached = false;
    try {
      await dbgAttach(tab.id); attached = true;
      try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: trigger.x, y: trigger.y });
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: trigger.x, y: trigger.y, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 100));
      await dbgSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: trigger.x, y: trigger.y, button: 'left', clickCount: 1 });
    } catch (_) {} finally { if (attached) await dbgDetach(tab.id); }
    await new Promise((r) => setTimeout(r, 500));
    filled = await engageFillVisible(tab.id, inSels, text, timeout);
  }
  if (!filled) return { ok: false, error: '未找到回复输入框：' + inSels[0] };
  const preFail2 = await hitFailText(tab.id, step);
  if (preFail2) return { ok: false, error: 'fail_when 命中：' + preFail2 };
  await new Promise((r) => setTimeout(r, 300));
  let submitted = false;
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [submitSels, String(d.submit_text || '')],
      func: (sels, submitText) => {
        const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
        for (const s of sels) {
          const list = Array.from(document.querySelectorAll(s)).filter(vis);
          const el = list[list.length - 1] || null;
          if (el) { try { el.click(); } catch (_) {} return true; }
        }
        if (submitText) {
          const cands = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'))
            .filter((el) => vis(el) && (el.innerText || '').trim() === submitText)
            .sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          if (cands[0]) { try { cands[0].click(); } catch (_) {} return true; }
        }
        return false;
      },
    });
    submitted = !!(r && r[0] && r[0].result);
  } catch (_) {}
  if (!submitted) {
    let attached = false;
    try {
      await dbgAttach(tab.id); attached = true;
      try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      submitted = true;
    } catch (_) {} finally { if (attached) await dbgDetach(tab.id); }
  }
  if (!submitted) return { ok: false, error: '找不到回复提交按钮，回车提交也失败' };
  let seen = !d.verify_text;
  const probe = Array.from(text.replace(/\s+/g, ' ')).slice(0, 16).join('');
  for (let i = 0; i < 15 && !seen; i++) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [probe],
        func: (probe) => String(document.body.innerText || '').replace(/\s+/g, ' ').includes(probe),
      });
      seen = !!(r && r[0] && r[0].result);
    } catch (_) {}
  }
  if (!seen) return { ok: false, error: '评论提交后未在页面看到内容（可能被风控/审核/选择器失效）' };
  return { ok: true, detail: { submitted: true, verified: !!d.verify_text, target: trigger.snippet || '' } };
}

// 只读互动抓取的共享实现（评论 comments / 同类发现 discover 共用）：
// - engagePageExtract 在页面内执行（会被序列化，必须自包含），kind='comments'|'discover'。
// - engageGather 在 Node 侧做首轮轮询 / 去重合并 / 滚动加载。
function engagePageExtract(kind, cfg) {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
  const rootsOf = (root) => {
    const out = [];
    const walk = (r) => {
      if (!r) return;
      out.push(r);
      if (r.shadowRoot) walk(r.shadowRoot);
      let els = []; try { els = r.querySelectorAll('*'); } catch (_) { return; }
      for (const e of els) if (e.shadowRoot) walk(e.shadowRoot);
    };
    walk(root);
    return out;
  };
  const allIn = (root, sel) => {
    const out = [];
    for (const r of rootsOf(root)) {
      try { for (const e of r.querySelectorAll(sel)) out.push(e); } catch (_) {}
    }
    return out;
  };
  const textOf = (root) => {
    let out = '';
    const visit = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const pn = n.parentNode && n.parentNode.nodeName;
        if (pn === 'STYLE' || pn === 'SCRIPT') return;
        out += n.textContent + ' ';
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.nodeType === 1 && n.shadowRoot) visit(n.shadowRoot);
      const ch = n.childNodes || [];
      for (let i = 0; i < ch.length; i++) visit(ch[i]);
    };
    visit(root);
    return out.replace(/\s+/g, ' ').trim();
  };
  const firstVisible = (root, sels) => {
    for (const s of sels) {
      const found = allIn(root, s).filter(vis);
      if (found.length) return found;
    }
    return [];
  };
  const pickText = (root, sels) => {
    for (const s of sels) {
      const el = allIn(root, s).find(vis);
      if (el) { const t = textOf(el); if (t) return t; }
    }
    return '';
  };
  if (kind === 'comments') {
    const items = firstVisible(document, cfg.itemSels);
    const out = [];
    for (let i = 0; i < items.length && out.length < cfg.limit; i++) {
      const it = items[i];
      const full = textOf(it);
      const text = pickText(it, cfg.textSels) || full.slice(0, 300);
      if (!text) continue;
      let id = it.id || it.getAttribute('data-id') || it.getAttribute('data-comment-id') || it.getAttribute('data-cid') || '';
      if (!id) {
        const host = allIn(it, '[data-id],[data-comment-id],[data-cid],[id^="tooltip_"]').find(vis);
        if (host) {
          const tid = host.getAttribute('id') || '';
          const m = /^tooltip_(\d+)/.exec(tid);
          id = host.getAttribute('data-id') || host.getAttribute('data-comment-id') || host.getAttribute('data-cid') || (m ? m[1] : '');
        }
      }
      out.push({
        index: i,
        comment_id: id,
        author: pickText(it, cfg.authorSels),
        text,
        likes: pickText(it, cfg.likeSels),
        time: pickText(it, cfg.timeSels),
      });
    }
    return out;
  }
  // discover：搜索页视频卡片
  const cards = firstVisible(document, cfg.cardSels);
  const pickLink = (card) => {
    for (const s of cfg.linkSels) {
      const list = allIn(card, s);
      const a = list.find((el) => el.tagName === 'A' && el.getAttribute('href')) || list.find((el) => el.getAttribute && el.getAttribute('href')) || null;
      if (a) return a;
    }
    if (card.tagName === 'A' && card.getAttribute('href')) return card;
    return allIn(card, 'a[href]')[0] || null;
  };
  const out = [];
  for (const card of cards) {
    if (out.length >= cfg.limit) break;
    const a = pickLink(card);
    if (!a) continue;
    let href = a.getAttribute('href') || '';
    try { href = new URL(href, location.href).href; } catch (_) { continue; }
    if (!/^https?:\/\//i.test(href)) continue;
    if (cfg.urlPattern) { try { if (!new RegExp(cfg.urlPattern, 'i').test(href)) continue; } catch (_) {} }
    const title = pickText(card, cfg.titleSels) || String(a.innerText || a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const author = pickText(card, cfg.authorSels);
    out.push({ url: href, title, author });
  }
  return out;
}

async function engageGather({ tabId, kind, cfg, keyOf, limit, scrollTimes, scrollDelay, timeout }) {
  const extract = async () => {
    const r = await chrome.scripting.executeScript({ target: { tabId }, args: [kind, cfg], func: engagePageExtract });
    return (r && r[0] && r[0].result) || [];
  };
  const deadline = Date.now() + timeout;
  let first = [];
  while (Date.now() < deadline) {
    try { first = await extract(); } catch (_) {}
    if (first.length) break;
    await new Promise((r) => setTimeout(r, 400));
  }
  const seen = new Set();
  const merged = [];
  const addItems = (list) => {
    for (const x of list) {
      if (!x) continue;
      const k = keyOf(x);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(x);
      if (merged.length >= limit) break;
    }
  };
  addItems(first);
  for (let round = 0; round < scrollTimes && merged.length < limit; round++) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => { window.scrollBy(0, Math.max(600, window.innerHeight * 0.9)); },
      });
    } catch (_) {}
    await new Promise((r) => setTimeout(r, scrollDelay));
    try { addItems(await extract()); } catch (_) {}
  }
  for (let i = 0; i < merged.length; i++) {
    if (merged[i] && merged[i].index !== undefined) merged[i] = Object.assign({}, merged[i], { index: i });
  }
  return merged;
}

// 只读抓评论：按 item_selector 抓评论列表（作者/文本/点赞/时间/序号），支持滚动加载 N 次；穿透 shadow DOM。
//   do = { action:'engage_scrape_comments', open_selector, item_selector, text_selector, author_selector,
//          like_selector, time_selector, limit, scroll_times, scroll_delay_ms, timeout_ms }
async function engageScrapeComments(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const preFail = await hitFailText(tab.id, step);
  if (preFail) return { ok: false, error: 'fail_when 命中：' + preFail };
  const d = step.do || {};
  const split = (s) => String(s || '').split('|').map((x) => x.trim()).filter(Boolean);
  const openSels = split(d.open_selector);
  const itemSels = split(d.item_selector);
  if (!itemSels.length) return { ok: false, error: 'item_selector required' };
  const limit = Number(d.limit || 0) > 0 ? Number(d.limit) : 100;
  const scrollTimes = Math.max(0, Number(d.scroll_times || 0));
  const scrollDelay = Math.max(300, Number(d.scroll_delay_ms || 1200));
  const timeout = Math.max(1500, Number(d.timeout_ms || 12000));
  if (openSels.length) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [openSels],
        func: (sels) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          const roots = []; const walk = (r) => { roots.push(r); let els = []; try { els = r.querySelectorAll('*'); } catch (_) { return; } for (const e of els) if (e.shadowRoot) walk(e.shadowRoot); };
          walk(document);
          for (const s of sels) {
            for (const r of roots) {
              let el = null; try { el = Array.from(r.querySelectorAll(s)).find(vis); } catch (_) {}
              if (el) { try { el.click(); } catch (_) {} return true; }
            }
          }
          return false;
        },
      });
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1200));
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => { try { const el = document.querySelector('bili-comments, .comment-list, .comments'); if (el) el.scrollIntoView({ block: 'start' }); else window.scrollBy(0, 600); } catch (_) {} },
    });
  } catch (_) {}
  await new Promise((r) => setTimeout(r, 800));
  const merged = await engageGather({
    tabId: tab.id, kind: 'comments',
    cfg: { itemSels, textSels: split(d.text_selector), authorSels: split(d.author_selector),
           likeSels: split(d.like_selector), timeSels: split(d.time_selector), limit },
    keyOf: (x) => (x.comment_id || '') + '|' + x.author + '|' + x.text,
    limit, scrollTimes, scrollDelay, timeout,
  });
  return { ok: true, detail: { comments: merged, count: merged.length, read_only: true } };
}

// 只读发现：平台搜索页抓视频卡片（URL/标题/作者）；穿透 shadow DOM，按 url_pattern 过滤非视频链接。
//   do = { action:'engage_discover', card_selector, link_selector, title_selector, author_selector,
//          url_pattern, limit, scroll_times, scroll_delay_ms, timeout_ms }
async function engageDiscover(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const preFail = await hitFailText(tab.id, step);
  if (preFail) return { ok: false, error: 'fail_when 命中：' + preFail };
  const d = step.do || {};
  const split = (s) => String(s || '').split('|').map((x) => x.trim()).filter(Boolean);
  const cardSels = split(d.card_selector);
  if (!cardSels.length) return { ok: false, error: 'card_selector required' };
  const limit = Number(d.limit || 0) > 0 ? Number(d.limit) : 20;
  const scrollTimes = Math.max(0, d.scroll_times != null ? Number(d.scroll_times) : 2);
  const scrollDelay = Math.max(300, Number(d.scroll_delay_ms || 1200));
  const timeout = Math.max(1500, Number(d.timeout_ms || 12000));
  const merged = await engageGather({
    tabId: tab.id, kind: 'discover',
    cfg: { cardSels, linkSels: split(d.link_selector), titleSels: split(d.title_selector),
           authorSels: split(d.author_selector), limit, urlPattern: String(d.url_pattern || '') },
    keyOf: (x) => String(x.url || '').replace(/[?#].*$/, ''),
    limit, scrollTimes, scrollDelay, timeout,
  });
  return { ok: true, detail: { videos: merged, count: merged.length, read_only: true } };
}

// 标签输入：逐个用 CDP 原生输入 + Enter 创建（B站等 React 标签控件只认键盘回车）。
//   do = { action:'fill_tags', selector:'input[placeholder*="标签"]|input[placeholder*="回车键"]', tags:'AI,MCP' }
async function fillTags(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const sels = String(d.selector || 'input[placeholder*="标签"]|input[placeholder*="回车键"]')
    .split('|').map((x) => x.trim()).filter(Boolean);
  const tags = (Array.isArray(d.tags) ? d.tags : String(d.tags || '').split(/[,，\s]+/))
    .map((x) => String(x || '').replace(/^#/, '').trim()).filter(Boolean);
  if (!tags.length) return { ok: false, error: 'tags 为空' };
  const deadline = Date.now() + Math.max(1500, Number(d.timeout_ms || 10000));
  let focused = false;
  while (Date.now() < deadline && !focused) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [sels],
        func: (sels) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          for (const s of sels) {
            const el = Array.from(document.querySelectorAll(s)).find(vis);
            if (el) {
              el.focus();
              try {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                setter.call(el, '');
                el.dispatchEvent(new Event('input', { bubbles: true }));
              } catch (_) {}
              return true;
            }
          }
          return false;
        },
      });
      focused = !!(r && r[0] && r[0].result);
    } catch (_) {}
    if (!focused) await new Promise((r) => setTimeout(r, 300));
  }
  if (!focused) return { ok: false, error: '未找到标签输入框：' + sels[0] };
  let attached = false;
  const added = [];
  try {
    await dbgAttach(tab.id); attached = true;
    try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
    for (const tag of tags) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => { const el = document.activeElement; if (el && el.tagName === 'INPUT') el.focus(); },
      });
      await dbgSend(tab.id, 'Input.insertText', { text: tag });
      await new Promise((r) => setTimeout(r, 300));
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await new Promise((r) => setTimeout(r, 80));
      await dbgSend(tab.id, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
      await new Promise((r) => setTimeout(r, 450));
      added.push(tag);
    }
  } catch (e) {
    return { ok: false, error: 'fill_tags 失败：' + String((e && e.message) || e) };
  } finally {
    if (attached) await dbgDetach(tab.id);
  }
  return { ok: true, detail: { count: added.length, tags: added } };
}

// 富文本正文填充（Quill / contenteditable / textarea）：走 CDP 原生 insertText，React/Quill 才认。
//   do = { action:'fill_editor', selector:'div.ql-editor', value:'...', timeout_ms:10000 }
async function fillEditor(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const d = step.do || {};
  const sels = String(d.selector || 'div.ql-editor|[contenteditable="true"]').split('|').map((x) => x.trim()).filter(Boolean);
  const v = String(d.value == null ? '' : d.value);
  const deadline = Date.now() + Math.max(1500, Number(d.timeout_ms || 10000));
  let found = null;
  while (Date.now() < deadline && !found) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [sels],
        func: (sels) => {
          const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
            return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
          const roots = [document];
          const walk = (root) => {
            let els = [];
            try { els = root.querySelectorAll('*'); } catch (_) { return; }
            for (const e of els) if (e.shadowRoot) { roots.push(e.shadowRoot); walk(e.shadowRoot); }
          };
          walk(document);
          for (const s of sels) {
            let el = null;
            for (const root of roots) {
              try { el = Array.from(root.querySelectorAll(s)).filter(vis)[0] || null; } catch (_) { el = null; }
              if (el) break;
            }
            if (!el) continue;
            el.focus();
            try {
              if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, '');
                el.setSelectionRange(0, 0);
              } else {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(el);
                sel.removeAllRanges();
                sel.addRange(range);
              }
            } catch (_) {}
            return { tag: el.tagName, editable: el.isContentEditable };
          }
          return null;
        },
      });
      found = r && r[0] && r[0].result;
    } catch (_) {}
    if (!found) await new Promise((r) => setTimeout(r, 300));
  }
  if (!found) return { ok: false, error: '未找到编辑框：' + sels[0] };
  let attached = false;
  try {
    await dbgAttach(tab.id); attached = true;
    try { await dbgSend(tab.id, 'Page.bringToFront'); } catch (_) {}
    const text = v.replace(/\r\n/g, '\n');
    if (text) await dbgSend(tab.id, 'Input.insertText', { text });
    await new Promise((r) => setTimeout(r, 400));
  } catch (e) {
    return { ok: false, error: 'fill_editor 失败：' + String((e && e.message) || e) };
  } finally {
    if (attached) await dbgDetach(tab.id);
  }
  const probe = Array.from(v.replace(/\s+/g, '')).slice(0, 12).join('');
  let got = '';
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, args: [sels, probe],
      func: (sels, probe) => {
        const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const st = getComputedStyle(el);
          return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
        const roots = [document];
        const walk = (root) => {
          let els = [];
          try { els = root.querySelectorAll('*'); } catch (_) { return; }
          for (const e of els) if (e.shadowRoot) { roots.push(e.shadowRoot); walk(e.shadowRoot); }
        };
        walk(document);
        for (const s of sels) {
          let el = null;
          for (const root of roots) {
            try { el = Array.from(root.querySelectorAll(s)).find(vis) || null; } catch (_) { el = null; }
            if (el) break;
          }
          if (el) {
            const t = String(el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText || '')
              .replace(/\s+/g, ' ').trim();
            const flat = t.replace(/\s+/g, '');
            return { text: t.slice(0, 60), ok: !probe || flat.includes(probe) };
          }
        }
        return { text: '', ok: false };
      },
    });
    const res = r && r[0] && r[0].result;
    if (res && !res.ok) return { ok: false, error: 'fill_editor 内容未写入（页面：' + (res.text || '空') + '）' };
    got = (res && res.text) || '';
  } catch (e) {
    return { ok: false, error: 'fill_editor 回读校验失败：' + String((e && e.message) || e) };
  }
  return { ok: true, detail: { chars: v.length, preview: got.slice(0, 20) } };
}

// 等页面文字消失（如上传中的“上传中”、加载中的“加载中”），避免只靠 selector 猜状态。
async function waitTextGone(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  const texts = String((step.verify || {}).text || '').split('|').map((s) => s.trim()).filter(Boolean);
  const fails = String((step.fail_when || {}).text || '').split('|').map((s) => s.trim()).filter(Boolean);
  if (!texts.length) return { ok: false, error: 'verify.text required' };
  const to = Math.max(2000, Number((step.verify || {}).timeout_ms || 120000));
  const startedAt = Date.now();
  const deadline = startedAt + to;
  const graceMs = Math.max(0, Number((step.do && step.do.grace_ms != null) ? step.do.grace_ms : 2500));
  let seen = false;
  while (Date.now() < deadline) {
    try {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, args: [texts, fails],
        func: (texts, fails) => {
          const roots = [document];
          const walk = (root) => {
            let els = [];
            try { els = root.querySelectorAll('*'); } catch (_) { return; }
            for (const el of els) if (el.shadowRoot) { roots.push(el.shadowRoot); walk(el.shadowRoot); }
          };
          walk(document);
          let t = (document.body && document.body.innerText) || '';
          for (const root of roots) if (root !== document) t += ' ' + (root.innerText || root.textContent || '');
          return { present: texts.some((x) => t.includes(x)), fail: fails.some((x) => t.includes(x)), failHit: fails.find((x) => t.includes(x)) || '' };
        },
      });
      const res = r && r[0] && r[0].result;
      if (res && res.fail) return { ok: false, error: 'fail_when 命中：' + (res.failHit || fails.join('|')) };
      if (res && res.present) seen = true;
      if (res && !res.present && (seen || Date.now() >= startedAt + graceMs)) return { ok: true, detail: 'text gone' };
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 600));
  }
  return { ok: false, error: 'wait_text_gone 超时(' + to + 'ms): ' + texts.join('|') };
}

async function waitText(step) {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  return await verifyTab(tab.id, step);
}

// 按需注入执行器：不依赖 content script，扩展重载后无需刷新页面；穿透 shadow root。
async function execViaScripting(step) {
  if (step && step.do && step.do.action === 'perm_check') {
    const has = await new Promise((r) => chrome.permissions.contains(
      { permissions: ['cookies', 'debugger'] }, (v) => { void chrome.runtime.lastError; r(v); }));
    const all = await new Promise((r) => chrome.permissions.getAll((v) => { void chrome.runtime.lastError; r(v); }));
    return { ok: true, detail: { has, all } };
  }
  if (step && step.do && step.do.action === 'cookie_probe') {
    const q = async (f) => {
      try { return await cookiesViaApi(f); } catch (e) { return []; }
    };
    const one = (f) => new Promise((r) => chrome.cookies.get(f, (c) => {
      void chrome.runtime.lastError; r(c ? { name: c.name, domain: c.domain, storeId: c.storeId, partitioned: !!c.partitionKey } : null);
    }));
    const stores = await new Promise((r) => chrome.cookies.getAllCookieStores((s) => {
      void chrome.runtime.lastError; r((s || []).map((x) => ({ id: x.id, tabs: (x.tabIds || []).slice(0, 8) })));
    }));
    const url = 'https://editor.csdn.net/md?articleId=171256281';
    const allStore = await q({ url, storeId: '0' });
    const allNoStore = await q({ url });
    const domStore = await q({ domain: 'csdn.net', storeId: '0' });
    const out = {
      stores,
      all_with_store: { n: allStore.length, names: allStore.map((c) => c.name).slice(0, 30) },
      all_without_store: { n: allNoStore.length },
      domain_with_store: { n: domStore.length, names: domStore.map((c) => c.name).slice(0, 30) },
      get_user_name_editor: await one({ url, name: 'UserName' }),
      get_user_token_editor: await one({ url, name: 'UserToken' }),
      get_user_name_www: await one({ url: 'https://www.csdn.net/', name: 'UserName' })
    };
    return { ok: true, detail: out };
  }
  if (step && step.do && step.do.action === 'storage_state') {
    return dumpStorageState(step);
  }
  if (step && step.do && step.do.action === 'cookies_export') {
    return cookiesExportStep(step);
  }
  if (step && step.do && step.do.action === 'srvprice_session') {
    return srvpriceSessionStep(step);
  }
  if (step && step.do && step.do.action === 'cookies_import') {
    return cookiesImportStep(step);
  }
  if (step && step.do && step.do.action === 'cookies_clear') {
    return cookiesClearStep(step);
  }
  // 2026-12-03 诊断：拦截 fetch/XHR 记录接口 URL/方法（仅内存）。
  // 默认不记录请求体；body 可能含登录凭据/API key，必须显式 capture_bodies=true。
  if (step && step.do && step.do.action === 'net_start') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const captureBodies = step.do.capture_bodies === true;
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        world: 'MAIN',
        args: [captureBodies],
        func: (captureBodies) => {
          try {
            if (window.__srv_net_installed) return 'already';
            window.__srv_net_installed = true;
            window.__srv_net = [];
            const redact = (s) => String(s || '')
              .replace(/\b(sk-[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9._-]{10,}|AKID[A-Za-z0-9]{6,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|LTAI[A-Za-z0-9]{12,}|AKLT[A-Za-z0-9]{12,})\b/g, '[redacted]')
              .replace(/([?&](?:token|access_token|api_key|apikey|key|secret|signature|sig)=)[^&\s]+/gi, '$1[redacted]');
            const bodyOf = (b) => {
              if (!captureBodies || b === undefined || b === null) return '';
              return redact(typeof b === 'string' ? b : '[non-string]').slice(0, 2000);
            };
            const push = (o) => { try { window.__srv_net.push(o); if (window.__srv_net.length > 300) window.__srv_net.shift(); } catch (_) {} };
            const of = window.fetch;
            window.fetch = function (input, init) {
              try {
                const url = typeof input === 'string' ? input : ((input && input.url) || '');
                push({ kind: 'fetch', url: redact(url).slice(0, 1000), method: String((init && init.method) || 'GET'), body: bodyOf(init && init.body) });
              } catch (_) {}
              return of.apply(this, arguments);
            };
            const oo = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function (method, url) {
              try { this.__srv_u = String(url || ''); this.__srv_m = String(method || 'GET'); } catch (_) {}
              return oo.apply(this, arguments);
            };
            const os = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.send = function (body) {
              try { push({ kind: 'xhr', url: redact(this.__srv_u || '').slice(0, 1000), method: this.__srv_m || 'GET', body: bodyOf(body) }); } catch (_) {}
              return os.apply(this, arguments);
            };
            return 'installed';
          } catch (e) { return 'install_failed:' + String((e && e.message) || e); }
        }
      });
      const frames = (res || []).map((r) => r.result);
      const okAny = frames.some((x) => x === 'installed' || x === 'already');
      if (!okAny) return { ok: false, error: 'net_start failed: ' + frames.filter(Boolean).join(' | ') };
      return { ok: true, detail: { capture_bodies: captureBodies, frames } };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  if (step && step.do && step.do.action === 'net_dump') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const clear = step.do.clear !== false; // 默认读后清空，缩短敏感数据驻留
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        world: 'MAIN',
        args: [clear],
        func: (clear) => {
          const entries = (window.__srv_net || []).slice();
          if (clear && window.__srv_net) window.__srv_net.length = 0;
          return { url: location.href, installed: !!window.__srv_net_installed, entries };
        }
      });
      return { ok: true, detail: (res || []).map((r) => Object.assign({ frameId: r.frameId }, r.result || {})) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 只读诊断：把每个 frame（含微前端 iframe）的地址/标题/正文取回来
  if (step && step.do && step.do.action === 'frames_text') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    // 2026-12-03：可选 offset/limit，便于分页读取长列表（默认仍为前 20000 字符）
    const from = Math.max(0, Number(step.do.from) || 0);
    const limit = Math.max(1, Number(step.do.limit) || 20000);
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        args: [from, limit],
        func: (from, limit) => {
          let full = ((document.body && document.body.innerText) || '');
          // 2026-12-04：B站/小红书创作后台是 Web Components，正文在 shadow root 里，
          // body.innerText 可能为空。为空时再深走一层 shadow DOM（限制节点/长度，避免卡死）。
          if (!full) {
            const cap = Math.min(40000, Math.max(limit * 2, 4000));
            let out = '';
            const seen = new Set();
            // 只取文本节点并跳过 script/style，避免把内联 JS/CSS 当页面内容。
            const textOf = (root) => {
              let s = '';
              try {
                const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = tw.nextNode())) {
                  const p = n.parentElement;
                  if (p && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName)) continue;
                  s += ' ' + (n.nodeValue || '');
                  if (s.length >= cap) break;
                }
              } catch (_) {}
              return s;
            };
            const walk = (root) => {
              if (!root || out.length >= cap) return;
              out += textOf(root);
              let els = [];
              try { els = root.querySelectorAll ? root.querySelectorAll('*') : []; } catch (_) { els = []; }
              for (const el of els) {
                if (out.length >= cap) break;
                if (el.shadowRoot && !seen.has(el.shadowRoot)) {
                  seen.add(el.shadowRoot);
                  walk(el.shadowRoot);
                }
              }
            };
            walk(document.body || document.documentElement);
            full = out.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
          }
          return {
            url: location.href,
            title: document.title,
            total: full.length,
            text: full.slice(from, from + limit)
          };
        }
      });
      return { ok: true, detail: (res || []).map((r) => Object.assign({ frameId: r.frameId }, r.result || {})) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 只读诊断：把每个 frame 已加载的资源 URL 取回来（找内部 API）
  if (step && step.do && step.do.action === 'frames_perf') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        func: () => ({
          url: location.href,
          urls: performance.getEntriesByType('resource').map((e) => String(e.name || '').slice(0, 400))
        })
      });
      return { ok: true, detail: (res || []).map((r) => Object.assign({ frameId: r.frameId }, r.result || {})) };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 流程里的关闭动作：do = { action: 'close', tab_ids?: [...], match?: 'url片段' }
  if (step && step.do && step.do.action === 'close') {
    const ids = Array.isArray(step.do.tab_ids) ? step.do.tab_ids
      : (step.do.tab_id ? [step.do.tab_id] : (targetTabId ? [targetTabId] : []));
    const r = await closeTabs(ids);
    return r.closed.length
      ? { ok: true, detail: 'closed:' + r.closed.join(',') }
      : { ok: false, error: 'no tab to close' };
  }
  // 多标签登录入口：一个可见 Chrome 窗口里同时打开若干登录页（用于多账号登录）
  //   do = { action: 'open_urls', urls: [..], new_window: true }
  if (step && step.do && step.do.action === 'open_urls') {
    const raw = Array.isArray(step.do.urls) ? step.do.urls : (step.do.url ? [step.do.url] : []);
    const urls = raw.map(String).filter((u) => /^https?:\/\//i.test(u));
    if (!urls.length) return { ok: false, error: 'no urls' };
    try {
      if (step.do.new_window !== false) {
        const w = await chrome.windows.create({ url: urls, focused: true, type: 'normal' });
        return { ok: true, detail: { windowId: w && w.id, tabs: urls.length, urls } };
      }
      const tabs = [];
      for (const u of urls) {
        const t = await chrome.tabs.create({ url: u, active: tabs.length === 0 });
        tabs.push(t.id);
      }
      return { ok: true, detail: { tabs, urls } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // ★ 2026-11-20：按需在**新标签**打开厂商控制台（不打断用户当前页）。
  //   do = { action: 'open', url, new_tab: true }
  // ★ 2026-11-28：登录门/人工操作可指定 new_window:true，另开一个可见窗口
  //   （同一 Chrome/profile，登录态与 MCP 校验共享）。
  if (step && step.do && (step.do.action === 'open' || step.do.action === 'navigate') &&
      (step.do.new_window || (step.do.new_tab || step.new_tab))) {
    const url = step.do.url || step.entry || '';
    if (!url) return { ok: false, error: 'no url' };
    let t = null;
    let winId = null;
    if (step.do.new_window) {
      const w = await chrome.windows.create({ url, focused: true, type: 'normal' });
      winId = w && w.id;
      t = (w && w.tabs && w.tabs[0]) || null;
      if (!t) return { ok: false, error: 'window created without tab' };
    } else {
      t = await chrome.tabs.create({ url, active: true });
      // 让新标签真正可见：窗口被遮挡/最小化时 visibilityState=hidden，视频上传等媒体流程会卡住
      try {
        const win = t.windowId ? await chrome.windows.get(t.windowId) : null;
        if (win && win.state === 'minimized') await chrome.windows.update(t.windowId, { state: 'normal' });
        if (t.windowId) await chrome.windows.update(t.windowId, { focused: true });
      } catch (_) {}
    }
    targetTabId = t.id;
    // 声明了 login_wall（或显式 verify_on_open）时，新标签也要等 verify：
    // 否则开页即“成功”，登录墙根本不会被被发现（2026-11-24 CSDN 踩到）。
    if (step.login_wall || step.do.verify_on_open) {
      const v = await verifyTab(t.id, step);
      if (!v.ok) return v;
    }
    return { ok: true, detail: (winId ? 'new_window:' + winId + ' ' : '') +
      'new_tab:' + t.id + ' ' + url };
  }
  // 同一标签页内的 open/navigate：由扩展层跳转并等 verify，
  // 避免注入上下文在导航中被销毁导致下一步扑空（2026-11-21 E2E 踩到）。
  if (step && step.do && (step.do.action === 'open' || step.do.action === 'navigate')) {
    const url = step.do.url || step.entry || '';
    if (!url) return { ok: false, error: 'no url' };
    const tab = await pickVendorTab();
    if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
    const norm = (u) => String(u || '').replace(/\/+$/, '');
    if (norm(tab.url) === norm(url)) return { ok: true, detail: 'tab:' + tab.id + ' already_open' };
    await chrome.tabs.update(tab.id, { url });
    targetTabId = tab.id;
    // 先等 URL 到位：verify 文本可能在新旧页面都出现（如面包屑里的“用户管理”）
    const urlDeadline = Date.now() + Math.max(6000, Number((step.verify || {}).timeout_ms || 8000));
    let arrived = false;
    while (Date.now() < urlDeadline) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const t2 = await chrome.tabs.get(tab.id);
        if (t2 && t2.url && norm(t2.url).startsWith(norm(url))) { arrived = true; break; }
      } catch (_) { /* 标签页切换中 */ }
    }
    if (!arrived) return { ok: false, error: '导航未到达目标地址：' + url };
    const v = await verifyTab(tab.id, step);
    return v.ok ? { ok: true, detail: 'tab:' + tab.id + ' navigated' } : v;
  }
  if (step && step.do && step.do.action === 'dom_click') {
    const r = await domClick(step);
    if (!r.ok || !(step.verify && step.verify.text)) return r;
    // 点击可能触发导航：交给 verifyTab 等目标页出现
    const t = await pickVendorTab();
    return t ? verifyTab(t.id, step) : r;
  }
  if (step && step.do && step.do.action === 'pointer_click') return pointerClick(step);
  if (step && step.do && step.do.action === 'hover') return hoverText(step);
  if (step && step.do && step.do.action === 'dom_type') return domType(step);
  if (step && step.do && step.do.action === 'row_click') return rowClick(step);
  if (step && step.do && step.do.action === 'click_at') return clickAt(step);
  if (step && step.do && step.do.action === 'focus') return focusElement(step);
  if (step && step.do && step.do.action === 'activate') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      await chrome.tabs.update(t.id, { active: true });
      return { ok: true, detail: { tabId: t.id } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  if (step && step.do && step.do.action === 'focus_window') {
    const t = await pickVendorTab();
    if (!t || !t.windowId) return { ok: false, error: 'no vendor window' };
    try {
      await chrome.windows.update(t.windowId, { focused: true, state: 'normal' });
      return { ok: true, detail: { windowId: t.windowId } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 真正重载当前目标标签（open 同一 URL 会被 already_open 短路）
  if (step && step.do && step.do.action === 'reload_tab') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      await chrome.tabs.reload(t.id);
      return { ok: true, detail: { tabId: t.id } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 按坐标发完整按下序列（mousedown→mouseup→click），antd 等组件用 mousedown 打开下拉
  if (step && step.do && step.do.action === 'dom_press_at') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const x = Number(step.do.x);
    const y = Number(step.do.y);
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [x, y],
        func: (x, y) => {
          const el = document.elementFromPoint(x, y);
          if (!el) return null;
          for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            try {
              const Ev = (type.indexOf('pointer') === 0 && window.PointerEvent) ? PointerEvent : MouseEvent;
              el.dispatchEvent(new Ev(type, { bubbles: true, cancelable: true, view: window, button: 0 }));
            } catch (_) {}
          }
          return { tag: el.tagName, cls: String(el.className || '').slice(0, 60) };
        }
      });
      return res && res[0] ? { ok: !!res[0].result, detail: res[0].result } : { ok: false, error: 'no element' };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：列出可见下拉选项（ant-select / listbox）
  if (step && step.do && step.do.action === 'list_select_options') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const vis = (el) => {
            try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (_) { return false; }
          };
          const out = [];
          const opts = document.querySelectorAll('[role="option"],.ant-select-item-option,.el-select-dropdown__item,[class*="option"]');
          for (const el of opts) {
            if (!vis(el)) continue;
            const r = el.getBoundingClientRect();
            const t = String(el.innerText || el.textContent || '').trim().slice(0, 40);
            if (!t) continue;
            out.push({ text: t, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), cls: String(el.className || '').slice(0, 50) });
            if (out.length >= 30) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 兜底采集 4：按指定前缀采集（Mistral 的 mstrl_ 等）
  if (step && step.do && step.do.action === 'capture_prefix_key') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const prefix = String(step.do.prefix || '');
    if (!prefix) return { ok: false, error: 'no prefix' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [prefix, String(step.do.pick || '')],
        func: (prefix, pick) => {
          const ok = (v) => {
            v = String(v || '').trim();
            return v.indexOf(prefix) === 0 && v.length >= 20 && v.length <= 400 && !/\s/.test(v) &&
              /^[A-Za-z0-9._:+/=-]+$/.test(v);
          };
          const roots = [document];
          for (let i = 0; i < roots.length && roots.length < 50; i++) {
            let els = [];
            try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
            for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
          }
          const allIn = (sel) => {
            const out = [];
            for (const r of roots) { try { out.push(...r.querySelectorAll(sel)); } catch (_) {} }
            return out;
          };
          const cands = [];
          for (const el of allIn('input,textarea')) {
            const v = String(el.value || '').trim();
            if (ok(v)) cands.push(v);
          }
          try {
            const bt = String(document.body && document.body.innerText || '');
            for (const x of (bt.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) if (ok(x)) cands.push(x);
          } catch (_) {}
          for (const el of allIn('span,div,code,pre,p,strong,b,td,button,a,li')) {
            const txt = String(el.textContent || '');
            if (txt.length > 4000) continue;
            for (const x of (txt.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) if (ok(x)) cands.push(x);
          }
          const uniq = Array.from(new Set(cands));
          uniq.sort(String(pick) === 'short' ? (a, b) => a.length - b.length : (a, b) => b.length - a.length);
          return uniq[0] || '';
        }
      });
      const value = (res && res[0] && res[0].result) || '';
      if (!value) return { ok: false, error: 'no key with prefix ' + prefix };
      const { token, port } = await getConn();
      const j = await fetch(`http://127.0.0.1:${port}/vault-secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
        body: JSON.stringify({ value, url: t.url })
      }).then((r) => r.json());
      return { ok: !!j.ok, detail: { item: j.item, env: j.env, masked: j.masked, message: j.message || j.error || null } };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 兜底采集 3：全页扫描「key 形状」的瞬时文本（创建成功 toast / 一次性展示）
  if (step && step.do && step.do.action === 'capture_any_key_text') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const ok = (v) => {
            v = String(v || '').trim();
            if (!(v.length >= 20 && v.length <= 400)) return false;
            if (/\s/.test(v) || !/^[A-Za-z0-9._:+/=-]+$/.test(v)) return false;
            if (!/[A-Za-z]/.test(v)) return false;
            if (/^(sk|AIza|gsk_)/i.test(v)) return true;   // 明确前缀：允许纯字母 key
            if (!/[0-9]/.test(v)) return false;
            return !/^(proj|project|org|team|app)[-_]/i.test(v);
          };
          const vis = (el) => {
            try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (_) { return false; }
          };
          const cands = [];
          // 穿透 shadow root（有的组件把弹窗/key 放在 shadow DOM 里）
          const roots = [document];
          for (let i = 0; i < roots.length && roots.length < 50; i++) {
            let els = [];
            try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
            for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
          }
          const allIn = (sel) => {
            const out = [];
            for (const r of roots) { try { out.push(...r.querySelectorAll(sel)); } catch (_) {} }
            return out;
          };
          for (const el of allIn('input,textarea')) {
            const v = String(el.value || '').trim();
            if (ok(v)) cands.push(v);
          }
          for (const el of allIn('span,div,code,pre,p,strong,b,td,button,a,li,label,section,article')) {
            // 不要求可见/叶子：key 可能放在零尺寸的隐藏复制源里
            const txt = String(el.textContent || '');
            for (const t of (txt.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) {
              if (ok(t)) cands.push(t);
            }
          }
          // 整页文本兜底（含直接挂在 body 下的文本节点）
          try {
            const bodyText = String(document.body && document.body.innerText || '');
            for (const t of (bodyText.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) {
              if (ok(t)) cands.push(t);
            }
          } catch (_) {}
          const uniq = Array.from(new Set(cands));
          // 明确 key 前缀优先，避免被更长的区域/项目串抢走
          const strong = uniq.filter((v) => /^(sk|AIza|gsk_)/i.test(v));
          const pool = strong.length ? strong : uniq;
          pool.sort((a, b) => b.length - a.length);
          return pool[0] || '';
        }
      });
      const value = (res && res[0] && res[0].result) || '';
      if (!value) return { ok: false, error: 'no key-shaped text' };
      const { token, port } = await getConn();
      const j = await fetch(`http://127.0.0.1:${port}/vault-secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
        body: JSON.stringify({ value, url: t.url })
      }).then((r) => r.json());
      return { ok: !!j.ok, detail: { item: j.item, env: j.env, masked: j.masked, message: j.message || j.error || null } };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 抓「原始」key 返回给调用方（不回 mask）：仅供 free connect 一次性把领取到的 key 双写进 vault+tokenexchage。
  //   安全：原始 key 只在调用方进程内存短暂存在，写两处加密存储后立即清；不打印/不落盘。
  if (step && step.do && step.do.action === 'capture_key_raw') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const ok = (v) => {
            v = String(v || '').trim();
            if (!(v.length >= 20 && v.length <= 400)) return false;
            if (/\s/.test(v) || !/^[A-Za-z0-9._:+/=-]+$/.test(v)) return false;
            if (!/[A-Za-z]/.test(v)) return false;
            if (/^(sk|AIza|gsk_)/i.test(v)) return true;
            if (/^eyJ|^data:|^https?:/i.test(v) || v.indexOf('://') >= 0) return false;  // 排除 JWT/URL/data-URI
            if (!/[0-9]/.test(v)) return false;
            return !/^(proj|project|org|team|app)[-_]/i.test(v);
          };
          const cands = [];
          const roots = [document];
          for (let i = 0; i < roots.length && roots.length < 50; i++) {
            let els = [];
            try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
            for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
          }
          const allIn = (sel) => { const out = []; for (const r of roots) { try { out.push(...r.querySelectorAll(sel)); } catch (_) {} } return out; };
          for (const el of allIn('input,textarea')) { const v = String(el.value || '').trim(); if (ok(v)) cands.push(v); }
          for (const el of allIn('span,div,code,pre,p,strong,b,td,button,a,li,label,section,article')) {
            const txt = String(el.textContent || '');
            for (const tt of (txt.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) { if (ok(tt)) cands.push(tt); }
          }
          try {
            const bodyText = String(document.body && document.body.innerText || '');
            for (const tt of (bodyText.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) { if (ok(tt)) cands.push(tt); }
          } catch (_) {}
          const uniq = Array.from(new Set(cands));
          const strong = uniq.filter((v) => /^(sk|AIza|gsk_)/i.test(v));
          const pool = strong.length ? strong : uniq;
          pool.sort((a, b) => b.length - a.length);
          return pool[0] || '';
        }
      });
      const value = (res && res[0] && res[0].result) || '';
      if (!value) return { ok: false, error: 'no key-shaped text' };
      return { ok: true, detail: { value: value, url: t.url } };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：抓取页面上的邀请链接/邀请码（只读；输出在调用侧打码）
  if (step && step.do && step.do.action === 'extract_invite') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const out = { inputs: [], links: [] };
          const RE = /邀请|推广|链接|邀请码|referral|invite|affiliate|ref=/i;
          for (const el of document.querySelectorAll('input,textarea')) {
            const hint = [el.getAttribute('placeholder'), el.getAttribute('aria-label'),
              el.id, el.name, el.labels && el.labels.length ? el.labels[0].innerText : '']
              .map((x) => String(x || '')).join(' ');
            if (!RE.test(hint)) continue;
            const v = String(el.value || '').trim();
            if (v) out.inputs.push({ hint: hint.trim().slice(0, 50), value: v });
          }
          for (const a of document.querySelectorAll('a[href]')) {
            const href = String(a.href || '');
            if (!/invite|referral|affiliate|ref=|\/i\//i.test(href)) continue;
            out.links.push({ text: String(a.innerText || '').trim().slice(0, 40), href });
            if (out.links.length >= 20) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：列出页面上的邀请/推广/联盟入口链接
  if (step && step.do && step.do.action === 'list_links') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const kw = String(step.do.keyword || '邀请|推广|联盟|返佣|分销|affiliate|referral|partner|invite');
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [kw],
        func: (kw) => {
          const re = new RegExp(kw, 'i');
          const out = [];
          for (const a of document.querySelectorAll('a[href]')) {
            const text = String(a.innerText || a.textContent || '').trim().replace(/\s+/g, ' ');
            const href = String(a.href || '');
            if (!href || href.startsWith('javascript:')) continue;
            if (!re.test(text) && !re.test(href)) continue;
            out.push({ text: text.slice(0, 60), href });
            if (out.length >= 50) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：在已登录控制台里带 cookie 同源 fetch（只回状态和 JSON 字段名，不回值）
  if (step && step.do && step.do.action === 'console_fetch') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const paths = Array.isArray(step.do.paths) ? step.do.paths : [step.do.path];
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [paths],
        func: async (paths) => {
          const out = [];
          for (const p of paths) {
            const url = String(p).startsWith('http') ? String(p) : new URL(String(p), location.href).href;
            try {
              const r = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
              const text = await r.text();
              let top = null, dataKeys = null;
              try {
                const j = JSON.parse(text);
                top = Object.keys(j);
                if (j && typeof j.data === 'object' && j.data !== null && !Array.isArray(j.data)) dataKeys = Object.keys(j.data).slice(0, 30);
              } catch (_) {}
              out.push({ path: p, url, status: r.status, len: text.length, topKeys: top, dataKeys });
            } catch (e) {
              out.push({ path: p, url, status: 0, error: String((e && e.message) || e).slice(0, 100) });
            }
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：查看按钮是否 disabled
  if (step && step.do && step.do.action === 'button_state') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const want = String(step.do.text || '');
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [want],
        func: (w) => {
          const vis = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch (_) { return false; } };
          const out = [];
          for (const el of document.querySelectorAll('button,a,[role="button"]')) {
            const tx = String(el.innerText || el.textContent || '').trim();
            if (!tx.includes(w)) continue;
            const r = el.getBoundingClientRect();
            out.push({ text: tx.slice(0, 30), disabled: !!el.disabled, ariaDisabled: el.getAttribute('aria-disabled') || '',
              x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), vis: vis(el) });
            if (out.length >= 8) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：定位包含某个前缀的元素（不回传完整值，只报位置/来源）
  if (step && step.do && step.do.action === 'locate_prefix') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const prefix = String(step.do.prefix || '');
    if (!prefix) return { ok: false, error: 'no prefix' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [prefix],
        func: (prefix) => {
          const roots = [document];
          for (let i = 0; i < roots.length && roots.length < 50; i++) {
            let els = [];
            try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
            for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
          }
          const all = [];
          for (const r of roots) { try { all.push(...r.querySelectorAll('*')); } catch (_) {} }
          const out = [];
          for (const el of all) {
            let hit = null;
            try { if (String(el.textContent || '').includes(prefix)) hit = 'text'; } catch (_) {}
            try { if (!hit && /^(INPUT|TEXTAREA)$/.test(el.tagName) && String(el.value || '').includes(prefix)) hit = 'value'; } catch (_) {}
            if (!hit) {
              try {
                for (const a of Array.from(el.attributes || [])) {
                  if (String(a.value || '').includes(prefix)) { hit = 'attr:' + a.name; break; }
                }
              } catch (_) {}
            }
            if (!hit) continue;
            const r = el.getBoundingClientRect();
            let s = null; try { s = getComputedStyle(el); } catch (_) {}
            let toks = [];
            try {
              toks = (String(el.textContent || '').match(/[A-Za-z0-9._:+/=-]{12,400}/g) || [])
                .slice(0, 5).map((x) => x.slice(0, 4) + '…len' + x.length);
            } catch (_) {}
            out.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 60), hit,
              x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
              vis: s ? (s.visibility !== 'hidden' && s.display !== 'none') : true,
              childCount: el.children.length, toks });
            if (out.length >= 12) break;
          }
          const bodyHas = String(document.body && document.body.innerText || '').includes(prefix);
          return { bodyHas, out };
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：列出所有输入/可编辑控件（含隐藏的），用于定位自定义表单控件
  if (step && step.do && step.do.action === 'list_all_inputs') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const out = [];
          const els = document.querySelectorAll('input,textarea,[contenteditable=""],[contenteditable="true"],[role="textbox"],[role="combobox"]');
          for (const el of els) {
            const r = el.getBoundingClientRect();
            let s = null; try { s = getComputedStyle(el); } catch (_) {}
            out.push({ tag: el.tagName, type: el.getAttribute('type') || '', id: el.id || '', name: el.name || '',
              ph: el.getAttribute('placeholder') || '', cls: String(el.className || '').slice(0, 60),
              ce: el.getAttribute('contenteditable') || '', role: el.getAttribute('role') || '',
              w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), y: Math.round(r.top),
              vis: s ? (s.visibility !== 'hidden' && s.display !== 'none') : true,
              op: s ? s.opacity : '' });
            if (out.length >= 60) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 诊断：检查某个文字对应的控件结构（自定义输入/下拉）
  if (step && step.do && step.do.action === 'probe_input_like') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const needle = String(step.do.text || '');
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [needle],
        func: (n) => {
          const vis = (el) => {
            try { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; } catch (_) { return false; }
          };
          const roots = [document];
          for (let i = 0; i < roots.length && roots.length < 30; i++) {
            let els = [];
            try { els = Array.from(roots[i].querySelectorAll('*')); } catch (_) {}
            for (const el of els) { if (el.shadowRoot) roots.push(el.shadowRoot); }
          }
          const all = [];
          for (const r of roots) { try { all.push(...r.querySelectorAll('*')); } catch (_) {} }
          let host = null;
          for (const el of all) {
            if (!vis(el)) continue;
            const tx = String(el.innerText || el.textContent || el.getAttribute('placeholder') || '').trim();
            if (!tx.includes(n)) continue;
            if (!host || tx.length < String(host.innerText || '').length) host = el;
          }
          if (!host) return { found: false };
          const inputs = [];
          for (const el of all) {
            if (!/^(INPUT|TEXTAREA)$/.test(el.tagName)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (!host.contains(el) && el !== host) {
              const hr = host.getBoundingClientRect();
              if (!(r.left < hr.right && r.right > hr.left && r.top < hr.bottom && r.bottom > hr.top)) continue;
            }
            inputs.push({ tag: el.tagName, type: el.getAttribute('type') || '', id: el.id || '', name: el.name || '',
              placeholder: el.getAttribute('placeholder') || '', cls: String(el.className || '').slice(0, 60),
              contenteditable: el.getAttribute('contenteditable') || '' });
          }
          const hr = host.getBoundingClientRect();
          return { found: true, host: { tag: host.tagName, cls: String(host.className || '').slice(0, 60),
            contenteditable: host.getAttribute('contenteditable') || '', role: host.getAttribute('role') || '',
            x: Math.round(hr.left + hr.width / 2), y: Math.round(hr.top + hr.height / 2), w: Math.round(hr.width), h: Math.round(hr.height) }, inputs };
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  // 按文字找元素坐标（用于点击下拉/自定义控件）
  if (step && step.do && step.do.action === 'find_text_rect') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const needle = String(step.do.text || '');
    if (!needle) return { ok: false, error: 'no text' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [needle],
        func: (n) => {
          const vis = (el) => {
            try {
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
            } catch (_) { return false; }
          };
          let best = null;
          for (const el of document.querySelectorAll('span,div,label,p,a,button,input')) {
            if (!vis(el)) continue;
            const tx = String(el.innerText || el.textContent || el.getAttribute('placeholder') || '').trim();
            if (!tx.includes(n)) continue;
            const r = el.getBoundingClientRect();
            if (!best || r.width * r.height < best.area) {
              best = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), tag: el.tagName, cls: String(el.className || '').slice(0, 60), area: r.width * r.height };
            }
          }
          return best;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 在弹窗/抽屉内部按文字点击按钮（避免和页面顶部的同名按钮冲突）
  if (step && step.do && step.do.action === 'click_in_dialog') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const want = String(step.do.text || '');
    if (!want) return { ok: false, error: 'no text' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [want],
        func: (wanted) => {
          const vis = (el) => {
            try {
              const r = el.getBoundingClientRect();
              const s = getComputedStyle(el);
              return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
            } catch (_) { return false; }
          };
          const containers = Array.from(document.querySelectorAll('[role="dialog"],.el-dialog,.ant-modal,.modal,.dialog,.drawer'));
          for (const c of containers) {
            const list = Array.from(c.querySelectorAll('button,a,[role="button"]')).filter(vis);
            let best = list.find((el) => ((el.innerText || el.textContent || '').trim() === wanted)) ||
              list.find((el) => ((el.innerText || el.textContent || '').includes(wanted)));
            if (best) {
              try { best.click(); } catch (_) {}
              return { chosen: (best.innerText || '').trim().slice(0, 30) };
            }
          }
          return null;
        }
      });
      const r = res && res[0] && res[0].result;
      return r ? { ok: true, detail: r } : { ok: false, error: 'dialog button not found' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 兜底采集 2：从「新建成功」弹窗里的文本/输入框读取 key（非输入框展示的站点）
  if (step && step.do && step.do.action === 'capture_modal_key') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const ok = (v) => {
            v = String(v || '').trim();
            if (!(v.length >= 20 && v.length <= 400)) return false;
            if (/\s/.test(v) || !/^[A-Za-z0-9._:+/=-]+$/.test(v)) return false;
            if (!/[A-Za-z]/.test(v)) return false;
            if (/^(sk|AIza|gsk_)/i.test(v)) return true;   // 明确前缀：允许纯字母 key
            return /[0-9]/.test(v);
          };
          const KW = /(保存|复制|仅.{0,6}一次|创建成功|新建成功|new key|created|密钥|API Key)/i;
          const containers = Array.from(document.querySelectorAll('[role="dialog"],.el-dialog,.ant-modal,.modal,.dialog,.drawer'))
            .filter((c) => KW.test(String(c.innerText || '')));
          const roots = containers.length ? containers : [];
          const cands = [];
          for (const c of roots) {
            for (const el of c.querySelectorAll('input,textarea')) {
              const v = String(el.value || '').trim();
              if (ok(v)) cands.push(v);
            }
            // 从弹窗整段文本里抽 key 形状 token（key 可能被复制按钮等子元素包着）
            const allText = String(c.innerText || c.textContent || '');
            for (const t of (allText.match(/[A-Za-z0-9._:+/=-]{20,400}/g) || [])) {
              if (ok(t)) cands.push(t);
            }
            for (const el of c.querySelectorAll('div,span,code,pre,p,strong,b')) {
              if (el.children.length) continue;
              const v = String(el.textContent || '').trim();
              if (ok(v)) cands.push(v);
            }
          }
          const uniq = Array.from(new Set(cands));
          // 明确 key 前缀优先，避免被更长的区域/项目串抢走
          const strong = uniq.filter((v) => /^(sk|AIza|gsk_)/i.test(v));
          const pool = strong.length ? strong : uniq;
          pool.sort((a, b) => b.length - a.length);
          return pool[0] || '';
        }
      });
      const value = (res && res[0] && res[0].result) || '';
      if (!value) return { ok: false, error: '弹窗里没有找到像 key 的值' };
      const { token, port } = await getConn();
      const j = await fetch(`http://127.0.0.1:${port}/vault-secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
        body: JSON.stringify({ value, url: t.url })
      }).then((r) => r.json());
      return { ok: !!j.ok, detail: { item: j.item, env: j.env, masked: j.masked, message: j.message || j.error || null } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 兜底采集：从页面上「仅明文展示一次」的输入框读取 key，直接写本机 vault
  // （值经本地桥写 vault，不返回给调用方，只回打码结果）
  if (step && step.do && step.do.action === 'capture_input_key') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const cands = [];
          for (const el of document.querySelectorAll('input,textarea')) {
            const v = String(el.value || '').trim();
            if (v.length < 20 || v.length > 400) continue;
            if (/\s/.test(v)) continue;
            if (!/^[A-Za-z0-9._:+/=-]+$/.test(v)) continue;
            if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) continue;
            cands.push(v);
          }
          cands.sort((a, b) => b.length - a.length);
          return cands[0] || '';
        }
      });
      const value = (res && res[0] && res[0].result) || '';
      if (!value) return { ok: false, error: '页面上没有像 key 的输入值' };
      const { token, port } = await getConn();
      const j = await fetch(`http://127.0.0.1:${port}/vault-secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
        body: JSON.stringify({ value, url: t.url })
      }).then((r) => r.json());
      return { ok: !!j.ok, detail: { item: j.item, env: j.env, masked: j.masked, message: j.message || j.error || null } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 校准：对 key 行触发 hover，再找 hover 后才出现的复制图标
  if (step && step.do && step.do.action === 'hover_hex') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          let cell = null;
          for (const el of document.querySelectorAll('span,div,td,code,p')) {
            if (el.children.length) continue;
            if (/^[a-f0-9]{32}$/i.test((el.textContent || '').trim())) { cell = el; break; }
          }
          if (!cell) return { ok: false, error: 'no hex cell' };
          const fire = (el) => {
            for (const type of ['mouseover', 'mouseenter', 'mousemove']) {
              try { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window })); } catch (_) {}
            }
          };
          let n = cell;
          for (let i = 0; i < 6 && n; i++) { fire(n); n = n.parentElement; }
          await sleep(700);
          const out = [];
          for (const el of document.querySelectorAll('button,a,[role="button"],span,div,svg,i')) {
            const r = el.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) continue;
            let s = null;
            try { s = getComputedStyle(el); } catch (_) {}
            if (!s || s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) continue;
            const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '');
            const meta = (cls + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.id || '')).toLowerCase();
            const hasSvg = !!el.querySelector('svg');
            const clickable = s.cursor === 'pointer' || el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button';
            if (!(hasSvg || /copy|clipboard|复制/.test(meta))) continue;
            if (!clickable) continue;
            const text = (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 20);
            if (text.length > 20) continue;
            out.push({ tag: el.tagName, cls: cls.slice(0, 60), text,
              x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width), h: Math.round(r.height) });
            if (out.length >= 20) break;
          }
          return { icons: out };
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 校准：隐藏 Element UI 之类的 loading 遮罩，让点击能落到页面内容上
  if (step && step.do && step.do.action === 'hide_loading') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          let n = 0;
          for (const el of document.querySelectorAll('.el-loading-mask,.el-loading-spinner,[class*="loading-mask"],[class*="loading-spinner"]')) {
            try { el.style.display = 'none'; el.style.pointerEvents = 'none'; n++; } catch (_) {}
          }
          return n;
        }
      });
      return { ok: true, detail: { hidden: res && res[0] && res[0].result } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 诊断：检查 key 单元格的命中测试（不返回值）
  if (step && step.do && step.do.action === 'probe_cell') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          let cell = null;
          for (const el of document.querySelectorAll('span,div,td,code,p')) {
            if (el.children.length) continue;
            if (/^[a-f0-9]{32}$/i.test((el.textContent || '').trim())) { cell = el; break; }
          }
          if (!cell) return { ok: false, error: 'no hex cell' };
          const r = cell.getBoundingClientRect();
          const st = (el) => { try { return getComputedStyle(el); } catch (_) { return null; } };
          const kids = Array.from(cell.querySelectorAll('*')).slice(0, 25).map((k) => {
            const kr = k.getBoundingClientRect();
            const ks = st(k) || {};
            return { tag: k.tagName, cls: String(k.className || '').slice(0, 50),
              x: Math.round(kr.left), y: Math.round(kr.top), w: Math.round(kr.width), h: Math.round(kr.height),
              pe: ks.pointerEvents || '', op: ks.opacity || '', vis: ks.visibility || '' };
          });
          const pts = [[r.left + 4, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2], [r.right - 6, r.top + r.height / 2]].map(([x, y]) => {
            const h = document.elementFromPoint(x, y);
            const hs = h ? st(h) : null;
            return { x: Math.round(x), y: Math.round(y), tag: h && h.tagName,
              cls: h ? String(h.className || '').slice(0, 50) : '', pe: hs ? hs.pointerEvents : '' };
          });
          const cs = st(cell) || {};
          return { rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
            cellPE: cs.pointerEvents || '', cellOp: cs.opacity || '', dpr: devicePixelRatio,
            scrollY: window.scrollY, innerH: window.innerHeight, kids, pts };
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 校准：列出页面上 32 位十六进制文本单元格的坐标（不返回值）
  if (step && step.do && step.do.action === 'find_hex_cells') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          try { window.scrollTo(0, 0); } catch (_) {}
          const out = [];
          for (const el of document.querySelectorAll('span,div,td,code,p')) {
            if (el.children.length) continue;
            const s = (el.textContent || '').trim();
            if (!/^[a-f0-9]{32}$/i.test(s)) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 20 || r.height < 8) continue;
            out.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 60),
              x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width), h: Math.round(r.height) });
            if (out.length >= 20) break;
          }
          return { scrollY: window.scrollY, cells: out };
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 校准：列出可能的复制图标（含坐标），用于合成点击
  if (step && step.do && step.do.action === 'find_copy_icons') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => {
          const out = [];
          const all = document.querySelectorAll('button,a,[role="button"],span,div,svg,i');
          for (const el of all) {
            const r = el.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) continue;
            let s = null;
            try { s = getComputedStyle(el); } catch (_) {}
            if (s && (s.visibility === 'hidden' || s.display === 'none')) continue;
            const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || '');
            const aria = el.getAttribute('aria-label') || '';
            const title = el.getAttribute('title') || '';
            const id = el.id || '';
            const meta = (cls + ' ' + aria + ' ' + title + ' ' + id).toLowerCase();
            const hasSvg = !!el.querySelector('svg');
            const clickable = (s && s.cursor === 'pointer') || el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button';
            if (!(hasSvg || /copy|clipboard|复制/.test(meta))) continue;
            if (!clickable) continue;
            const text = (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 20);
            if (text.length > 20) continue;
            out.push({ tag: el.tagName, cls: cls.slice(0, 70), aria, title, id: id.slice(0, 40), text,
              x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
              w: Math.round(r.width), h: Math.round(r.height) });
            if (out.length >= 40) break;
          }
          return out;
        }
      });
      return { ok: true, detail: res && res[0] && res[0].result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 按坐标点击（elementFromPoint + click），配合 clipboard hook 捕获复制写入
  if (step && step.do && step.do.action === 'dom_click_at') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    const x = Number(step.do.x);
    const y = Number(step.do.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'bad x/y' };
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId: t.id }, args: [x, y],
        func: (x, y) => {
          const el = document.elementFromPoint(x, y);
          if (!el) return null;
          let target = el;
          for (let i = 0; i < 8 && target; i++) {
            const tag = target.tagName;
            const role = target.getAttribute && target.getAttribute('role');
            let cur = '';
            try { cur = getComputedStyle(target).cursor; } catch (_) {}
            if (tag === 'BUTTON' || tag === 'A' || role === 'button' || cur === 'pointer') break;
            target = target.parentElement;
          }
          const clickTarget = target || el;
          try { clickTarget.click(); } catch (_) {}
          return { tag: clickTarget.tagName, cls: String(clickTarget.className || '').slice(0, 80), text: String(clickTarget.innerText || '').trim().slice(0, 30) };
        }
      });
      return res && res[0] ? { ok: !!res[0].result, detail: res[0].result } : { ok: false, error: 'no element' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 诊断：检查 MAIN hook 与 keyguard 是否已注入当前标签
  if (step && step.do && step.do.action === 'hook_status') {
    const t = await pickVendorTab();
    if (!t || !t.id) return { ok: false, error: 'no vendor tab' };
    try {
      const main = await chrome.scripting.executeScript({
        target: { tabId: t.id }, world: 'MAIN',
        func: () => ({
          hook: !!window.__srvpriceClipHook,
          patched: !!(navigator.clipboard && navigator.clipboard.writeText && navigator.clipboard.writeText.__srvprice)
        })
      });
      const iso = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        func: () => ({ keyguard: !!window.__srvpriceKeyguard })
      });
      return { ok: true, detail: { url: t.url, main: main && main[0] && main[0].result, iso: iso && iso[0] && iso[0].result } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 诊断：列出所有窗口与活动标签（排查焦点/窗口问题）
  if (step && step.do && step.do.action === 'windows_info') {
    try {
      const wins = await chrome.windows.getAll({ populate: true });
      return {
        ok: true,
        detail: wins.map((w) => ({
          id: w.id, focused: w.focused, state: w.state,
          left: w.left, top: w.top, width: w.width, height: w.height,
          tabs: (w.tabs || []).map((t) => ({ id: t.id, active: t.active, url: String(t.url || '').slice(0, 90) }))
        }))
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  // 另开一个独立窗口（Muse 会抢回自己的窗口焦点时，用它隔离）
  if (step && step.do && step.do.action === 'new_window') {
    const url = step.do.url || '';
    if (!url) return { ok: false, error: 'no url' };
    try {
      const w = await chrome.windows.create({ url, focused: true, type: 'normal' });
      const t = w && w.tabs && w.tabs[0];
      if (t) targetTabId = t.id;
      return { ok: true, detail: { windowId: w && w.id, tabId: t && t.id } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
  if (step && step.do && step.do.action === 'real_click') return realClick(step);
  if (step && step.do && step.do.action === 'real_type') return realType(step);
  if (step && step.do && step.do.action === 'press_key') return pressKey(step);
  if (step && step.do && step.do.action === 'fill_by_placeholder') return fillByPlaceholder(step);
  if (step && step.do && step.do.action === 'type_at') return typeAt(step);
  if (step && step.do && step.do.action === 'upload_local') return uploadLocal(step);
  if (step && step.do && (step.do.action === 'wait_selector' || step.do.action === 'wait_selector_gone')) return waitSelector(step);
  if (step && step.do && step.do.action === 'wait_text') return waitText(step);
  if (step && step.do && step.do.action === 'wait_text_gone') return waitTextGone(step);
  if (step && step.do && step.do.action === 'click_selector_at') return clickSelectorAt(step);
  if (step && step.do && step.do.action === 'engage_like') return engageLike(step);
  if (step && step.do && step.do.action === 'engage_comment') return engageComment(step);
  if (step && step.do && step.do.action === 'engage_reply') return engageReply(step);
  if (step && step.do && step.do.action === 'engage_scrape_comments') return engageScrapeComments(step);
  if (step && step.do && step.do.action === 'engage_discover') return engageDiscover(step);
  if (step && step.do && step.do.action === 'fill_tags') return fillTags(step);
  if (step && step.do && step.do.action === 'fill_editor') return fillEditor(step);
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  // 点击可能打开新标签页（如简书「编辑文章」→ /writer 编辑器）：记录点击前的标签集合，
  // 点击后若出现新标签页就把 targetTabId 切过去，后续 flow 步骤才会作用在新页面。
  const tabsBeforeClick = (step && step.do && step.do.action === 'click')
    ? (await chrome.tabs.query({})).map((t) => t.id) : null;
  try {
    // 注入带超时：点击触发整页跳转时 executeScript 的 promise 可能永远不 settle
    const results = await Promise.race([
      chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [step],
      func: async (step) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const roots = () => {
          const out = [document];
          const walk = (root) => {
            let els = [];
            try { els = root.querySelectorAll('*'); } catch (_) { return; }
            for (const el of els) {
              if (el.shadowRoot) { out.push(el.shadowRoot); walk(el.shadowRoot); }
            }
          };
          walk(document);
          return out;
        };
        const all = (sel) => {
          const o = [];
          for (const r of roots()) {
            try { o.push(...r.querySelectorAll(sel)); } catch (_) {}
          }
          return o;
        };
        const vis = (el) => {
          try {
            const b = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return b.width > 0 && b.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const txt = (el) => ((el.innerText || el.textContent || '') + '').trim();
        const bodyText = () => {
          let t = document.body ? (document.body.innerText || '') : '';
          for (const r of roots()) if (r !== document) t += ' ' + (r.textContent || '');
          return t;
        };
        const matchText = (pat) => {
          const ps = String(pat || '').split('|').map((s) => s.trim()).filter(Boolean);
          const t = bodyText();
          return ps.some((p) => t.includes(p));
        };
        const findEl = (m) => {
          if (!m) return null;
          const want = String(m.text || m.label || m.name || '').split('|').map((s) => s.trim()).filter(Boolean);
          const role = m.role ? String(m.role).toLowerCase() : '';
          const clsWant = m.cls ? String(m.cls).toLowerCase() : '';
          const cands = all('button,a,[role="button"],[role="radio"],input[type="button"],input[type="submit"],label,li,td,th,span,div').filter(vis);
          let best = null;
          for (const el of cands) {
            if (clsWant && !String(el.className || '').toLowerCase().includes(clsWant)) continue;
            const aria = String(el.getAttribute('aria-label') || el.getAttribute('title') || '');
            const label = String(el.value || '') + ' ' + aria + ' ' + txt(el);
            if (role) {
              const r = String(el.getAttribute('role') || '').toLowerCase() ||
                (el.tagName === 'BUTTON' ? 'button' : (el.tagName === 'A' ? 'link' : ''));
              // 指定了 role 时，没有匹配 role 的元素要跳过（之前空 role 被放过，会点到外层 DIV）
              if (r !== role) continue;
            }
            for (const w of want) {
              if (label.trim() === w) return el;
              if (label.includes(w)) {
                // 取“文本最短”的匹配，避免兜底选到最外层容器（pageWrapper 文本包含一切）
                if (!best || txt(el).length < txt(best).length) best = el;
              }
            }
          }
          return best;
        };
        const findInput = (f) => {
          const m = f.match || {};
          // 0) 按旁边的字段名找：先定位文字，再在同一表单项容器里找输入框
          if (m.near_text) {
            const a = findEl({ text: m.near_text });
            if (a) {
              // 1) 同一行内的输入框（表单行/表格行）
              const row = a.closest && (a.closest('tr') || a.closest('.app-cam-form__item'));
              if (row) {
                const inp = row.querySelector('input:not([type="checkbox"]):not([type="radio"]),textarea');
                if (inp) return inp;
              }
              // 2) 表头 → 下一行同列
              const th = a.closest && a.closest('th');
              if (th) {
                const ths = Array.from(th.parentElement.children);
                const idx = ths.indexOf(th);
                const table = th.closest('table');
                const firstRow = table && table.querySelector('tbody tr');
                if (firstRow && firstRow.children[idx]) {
                  const inp = firstRow.children[idx].querySelector('input,textarea');
                  if (inp) return inp;
                }
              }
              // 3) 只在字段元素自身/父级内找，避免爬到页头全局搜索
              let node = a;
              for (let i = 0; i < 2 && node; i++) {
                const inp = node.querySelector &&
                  node.querySelector('input:not([type="checkbox"]):not([type="radio"]),textarea');
                if (inp) return inp;
                node = node.parentElement;
              }
              // 4) 文档顺序上最近的下一个输入框（div 表格兜底）
              const allIns = all('input:not([type="checkbox"]):not([type="radio"]),textarea').filter(vis);
              for (const inp of allIns) {
                try {
                  if (a.compareDocumentPosition(inp) & Node.DOCUMENT_POSITION_FOLLOWING) return inp;
                } catch (_) {}
              }
            }
          }
          // 1) 显式 id/name 子串提示（云控制台表单常无 label，但有稳定 id）
          if (m.id_hint) {
            const h = String(m.id_hint).toLowerCase();
            for (const el of all('input,textarea,select')) {
              if (String(el.id || '').toLowerCase().includes(h) ||
                  String(el.name || '').toLowerCase().includes(h)) return el;
            }
          }
          // 2) placeholder / aria / name / label 文本
          const want = String(m.label || m.text || m.name || '').toLowerCase();
          for (const el of all('input,textarea,select').filter(vis)) {
            const hay = [el.getAttribute('placeholder'), el.getAttribute('aria-label'),
              el.getAttribute('name'), el.id,
              el.labels && el.labels.length ? el.labels[0].innerText : '']
              .map((x) => String(x || '').toLowerCase()).join(' ');
            if (want && hay.includes(want)) return el;
          }
          return null;
        };
        // 导航后表单渲染有延迟：等输入框出现再填；多字段共用同一个截止时间
        const waitInput = async (f, deadline) => {
          const dl = deadline || (Date.now() + 8000);
          let el = findInput(f);
          while (!el && Date.now() < dl) { await sleep(300); el = findInput(f); }
          return el;
        };
        const setVal = (el, v) => {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const s = Object.getOwnPropertyDescriptor(proto, 'value');
          if (s && s.set) s.set.call(el, v); else el.value = v;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        };
        const sens = (el) => {
          if (!el) return false;
          if (String(el.type || '').toLowerCase() === 'password') return true;
          return /(secret|password|passwd|verify|captcha|otp|sms|验证码|密钥|密码)/i.test(
            String(el.name || '') + ' ' + String(el.id || '') + ' ' + String(el.getAttribute('placeholder') || ''));
        };
        const evalVerify = async () => {
          const v = step.verify || {};
          const f = step.fail_when || {};
          const to = Math.max(500, Number(v.timeout_ms || 8000));
          const t0 = Date.now();
          while (Date.now() - t0 < to) {
            if (f.text && matchText(f.text)) return { ok: false, error: 'fail_when 命中：' + f.text };
            if (!v.text || matchText(v.text)) return { ok: true, detail: 'verified' };
            await sleep(400);
          }
          return { ok: false, error: 'verify 未命中：' + (v.text || '') };
        };

        const d = (step && step.do) || {};
        const a = d.action;
        if (a === 'open' || a === 'navigate') {
          const url = d.url || step.entry || '';
          if (!url) return { ok: false, error: 'no url' };
          // 已在目标页就不要重载：重载会让下一步的注入上下文被销毁（2026-11-21 E2E 踩到）
          const norm = (u) => String(u).replace(/\/+$/, '');
          try {
            if (norm(location.href.split('#')[0]) === norm(url.split('#')[0])) {
              return { ok: true, detail: 'already_open' };
            }
          } catch (_) {}
          location.href = url;
          return { ok: true, detail: 'navigating' };
        }
        if (a === 'click') {
          // 导航后页面往往还没渲染完：等元素出现，而不是一次扑空就报错
          let el = findEl(d.match);
          // 两段式发布：点“最后一个”同名按钮（发布设置面板里的那个）
          if (d.match && d.match.last && d.match.text) {
            const wants = String(d.match.text).split('|').map((s) => s.trim()).filter(Boolean);
            const cands = Array.from(document.querySelectorAll('button,a,[role="button"],span,div'))
              .filter((e) => vis(e) && wants.some((w) => txt(e) === w));
            if (cands.length) el = cands[cands.length - 1];
          }
          const findDeadline = Date.now() + Math.max(3000, Number(d.find_timeout_ms || 8000));
          while (!el && Date.now() < findDeadline) {
            await sleep(300);
            el = findEl(d.match);
          }
          // 指定行：在包含 row_text 的那一行里找目标元素（如某用户行的“添加授权”）
          if (d.match && d.match.row_text) {
            const rowAnchor = findEl({ text: d.match.row_text });
            let row = rowAnchor;
            for (let i = 0; i < 6 && row; i++) {
              if (row.tagName === 'TR' || /row|item/i.test(String(row.className || ''))) break;
              row = row.parentElement;
            }
            if (row) {
              const t = String(d.match.text || '');
              const hit = Array.from(row.querySelectorAll('button,a,span,div'))
                .find((e) => txt(e).includes(t) && vis(e));
              if (hit) el = hit;
            }
          }
          if (!el) return { ok: false, error: 'element not found' };
          // 卡片式选项：点击外层容器而不是里面的 STRONG/SPAN 文字
          if (d.match && d.match.container && el.closest) {
            el = el.closest('div.item,label,li,[role="radio"],[role="option"]') ||
              (el.parentElement && el.parentElement.parentElement) || el;
          }
          const beforeUrl = location.href;
          if (d.match && (d.match.container || d.match.native)) {
            // 卡片/单选组常监听 mousedown/mouseup，单纯 .click() 不一定触发
            try {
              const r = el.getBoundingClientRect();
              const opts = {
                bubbles: true, cancelable: true, view: window,
                clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
              };
              el.dispatchEvent(new MouseEvent('mousedown', opts));
              el.dispatchEvent(new MouseEvent('mouseup', opts));
              el.dispatchEvent(new MouseEvent('click', opts));
            } catch (_) {
              el.click();
            }
          } else {
            el.click();
          }
          // 导航类点击：URL 变了就立即返回（页面切换会销毁注入上下文，不能等 verify）
          for (let i = 0; i < 10; i++) {
            await sleep(300);
            if (location.href !== beforeUrl) return { ok: true, detail: 'navigated' };
          }
          return evalVerify();
        }
        if (a === 'fill_form') {
          const done = [];
          const fieldDeadline = Date.now() + 10000; // 多字段共用总预算，避免叠加超时
          for (const f of d.fields || []) {
            if (f.action === 'check') {
              // 先按文字点（arco 等组件把 checkbox 藏在 label 里，input 本身不可见）
              const t = f.match && (f.match.text || f.match.label);
              const target = t ? findEl({ text: t }) : null;
              if (target) {
                // 幂等：先看关联的 checkbox 是否已勾选，避免点两次反选
                const cb = (target.querySelector && target.querySelector('input[type="checkbox"]')) ||
                  (target.control && target.control.type === 'checkbox' ? target.control : null);
                if (cb) {
                  if (!cb.checked) target.click();
                } else {
                  target.click();
                }
                done.push('check:' + t);
                await sleep(150);
                continue;
              }
              const elc = await waitInput(f, fieldDeadline);
              if (!elc) return { ok: false, error: 'checkbox not found: ' + JSON.stringify(f.match || {}) };
              if (!elc.checked) elc.click();
              done.push('check');
              continue;
            }
            const el = await waitInput(f, fieldDeadline);
            if (!el) return { ok: false, error: 'input not found: ' + JSON.stringify(f.match || {}) };
            if (sens(el)) return { ok: false, error: 'refuse to fill sensitive input' };
            setVal(el, String(f.value || ''));
            done.push('fill');
          }
          const v = await evalVerify();
          return v.ok ? { ok: true, detail: done } : v;
        }
        if (a === 'list_cards') {
          // 2026-12-03：按选择器列卡片文本（模型广场/价目表共用），返回可视文本而非 HTML
          const sel = String(d.selector || '');
          if (!sel) return { ok: false, error: 'no selector' };
          const out = [];
          for (const el of all(sel)) {
            if (!vis(el)) continue;
            const t = txt(el).replace(/\s+/g, ' ');
            if (!t) continue;
            out.push({ cls: String(el.className || '').slice(0, 120), text: t.slice(0, Number(d.text_limit || 300)) });
            if (out.length >= Number(d.max || 200)) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'dom_dump') {
          // 校准用：按选择器列出可见元素的标签/类名/placeholder/value/文本
          const sel = String(d.selector || 'body');
          const rows = [];
          const scan = (root) => {
            try {
              root.querySelectorAll(sel).forEach((el) => {
                if (!vis(el) && !d.include_hidden) return;
                rows.push({
                  tag: el.tagName,
                  cls: String(el.className || '').slice(0, 90),
                  ph: String((el.getAttribute && el.getAttribute('placeholder')) || ''),
                  value: String(el.value || '').slice(0, 60),
                  text: txt(el).slice(0, 90),
                  id: String(el.id || ''),
                  name: String((el.getAttribute && el.getAttribute('name')) || ''),
                  accept: String((el.getAttribute && el.getAttribute('accept')) || ''),
                  src: String((el.getAttribute && el.getAttribute('src')) || '').slice(0, 120)
                });
              });
            } catch (_) {}
          };
          scan(document);
          for (const r of roots()) if (r !== document) scan(r);
          return { ok: true, detail: rows.slice(0, Number(d.max || 40)) };
        }
        if (a === 'dom_click_contains') {
          // 按可见文字“包含”点击（模型勾选项常带额度后缀，精确 text 匹配不到）
          const want = String(d.text || '').toLowerCase();
          if (!want) return { ok: false, error: 'no text' };
          const cands = all('button,a,label,[role="button"],[role="checkbox"],[role="radio"],div,span')
            .filter(vis)
            .filter((el) => txt(el).toLowerCase().includes(want))
            .map((el) => { const r = el.getBoundingClientRect(); return { el, area: r.width * r.height }; })
            .sort((x, y) => x.area - y.area);
          if (!cands.length) return { ok: false, error: 'not found contains: ' + want };
          cands[0].el.click();
          return { ok: true, detail: { clicked: true, text: txt(cands[0].el).slice(0, 100) } };
        }
        if (a === 'list_choice_labels') {
          // 列出可见的勾选/单选模型标签
          const out = [];
          const seen = new Set();
          for (const el of all('label,[role="checkbox"],[role="radio"],input[type="checkbox"],input[type="radio"]')) {
            if (!vis(el)) continue;
            const t = txt(el) || (el.labels && el.labels[0] ? txt(el.labels[0]) : '');
            if (!t) continue;
            const k = t.toLowerCase();
            if (seen.has(k)) continue;
            seen.add(k);
            out.push(t.slice(0, 160));
            if (out.length >= 200) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'list_model_cards') {
          // 优先取领取弹窗里的模型名；没有则退回“赠 X 万 tokens”文本
          const names = [];
          const seen = new Set();
          for (const el of all('.user-activity-modal-name,[class*="activity-modal-name"]')) {
            if (!vis(el)) continue;
            const t = txt(el).replace(/\s+/g, ' ');
            if (!t || seen.has(t.toLowerCase())) continue;
            seen.add(t.toLowerCase());
            names.push(t.slice(0, 120));
            if (names.length >= 100) break;
          }
          if (names.length) return { ok: true, detail: names };
          const out = [];
          for (const el of all('div,label,li')) {
            if (!vis(el)) continue;
            const t = txt(el).replace(/\s+/g, ' ');
            if (!/赠\s*\d+\s*万\s*tokens/i.test(t) || t.length > 220) continue;
            const key = t.slice(0, 160);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(t.slice(0, 220));
            if (out.length >= 100) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'fill_title') {
          // 通用标题填充：CSDN 新版标题是展示 div，点开后才是 input
          const v = String(d.value || '');
          const disp = document.querySelector('div.article-bar__title-display');
          if (disp && vis(disp)) { disp.click(); await sleep(400); }
          const sels = d.selector ? String(d.selector).split('|').map((s) => s.trim()).filter(Boolean) : ["input[placeholder*='标题']", 'input.article-bar__title',
            '.article-bar__title', "textarea[placeholder*='标题']"];
          let el = null;
          const dl = Date.now() + 8000;
          while (!el && Date.now() < dl) {
            for (const s of sels) {
              const c = all(s).filter(vis)[0];
              if (c && c.tagName !== 'DIV') { el = c; break; }
            }
            if (!el) {
              el = all('input,textarea').filter(vis)
                .find((x) => /标题/.test(String(x.getAttribute('placeholder') || '')));
            }
            if (!el) await sleep(300);
          }
          if (!el) return { ok: false, error: 'title input not found' };
          el.focus();
          setVal(el, v);
          try { el.blur(); } catch (_) {}
          const vt = await evalVerify();
          return vt.ok ? { ok: true, detail: 'title:' + v.length } : vt;
        }
        if (a === 'fill_body') {
          // 正文填充：CodeMirror 隐藏 textarea → contenteditable（CSDN pre[contenteditable]）
          const v = String(d.value || '');
          let ceSel = null;
          if (d.selector) {
            for (const s of String(d.selector).split('|').map((x) => x.trim()).filter(Boolean)) {
              let c = null;
              try { c = all(s).filter(vis)[0] || null; } catch (_) { c = null; }
              if (!c) continue;
              if (c.tagName === 'TEXTAREA' || c.tagName === 'INPUT') {
                c.focus(); setVal(c, v); try { c.blur(); } catch (_) {}
                const vt2 = await evalVerify();
                return vt2.ok ? { ok: true, detail: 'input:' + v.length } : vt2;
              }
              if (c.isContentEditable) { ceSel = c; break; }
            }
          }
          const ta = ceSel ? null : document.querySelector('textarea#editor, .CodeMirror textarea');
          if (ta) {
            setVal(ta, v);
            const vt = await evalVerify();
            return vt.ok ? { ok: true, detail: 'textarea:' + v.length } : vt;
          }
          let ce = ceSel || document.querySelector(
            "pre[contenteditable='true'], .editor__inner, div[contenteditable='true']");
          if (!ce) {
            for (const r of roots()) {
              try {
                const c = r.querySelector && r.querySelector("[contenteditable='true']");
                if (c && vis(c)) { ce = c; break; }
              } catch (_) {}
            }
          }
          if (!ce) return { ok: false, error: 'editor body not found' };
          const lineCount = v.split('\n').length;
          const nl = (t) => (String(t).match(/\n/g) || []).length;
          const clear = () => {
            ce.focus();
            try {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(ce);
              sel.removeAllRanges();
              sel.addRange(range);
            } catch (_) {}
            try { document.execCommand('delete', false, null); } catch (_) {}
          };
          clear();
          // 1) 合成 paste 事件：CodeMirror 6 走自己的 paste 处理，换行最可靠
          let mode = '';
          try {
            const dt = new DataTransfer();
            dt.setData('text/plain', v);
            ce.dispatchEvent(new ClipboardEvent('paste', {
              bubbles: true, cancelable: true, clipboardData: dt
            }));
            await sleep(600);
            if (nl(ce.innerText) >= Math.max(1, lineCount - 2)) mode = 'paste';
          } catch (_) {}
          // 2) 逐行输入 + 合成 Enter（paste 被编辑器忽略时）
          if (!mode) {
            clear();
            const lines = v.split('\n');
            for (let i = 0; i < lines.length; i++) {
              if (lines[i]) {
                try { document.execCommand('insertText', false, lines[i]); } catch (_) {}
              }
              if (i < lines.length - 1) {
                const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
                ce.dispatchEvent(new KeyboardEvent('keydown', enter));
                ce.dispatchEvent(new KeyboardEvent('keypress', enter));
                ce.dispatchEvent(new KeyboardEvent('keyup', enter));
                await sleep(25);
              }
            }
            await sleep(400);
            mode = 'lines(' + nl(ce.innerText) + '/' + (lineCount - 1) + ')';
          }
          // 3) 最后兜底：直接写 textContent
          if (nl(ce.innerText) < Math.max(1, lineCount - 2)) {
            ce.textContent = v;
            ce.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: v }));
            mode = 'textContent';
          }
          ce.dispatchEvent(new Event('input', { bubbles: true }));
          await sleep(800);
          const vt = await evalVerify();
          return vt.ok ? { ok: true, detail: mode + ':' + v.length } : vt;
        }
        if (a === 'publish_modal') {
          // CSDN 两段发布：工具栏「发布文章」→ 设置面板里再点红色「发布文章」
          const clickExact = (root, want) => {
            const cands = Array.from((root || document).querySelectorAll('button,a,[role="button"],span,div'))
              .filter((e) => vis(e) && txt(e) === want);
            if (!cands.length) return false;
            cands[cands.length - 1].click();
            return true;
          };
          if (!clickExact(document, '发布文章')) return { ok: false, error: '发布文章 not found' };
          await sleep(2500);
          const dialogs = Array.from(document.querySelectorAll(
            '[role="dialog"], .el-dialog, .ant-modal, .modal')).filter(vis);
          if (!dialogs.length) return { ok: true, detail: 'no modal（可能已直接发布）' };
          const dlg = dialogs[dialogs.length - 1];
          if (clickExact(dlg, '发布文章')) {
            await sleep(1200);
            return { ok: true, detail: 'modal publish clicked' };
          }
          return { ok: false, error: 'modal 发布文章 not found' };
        }
        if (a === 'attach_policy') {
          const name = String(d.select || d.search || '');
          const visibleInputs = all('input').filter(vis);
          const ph = (el) => String(el.getAttribute('placeholder') || '') + String(el.getAttribute('aria-label') || '');
          // 优先级：策略专用搜索 > 含“策略” > 通用搜索（避免打到页头全局搜索）
          const box = visibleInputs.find((el) => /策略.*名称|权限策略|策略名|策略描述/.test(ph(el))) ||
            visibleInputs.find((el) => /策略/.test(ph(el))) ||
            visibleInputs.find((el) => /搜索策略|search/i.test(ph(el))) ||
            visibleInputs.find((el) => /搜索|search/i.test(ph(el)));
          if (box) {
            box.focus();
            setVal(box, String(d.search || ''));
            const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
            box.dispatchEvent(new KeyboardEvent('keydown', enter));
            box.dispatchEvent(new KeyboardEvent('keypress', enter));
            box.dispatchEvent(new KeyboardEvent('keyup', enter));
            await sleep(2200);
          }
          // 在结果里找包含策略名的最小元素（排除输入框），再点它所在行/勾选框
          let best = null;
          for (const el of all('span,td,div,label,li').filter(vis)) {
            const t = txt(el);
            if (!t.includes(name)) continue;
            if (!best || t.length < txt(best).length) best = el;
          }
          if (!best) return { ok: false, error: 'policy not found: ' + name };
          const row = best.closest('tr') || best.closest('[role="row"]') || best;
          let clicked = false;
          const cb = row.querySelector && row.querySelector('input[type="checkbox"]');
          if (cb) {
            const lab = cb.closest('label') || (cb.labels && cb.labels[0]);
            if (lab) { lab.click(); clicked = true; }
            else if (!cb.checked) { cb.click(); clicked = true; }
            else clicked = true;
          }
          if (!clicked) { row.click(); clicked = true; }
          await sleep(400);
          return evalVerify();
        }
        if (a === 'read_fields') {
          const res = [];
          for (const name of d.fields || []) {
            const el = findInput({ match: { label: name } });
            res.push({ name, present: !!el, sensitive: sens(el) });
          }
          return { ok: true, detail: res };
        }
        if (a === 'wait') {
          await sleep(Number(d.ms || 1000));
          return { ok: true, detail: 'waited' };
        }
        if (a === 'scroll') {
          const y = Number(d.y || 400);
          window.scrollBy(0, y);
          // 云控制台多是内部滚动容器，window 滚不动
          let n = 0;
          for (const el of all('div,main,section')) {
            try {
              const st = getComputedStyle(el);
              if (el.scrollHeight > el.clientHeight + 40 && /(auto|scroll)/.test(st.overflowY)) {
                el.scrollBy(0, y);
                if (++n >= 6) break;
              }
            } catch (_) {}
          }
          return { ok: true, detail: { scrolled: y, containers: n } };
        }
        if (a === 'report') {
          return { ok: true, detail: { url: location.href, title: document.title, step_id: step.step_id || '' } };
        }
        if (a === 'click_in') {
          // 在指定容器内按文字点击（多个弹窗叠加时，精确定位某个弹窗里的「确认」）
          const contSel = String(d.container || '');
          const want = String(d.text || '');
          let conts = [];
          try { conts = all(contSel).filter(vis); } catch (_) {}
          for (const c of conts) {
            const cands = Array.from(c.querySelectorAll('button,a,span,div,li'))
              .filter((e) => vis(e) && txt(e) === want);
            if (cands.length) {
              const el = d.last ? cands[cands.length - 1] : cands[0];
              el.click();
              return { ok: true, detail: 'clicked [' + want + '] in ' + contSel };
            }
          }
          return { ok: false, error: 'not found: ' + want + ' in ' + contSel };
        }
        if (a === 'set_file_input') {
          // 给隐藏的 <input type=file> 塞 File 并触发 change（不需要原生文件选择器）
          const sel = String(d.selector || 'input[type=file]');
          let inputs = [];
          try { inputs = all(sel); } catch (_) { inputs = []; }
          if (!inputs.length) return { ok: false, error: 'no file input: ' + sel };
          const inp = d.last ? inputs[inputs.length - 1] : inputs[0];
          const fu = String(d.file_url || '');
          if (!/^https?:\/\//i.test(fu)) return { ok: false, error: 'file_url must be http(s)' };
          try {
            const ir = await fetch(fu, { credentials: 'omit' });
            if (!ir.ok) return { ok: false, error: 'file fetch HTTP ' + ir.status };
            const blob = await ir.blob();
            if (blob.size > 10 * 1024 * 1024) return { ok: false, error: 'file too large' };
            const file = new File([blob], String(d.filename || 'cover.jpg'),
              { type: String(d.content_type || 'image/jpeg') });
            const dt = new DataTransfer();
            dt.items.add(file);
            inp.files = dt.files;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, detail: 'set:' + blob.size };
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) };
          }
        }
        if (a === 'drop_file') {
          // 模拟拖拽文件到 drop 区域（DataTransfer + File，触发编辑器自己的上传逻辑）
          const sel = String(d.selector || '');
          let els = [];
          try { els = all(sel).filter(vis); } catch (_) { els = []; }
          if (!els.length) return { ok: false, error: 'drop target not found: ' + sel };
          const fu = String(d.file_url || '');
          if (!/^https?:\/\//i.test(fu)) return { ok: false, error: 'file_url must be http(s)' };
          try {
            const ir = await fetch(fu, { credentials: 'omit' });
            if (!ir.ok) return { ok: false, error: 'file fetch HTTP ' + ir.status };
            const blob = await ir.blob();
            if (blob.size > 10 * 1024 * 1024) return { ok: false, error: 'file too large' };
            const file = new File([blob], String(d.filename || 'cover.jpg'),
              { type: String(d.content_type || 'image/jpeg') });
            const dt = new DataTransfer();
            dt.items.add(file);
            const el = els[0];
            for (const type of ['dragenter', 'dragover', 'drop']) {
              el.dispatchEvent(new DragEvent(type, {
                bubbles: true, cancelable: true, dataTransfer: dt
              }));
            }
            return { ok: true, detail: 'dropped:' + blob.size };
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) };
          }
        }
        if (a === 'multipart_upload_async') {
          // 后台跑上传，结果写 localStorage，避免 8 秒注入超时把结果吞掉
          const fileUrl = String(d.file_url || '');
          const postUrl = String(d.url || '');
          const field = String(d.file_field || 'file');
          const filename = String(d.filename || 'cover.jpg');
          const ctype = String(d.content_type || 'image/jpeg');
          const extra = d.fields || {};
          const key = String(d.key || 'srvprice_mupload');
          try { localStorage.removeItem(key); } catch (_) {}
          (async () => {
            const save = (obj) => { try { localStorage.setItem(key, JSON.stringify(obj)); } catch (_) {} };
            if (!/^https?:\/\//i.test(fileUrl) || !/^https?:\/\//i.test(postUrl)) {
              return save({ error: 'file/url must be http(s)' });
            }
            try {
              const ir = await fetch(fileUrl, { credentials: 'omit' });
              if (!ir.ok) return save({ error: 'file fetch HTTP ' + ir.status });
              const blob = await ir.blob();
              if (blob.size > 10 * 1024 * 1024) return save({ error: 'file too large' });
              const fd = new FormData();
              for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
              if (d.with_meta) {
                fd.append('id', 'WU_FILE_0');
                fd.append('name', filename);
                fd.append('type', ctype);
                fd.append('lastModifiedDate', new Date().toString());
                fd.append('size', String(blob.size));
              }
              fd.append(field, blob, filename);
              const resp = await fetch(postUrl, { method: 'POST', credentials: 'include', body: fd });
              const t = await resp.text();
              save({ status: resp.status, size: blob.size, text: t.slice(0, 3000) });
            } catch (e) {
              save({ error: String((e && e.message) || e) });
            }
          })();
          return { ok: true, detail: 'started' };
        }
        if (a === 'read_local') {
          let v = null;
          try { v = localStorage.getItem(String(d.key || '')); } catch (_) {}
          let parsed = null;
          try { parsed = v ? JSON.parse(v) : null; } catch (_) { parsed = v; }
          return { ok: true, detail: parsed };
        }
        if (a === 'multipart_upload') {
          // 页面内 multipart 上传：取本地/远端图片 → Blob → FormData POST（用于公众号封面等）
          const fileUrl = String(d.file_url || '');
          const postUrl = String(d.url || '');
          const field = String(d.file_field || 'file');
          const filename = String(d.filename || 'cover.jpg');
          const ctype = String(d.content_type || 'image/jpeg');
          const extra = d.fields || {};
          if (!/^https?:\/\//i.test(fileUrl) || !/^https?:\/\//i.test(postUrl)) {
            return { ok: false, error: 'file/url must be http(s)' };
          }
          try {
            const ir = await fetch(fileUrl, { credentials: 'omit' });
            if (!ir.ok) return { ok: false, error: 'file fetch HTTP ' + ir.status };
            const blob = await ir.blob();
            if (blob.size > 10 * 1024 * 1024) return { ok: false, error: 'file too large' };
            const fd = new FormData();
            for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
            if (d.with_meta) {
              fd.append('id', 'WU_FILE_0');
              fd.append('name', filename);
              fd.append('type', ctype);
              fd.append('lastModifiedDate', new Date().toString());
              fd.append('size', String(blob.size));
            }
            fd.append(field, blob, filename);
            const resp = await fetch(postUrl, { method: 'POST', credentials: 'include', body: fd });
            const t = await resp.text();
            return { ok: true, detail: { status: resp.status, size: blob.size, text: t.slice(0, Number(d.limit || 2000)) } };
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) };
          }
        }
        if (a === 'click_selector') {
          // 按 CSS 选择器点击（校准用；没有文字的无障碍元素如关闭图标）
          const sel = String(d.selector || '');
          let els = [];
          try { els = all(sel).filter(vis); } catch (_) { els = []; }
          if (!els.length) return { ok: false, error: 'selector not found: ' + sel };
          const el = d.last ? els[els.length - 1] : els[0];
          if (d.native) {
            try {
              const r = el.getBoundingClientRect();
              const opts = {
                bubbles: true, cancelable: true, view: window,
                clientX: r.left + r.width / 2, clientY: r.top + r.height / 2
              };
              el.dispatchEvent(new MouseEvent('mousedown', opts));
              el.dispatchEvent(new MouseEvent('mouseup', opts));
              el.dispatchEvent(new MouseEvent('click', opts));
            } catch (_) { el.click(); }
          } else {
            el.click();
          }
          return { ok: true, detail: 'clicked ' + sel };
        }
        if (a === 'outer_chain') {
          // 从指定文字元素向上展开祖先 HTML，用于摸清列表行/操作按钮结构
          let el = findEl({ text: String(d.text || '') });
          const out = [];
          for (let i = 0; i < Number(d.levels || 6) && el; i++) {
            out.push({
              tag: el.tagName,
              cls: String(el.className || '').slice(0, 90),
              html: String(el.outerHTML || '').slice(0, Number(d.limit || 1200))
            });
            el = el.parentElement;
          }
          return { ok: true, detail: out };
        }
        if (a === 'share_modal') {
          // 火山活动页的分享弹窗由宿主页面事件驱动；只读探测+可显式触发
          const before = !!window.VOLCFE_SHARE_MODAL_ENABLED;
          if (d.enable && !before) window.VOLCFE_SHARE_MODAL_ENABLED = true;
          if (d.dispatch) {
            try {
              window.dispatchEvent(new CustomEvent('volcfe-share-modal-open', {
                detail: d.detail || { activityConfigKey: 'agentplanActivity', activityName: 'agentplan' }
              }));
            } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
          }
          return { ok: true, detail: { enabled_before: before, dispatched: !!d.dispatch } };
        }
        if (a === 'page_fetch') {
          // 页面同源 fetch（带 cookie），用于平台网页端接口的探查/调用。
          // 默认拒绝跨源，避免把页面 cookie/CSRF 带到任意站点；确有需要时显式 allow_cross_origin。
          const method = String(d.method || 'GET').toUpperCase();
          let url = String(d.url || '');
          try {
            const target = new URL(url, location.href);
            if (target.origin !== location.origin && !d.allow_cross_origin) {
              return { ok: false, error: 'cross-origin blocked: ' + target.origin };
            }
            url = target.href;
          } catch (_) {
            return { ok: false, error: 'bad url' };
          }
          const headers = Object.assign({}, d.headers || {});
          // 火山 BFF 需要 CSRF 与版本头；有 cookie 就自动带上（不影响其他站点）
          try {
            const m = String(document.cookie || '').match(/(?:^|;\s*)csrfToken=([^;]+)/);
            if (m && !headers['x-csrf-token']) headers['x-csrf-token'] = decodeURIComponent(m[1]);
            if (!headers['x-use-bff-version']) headers['x-use-bff-version'] = '1';
            if (!headers['x-requested-with']) headers['x-requested-with'] = 'XMLHttpRequest';
          } catch (_) {}
          let body;
          if (d.json !== undefined) {
            headers['content-type'] = 'application/json';
            body = JSON.stringify(d.json);
          } else if (d.form !== undefined) {
            headers['content-type'] = 'application/x-www-form-urlencoded';
            body = new URLSearchParams(d.form).toString();
          } else if (typeof d.body === 'string') {
            body = d.body;
          }
          try {
            const r = await fetch(url, { method, credentials: 'include', headers, body });
            const t = await r.text();
            return { ok: true, detail: { status: r.status, text: t.slice(0, Number(d.limit || 2000)) } };
          } catch (e) {
            return { ok: false, error: String((e && e.message) || e) };
          }
        }
        if (a === 'local_storage') {
          // 只读：localStorage / sessionStorage 键与值（默认只回长度+前缀，raw=true 才回完整值）
          const dump = (store) => {
            const out = [];
            try {
              for (let i = 0; i < store.length; i++) {
                const k = store.key(i);
                const v = String(store.getItem(k) || '');
                out.push(d.raw ? { name: k, value: v, len: v.length }
                  : { name: k, prefix: v.slice(0, 6), len: v.length });
              }
            } catch (_) {}
            return out;
          };
          return { ok: true, detail: { url: location.href, local: dump(localStorage), session: dump(sessionStorage) } };
        }
        if (a === 'page_diag') {
          // 页面自证：是否登录、document.cookie 里有哪些名字、localStorage 键名（只回名字，不回值）
          const body = (document.body && document.body.innerText) || '';
          const keys = [];
          try { for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); } catch (_) {}
          return { ok: true, detail: {
            url: location.href,
            has_login_word: /登录|扫码登录|立即登录/.test(body),
            has_logged_in_ui: /我的博客|创作中心|写文章|个人中心|退出/.test(body),
            doc_cookie_names: String(document.cookie || '').split(';').map((s) => s.split('=')[0].trim()).filter(Boolean),
            local_storage_keys: keys.slice(0, 60)
          } };
        }
        if (a === 'perf_urls') {
          // 只读诊断：列出页面已加载的资源/接口 URL（找平台内部 API 用）
          const cap = Math.min(1000, Math.max(100, Number(d.max_len || 300) || 300));
          const redact = (u) => String(u || '').replace(/([?&](?:token|access_token|api_key|apikey|key|secret|signature|sig)=)[^&\s]+/gi, '$1[redacted]');
          const rows = [];
          try {
            for (const e of performance.getEntriesByType('resource')) {
              rows.push({ name: redact(String(e.name || '').slice(0, cap)), type: e.initiatorType || '' });
            }
          } catch (_) {}
          const kw = String(d.keyword || '');
          const out = kw ? rows.filter((r) => new RegExp(kw, 'i').test(r.name)) : rows;
          return { ok: true, detail: out.slice(-Number(d.max || 300)) };
        }
        if (a === 'prompt' || a === 'ack_status') {
          // 页面内人工门：右下角卡片 + 「我完成了」按钮；ack 写 localStorage 供 CLI 轮询
          const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
          }[c]));
          const id = String(d.id || 'gate');
          // 人工门结束后收起卡片（自动检测到登录完成时也会走到这里）
          if (d.dismiss) {
            const h = document.getElementById('srvprice-gate-host');
            if (h) { try { h.remove(); } catch (_) {} }
            return { ok: true, detail: 'dismissed' };
          }
          const key = 'srvprice_ack_' + id;
          if (a === 'ack_status') {
            const v = Number(localStorage.getItem(key) || 0);
            return { ok: true, detail: { id, acked: v > 0, at: v } };
          }
          let host = document.getElementById('srvprice-gate-host');
          if (!host) {
            host = document.createElement('div');
            host.id = 'srvprice-gate-host';
            host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647';
            document.documentElement.appendChild(host);
          }
          const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
          root.innerHTML = [
            '<style>',
            '.card{width:300px;background:#1f2430;color:#e8eaed;border-radius:10px;padding:14px;',
            'font:13px/1.6 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)}',
            '.t{font-weight:600;color:#7eb6ff;margin-bottom:6px}',
            '.m{white-space:pre-wrap;word-break:break-word}',
            'button{width:100%;margin-top:12px;padding:8px;border:0;border-radius:6px;',
            'background:#3b82f6;color:#fff;font:inherit;cursor:pointer}',
            '</style>',
            '<div class="card"><div class="t">' + esc(d.title || '需要人工操作') + '</div>',
            '<div class="m">' + esc(d.message || '') + '</div>',
            '<button id="done">我完成了</button></div>'
          ].join('');
          const btn = root.getElementById('done');
          const msgEl = root.querySelector('.m');
          btn.addEventListener('click', () => {
            localStorage.setItem(key, String(Date.now()));
            if (msgEl) msgEl.textContent = '✔ 已确认，客户端继续…';
            btn.disabled = true;
            btn.textContent = '已确认';
            setTimeout(() => { try { host.remove(); } catch (_) {} }, 1500);
          });
          return { ok: true, detail: 'prompted' };
        }
        if (a === 'outer_html') {
          let el = findEl({ text: String(d.text || ''), cls: d.cls || '' });
          if (el && d.container_sel && el.closest) el = el.closest(String(d.container_sel)) || el;
          if (el && d.container && el.closest) el = el.closest('div.item,label,li') || el;
          // 2026-12-03：up=N 逐级上溯到卡片容器（模型卡片常无稳定 class）
          for (let i = 0; el && i < Number(d.up || 0); i++) el = el.parentElement;
          if (!el) return { ok: false, error: 'element not found' };
          return { ok: true, detail: String(el.outerHTML || '').slice(0, Number(d.limit || 1500)) };
        }
        if (a === 'find_clickable') {
          const kw = String(d.text || '');
          const out = [];
          const seen = new Set();
          for (const el of all('*')) {
            const t = txt(el).replace(/\s+/g, ' ');
            if (!t.includes(kw) || t.length > 80) continue;
            if (!vis(el)) continue;
            const key = el.tagName + '|' + t;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
              tag: el.tagName,
              cls: String(el.className || '').slice(0, 60),
              role: el.getAttribute('role') || '',
              type: el.getAttribute('type') || '',
              text: t
            });
            if (out.length >= 25) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'key_candidates') {
          // 只回位置 + 打码值（前 4 + 长度），不回明文
          const rows = [];
          const re = /accesskey|secret|密钥|ak\b|sk\b/i;
          let scanned = 0;
          for (const el of all('input,textarea,span,div,code,pre')) {
            if (++scanned > 20000) break;
            const tag = el.tagName;
            if (!['INPUT', 'TEXTAREA', 'SPAN', 'DIV', 'CODE', 'PRE'].includes(tag)) continue;
            const meta = String(el.id || '') + ' ' + String(el.className || '') + ' ' +
              String(el.getAttribute && el.getAttribute('aria-label') || '') + ' ' +
              String(el.getAttribute && el.getAttribute('name') || '');
            if (!re.test(meta)) continue;
            let v = '';
            if (tag === 'INPUT' || tag === 'TEXTAREA') v = String(el.value || '');
            else v = String(el.textContent || '').trim();
            if (v.length > 200) continue;
            rows.push({
              tag,
              id: String(el.id || '').slice(0, 60),
              cls: String(el.className || '').slice(0, 80),
              type: String(el.getAttribute && el.getAttribute('type') || ''),
              len: v.length,
              masked: v.length ? (v.slice(0, 4) + '…' + (v.length >= 8 ? v.slice(-2) : '')) : '',
              visible: vis(el)
            });
            if (rows.length >= 40) break;
          }
          return { ok: true, detail: rows };
        }
        if (a === 'buttons') {
          const out = [];
          for (const el of all('button')) {
            if (!vis(el)) continue;
            out.push({ text: txt(el).replace(/\s+/g, ' ').slice(0, 30), cls: String(el.className || '').slice(0, 50) });
            if (out.length >= 60) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'set_textarea') {
          const tas = all('textarea').filter(vis);
          const el = tas[Number(d.index) || 0];
          if (!el) return { ok: false, error: 'textarea not found' };
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
          if (setter && setter.set) setter.set.call(el, String(d.value == null ? '' : d.value));
          else el.value = String(d.value == null ? '' : d.value);
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, detail: { len: String(el.value).length } };
        }
        if (a === 'textareas') {
          const out = [];
          for (const el of all('textarea')) {
            if (!vis(el)) continue;
            out.push({
              placeholder: String(el.getAttribute('placeholder') || '').slice(0, 60),
              len: String(el.value || '').length,
              value: String(el.value || '').slice(0, 500)
            });
            if (out.length >= 10) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'links') {
          // 排障用：返回页面链接（绝对 href + 文案，可用 d.q 过滤），不读输入框、不发请求。
          const kw = String(d.q || '').toLowerCase();
          const out = [];
          for (const el of all('a')) {
            let href = '';
            try { href = el.href || String(el.getAttribute('href') || ''); } catch (_) {
              href = String(el.getAttribute('href') || '');
            }
            if (!href) continue;
            const t = txt(el).replace(/\s+/g, ' ').slice(0, 40);
            if (kw && !(href.toLowerCase().includes(kw) || t.toLowerCase().includes(kw))) continue;
            out.push({ href, text: t });
            if (out.length >= 300) break;
          }
          return { ok: true, detail: out };
        }
        if (a === 'probe_inputs') {
          let re = null; try { re = new RegExp(String(d.regex || '')); } catch (_) { re = null; }
          const arr = Array.from(document.querySelectorAll('input,textarea')).map((el) => {
            let label = '';
            try {
              if (el.labels && el.labels[0]) label = String(el.labels[0].innerText || '').trim().slice(0, 40);
              else if (el.closest && el.closest('label')) label = String(el.closest('label').innerText || '').trim().slice(0, 40);
            } catch (_) {}
            return {
              id: el.id || '', type: el.type || '', len: String(el.value || '').length,
              hit: re ? re.test(String(el.value || '')) : false,
              checked: !!el.checked, disabled: !!el.disabled, label,
            };
          });
          return { ok: true, detail: arr.slice(0, 40) };
        }
        if (a === 'read_input_regex') {
          // 从输入框/文本域的值里按正则取一次性密钥；只回给本地桥写 vault，不进日志
          let re = null;
          try { re = new RegExp(String(d.regex || '')); } catch (_) { re = null; }
          if (!re) return { ok: false, error: 'bad regex' };
          const ins = Array.from(document.querySelectorAll('input,textarea'));
          for (const el of ins) {
            const m = String(el.value || '').match(re);
            if (m) return { ok: true, detail: { token: m[0] } };
          }
          return { ok: false, error: 'pattern not found in inputs' };
        }
        if (a === 'check_by_label') {
          const anchor = findEl({ text: String(d.label || '') });
          if (!anchor) return { ok: false, error: 'label not found' };
          let box = null;
          let node = anchor;
          for (let i = 0; i < 5 && node && !box; i++) {
            box = node.querySelector && node.querySelector('input[type="checkbox"]');
            node = node.parentElement;
          }
          if (!box && anchor.control) box = anchor.control;
          if (!box) return { ok: false, error: 'checkbox not found' };
          if (!box.checked) box.click();
          await sleep(200);
          return { ok: true, detail: { checked: !!box.checked } };
        }
        if (a === 'check_index') {
          const boxes = all('input[type="checkbox"]');
          const i = Number(d.index);
          const el = boxes[i];
          if (!el) return { ok: false, error: 'no checkbox at ' + i, detail: { total: boxes.length } };
          if (d.ensure !== false && !el.checked) el.click();
          await sleep(200);
          return { ok: true, detail: { index: i, checked: !!el.checked, total: boxes.length } };
        }
        if (a === 'eval_info') {
          const buttons = all('button').filter((b) => txt(b).trim() === '确定').map((b) => ({
            disabled: !!b.disabled,
            aria: b.getAttribute('aria-disabled') || '',
            cls: String(b.className || '').slice(0, 60)
          }));
          const ins = all('input').filter(vis).map((el) => ({
            type: el.type, len: String(el.value || '').length,
            checked: el.type === 'checkbox' ? !!el.checked : undefined,
            ph: String(el.getAttribute('placeholder') || '').slice(0, 16)
          }));
          return { ok: true, detail: { buttons, inputs: ins } };
        }
        if (a === 'rect') {
          let el = findEl({ text: String(d.text || ''), cls: d.cls || '', role: d.role || '' });
          if (!el) return { ok: false, error: 'element not found' };
          try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
          await sleep(300);
          const r = el.getBoundingClientRect();
          return { ok: true, detail: { tag: el.tagName, cls: String(el.className || '').slice(0, 60),
            x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
            w: Math.round(r.width), h: Math.round(r.height) } };
        }
        if (a === 'read_dialog_pair') {
          // 成功弹窗里成对出现：AccessKey ID <AK> AccessKey Secret <SK>
          const skLabel = String(d.sk_label || 'AccessKey Secret');
          const akLabel = String(d.ak_label || 'AccessKey ID');
          const anchor = findEl({ text: skLabel });
          if (!anchor) return { ok: false, error: 'sk label not found' };
          let node = anchor;
          for (let i = 0; i < 8 && node; i++) {
            const t = String(node.textContent || '').replace(/\s+/g, ' ');
            // 阿里云 LTAI+20（24 位）；腾讯 AKID+20~40（别贪婪吃到后面的标签）
            const akMatch = t.match(/LTAI[A-Za-z0-9]{20}|AKID[A-Za-z0-9]{20,40}/);
            if (akMatch && t.includes(akLabel)) {
              const after = t.split(skLabel)[1] || '';
              const skMatch = after.match(/[A-Za-z0-9]{20,40}/);
              if (skMatch) {
                return { ok: true, detail: { ak: akMatch[0], sk: skMatch[0] } };
              }
            }
            node = node.parentElement;
          }
          return { ok: false, error: 'pair not found' };
        }
        if (a === 'label_context') {
          const anchor = findEl({ text: String(d.label || '') });
          if (!anchor) return { ok: false, error: 'label not found' };
          const rows = [];
          let node = anchor;
          for (let i = 0; i < 6 && node; i++) {
            const t = String(node.textContent || '').replace(/\s+/g, ' ');
            const tokens = (t.match(/[A-Za-z0-9]{10,}/g) || []);
            rows.push({
              level: i,
              tag: node.tagName,
              cls: String(node.className || '').slice(0, 50),
              len: t.length,
              tokens: tokens.slice(0, 3).map((x) => x.slice(0, 4) + '…' + x.length)
            });
            node = node.parentElement;
          }
          return { ok: true, detail: rows };
        }
        if (a === 'read_labeled_text') {
          // 从“标签 + 值”的文本行里取值（百度等控制台的 AK/SK 是文本不是输入框）
          const out = {};
          for (const f of d.fields || []) {
            const anchor = findEl({ text: f.label });
            if (!anchor) continue;
            let node = anchor;
            let text = '';
            for (let i = 0; i < 3 && node; i++) {
              text = String(node.textContent || '');
              if (text.length > f.label.length + 10) break;
              node = node.parentElement;
            }
            const rest = text.split(f.label).join(' ').trim();
            const m = rest.match(/[A-Za-z0-9]{10,}/);
            if (m) out[f.name] = m[0];
          }
          return { ok: true, detail: out };
        }
        if (a === 'read_secret_values') {
          // 只给本地 vault 存储流程用：读取并返回字段值（值不落日志、不进对话）
          const out = {};
          for (const f of d.fields || []) {
            const el = findInput(f);
            if (!el) continue;
            out[f.name || (f.match && (f.match.label || f.match.id_hint)) || 'value'] = String(el.value || '');
          }
          return { ok: true, detail: out };
        }
        if (a === 'check_row') {
          // 在包含指定文字的卡片/行里勾选复选框（Vultr 的 policy/role 列表用）
          const row = findEl({ text: d.text || '' });
          let node = row;
          for (let i = 0; i < 8 && node; i++) {
            const cb = node.querySelector && node.querySelector('input[type="checkbox"]');
            if (cb) { cb.click(); return { ok: true, detail: { checked: !!cb.checked } }; }
            node = node.parentElement;
          }
          return { ok: false, error: 'checkbox not found for: ' + (d.text || '') };
        }
        if (a === 'scroll_container') {
          // 侧边抽屉/模态里内容被裁切时用：从 near_text 所在元素往上找最近的可滚动祖先，滚 dy
          const anchor = findEl({ text: d.near_text || '' });
          let node = anchor || document.body;
          const dy = Number(d.dy || 400);
          while (node && node !== document.body && node !== document.documentElement) {
            try {
              if (node.scrollHeight > node.clientHeight + 20) {
                node.scrollTop += dy;
                return { ok: true, detail: { scrolled: node.scrollTop, dy } };
              }
            } catch (_) {}
            node = node.parentElement;
          }
          window.scrollBy(0, dy);
          return { ok: true, detail: { window: window.scrollY, dy } };
        }
        if (a === 'read_secret_text') {
          // 只给本地 vault 存储流程用：按正则从页面文本里取一次性密钥（如 dop_v1_…），
          // 值只回给本地桥写 vault，不进日志、不做截图。
          let re = null;
          try { re = new RegExp(String(d.regex || '')); } catch (_) { re = null; }
          if (!re) return { ok: false, error: 'bad regex' };
          const m = bodyText().match(re);
          return m ? { ok: true, detail: { token: m[0] } } : { ok: false, error: 'pattern not found' };
        }
        if (a === 'find_input') {
          const el = findInput(d);
          return { ok: true, detail: { found: !!el, id: el ? el.id : null, tag: el ? el.tagName : null } };
        }
        if (a === 'has_text') {
          // 只回布尔，不回原文（创建成功后的密钥页也安全）
          const t = bodyText();
          const res = {};
          for (const x of d.texts || []) res[x] = t.includes(x);
          return { ok: true, detail: res };
        }
        return { ok: false, error: 'unsupported action: ' + a };
      }
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('inject_timeout')), 8000))
    ]).catch(() => null);
    if (tabsBeforeClick) {
      for (let k = 0; k < 12; k++) {
        try {
          const nowTabs = await chrome.tabs.query({});
          const fresh = nowTabs.find((t) => t && t.id && !tabsBeforeClick.includes(t.id));
          if (fresh) { targetTabId = fresh.id; break; }
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const r0 = results && results[0] ? results[0].result : undefined;
    if (r0 !== undefined) return r0;
    // 注入上下文被导航销毁（点击跳转 / 页面刷新）时 result 为空或注入超时：
    // 交给 verifyTab 轮询复核，而不是直接报 no result。
    const vr = await verifyTab(tab.id, step);
    return vr.ok ? { ok: true, detail: 'context_lost_after_action' } : vr;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 截图当前厂商控制台标签页（先把它切到前台，captureVisibleTab 只能截活动标签）
function dbgAttach(tabId) {
  return new Promise((resolve, reject) => {
    // debugger 是可选权限（上架审查更严）：没授权时给出可操作提示，而不是静默失败
    chrome.permissions.contains({ permissions: ['debugger'] }, (has) => {
      if (chrome.runtime.lastError || !has) {
        return reject(new Error('需要「调试权限」才能用真实点击/输入：打开扩展弹窗，点「启用高级操作」授权后重试'));
      }
      chrome.debugger.attach({ tabId }, '1.3', () => {
        const e = chrome.runtime.lastError;
        if (e) reject(new Error(e.message)); else resolve();
      });
    });
  });
}
function dbgSend(tabId, method, params) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params || {}, (r) => {
      const e = chrome.runtime.lastError;
      if (e) reject(new Error(e.message)); else resolve(r);
    });
  });
}
function dbgDetach(tabId) {
  return new Promise((resolve) => {
    try { chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); }); } catch (_) { resolve(); }
  });
}

async function captureVendorTab() {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no vendor tab' };
  // 优先 DevTools 协议（窗口最小化/遮挡也能截）
  try {
    await dbgAttach(tab.id);
    try {
      const res = await dbgSend(tab.id, 'Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      if (res && res.data) return { ok: true, dataUrl: 'data:image/png;base64,' + res.data };
    } finally {
      await dbgDetach(tab.id);
    }
  } catch (_) { /* 落到 captureVisibleTab */ }
  try {
    await chrome.windows.update(tab.windowId, { focused: true, state: 'normal' });
    await chrome.tabs.update(tab.id, { active: true });
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return { ok: true, dataUrl };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 按需注入页面探针：不依赖 content script 版本，扩展重载后对新旧页面都可用。
async function probeActiveTab() {
  const tab = await pickVendorTab();
  if (!tab || !tab.id) return { ok: false, error: 'no active tab' };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const vis = (el) => {
          try {
            const r = el.getBoundingClientRect();
            const s = window.getComputedStyle(el);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
          } catch (_) { return false; }
        };
        const txt = (el) => ((el.innerText || el.textContent || '') + '').trim().replace(/\s+/g, ' ');
        // 穿透 shadow root（火山控制台是 Web Components 时，普通 querySelectorAll 看不到内容）
        const nodes = [];
        const LIMIT = 15000;
        const walk = (root) => {
          const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
          for (const el of els) {
            if (nodes.length >= LIMIT) return;
            nodes.push(el);
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        const buttons = [];
        const seen = new Set();
        let shadowText = '';
        for (const el of nodes) {
          if (el.shadowRoot) shadowText += ' ' + (el.shadowRoot.textContent || '');
          const tag = el.tagName;
          const role = el.getAttribute ? el.getAttribute('role') : '';
          if (tag === 'BUTTON' || tag === 'A' || role === 'button' || tag === 'LABEL' || tag === 'LI' || tag === 'SPAN') {
            if (!vis(el)) continue;
            const t = txt(el).slice(0, 40);
            if (!t || seen.has(t)) continue;
            seen.add(t);
            buttons.push(t);
            if (buttons.length >= 150) break;
          }
        }
        const body = document.body ? (document.body.innerText || '') : '';
        // 采集要在一整页文章里按标题定位，3000 字只够前一两行；放宽到 20000。
        const sample = (body + ' ' + shadowText).replace(/\s+/g, ' ').slice(0, 20000);
        const iframes = Array.from(document.querySelectorAll('iframe'))
          .map((f) => f.src).filter(Boolean).slice(0, 20);
        const inputs = [];
        for (const el of nodes) {
          const tag = el.tagName;
          if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') continue;
          if (!vis(el)) continue;
          inputs.push({
            tag,
            type: el.getAttribute('type') || '',
            placeholder: el.getAttribute('placeholder') || '',
            aria: el.getAttribute('aria-label') || '',
            name: el.getAttribute('name') || '',
            id: el.id || '',
            label: el.labels && el.labels.length ? el.labels[0].innerText : '',
            len: String(el.value || '').length
          });
          if (inputs.length >= 80) break;
        }
        const interesting = [];
        for (const el of nodes) {
          const t = txt(el).replace(/\s+/g, ' ');
          if (t !== '用户' && t !== '用户管理' && t !== '新建用户' && t !== '创建用户') continue;
          interesting.push({
            tag: el.tagName,
            cls: String(el.className || '').slice(0, 100),
            role: el.getAttribute('role') || '',
            href: el.getAttribute('href') || '',
            text: t
          });
          if (interesting.length >= 30) break;
        }
        // 图片探针：区分“已加载 / 破图 / data URI / blob / 远程”
        const images = [];
        for (const el of nodes) {
          if (el.tagName !== 'IMG') continue;
          if (!vis(el)) continue;
          const src = String(el.currentSrc || el.src || '');
          images.push({
            kind: /^data:image\//i.test(src) ? 'data'
              : /^blob:/i.test(src) ? 'blob'
              : /^https?:/i.test(src) ? 'remote' : 'other',
            src: src.slice(0, 140),
            w: el.naturalWidth || 0,
            h: el.naturalHeight || 0,
            ok: !!el.complete && el.naturalWidth > 0,
            cls: String(el.className || '').slice(0, 80),
          });
          if (images.length >= 40) break;
        }
        // 背景图（封面常是 CSS background）
        const bgImages = [];
        for (const el of nodes) {
          if (bgImages.length >= 20) break;
          if (!vis(el)) continue;
          try {
            const bg = window.getComputedStyle(el).backgroundImage || '';
            const m = /url\(["']?([^"')]+)["']?\)/.exec(bg);
            if (m) bgImages.push({ src: m[1].slice(0, 140), cls: String(el.className || '').slice(0, 80) });
          } catch (_) {}
        }
        return {
          url: location.href,
          title: document.title,
          text_sample: sample,
          buttons,
          iframes,
          interesting,
          inputs,
          images,
          bg_images: bgImages,
          has_new_user: sample.includes('新建用户') || sample.includes('创建用户'),
          node_count: nodes.length
        };
      }
    });
    const frames = (results || []).map((r) => Object.assign({ frame_id: r.frameId }, r.result || {}));
    return { ok: true, detail: { frames } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function forwardExec(step) {
  // ★ 执行统一走按需注入（execViaScripting）：页面里的 content script 会随扩展重载
  //   变成旧版本，优先它会点到旧逻辑/假成功。content script 只保留状态回传和浮层。
  return execViaScripting(step);
}

// 页面状态 → 桥（只转发白名单字段）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'srvprice:state') {
    const s = msg.state || {};
    const safe = {
      url: String(s.url || ''),
      page: String(s.page || ''),
      step_id: String(s.step_id || ''),
      visible_text_hash: String(s.visible_text_hash || '')
    };
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'state', state: safe }));
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'srvprice:prompt_result') {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'prompt_result', id: msg.id || '', action: msg.action || 'ack' }));
    }
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'srvprice:record') {
    if (recorder && msg.event) {
      recEvents.push(msg.event);
      if (recEvents.length > REC_MAX) recEvents.shift();
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'record_event', event: msg.event }));
      }
    }
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'srvprice:vault-secret') {
    (async () => {
      try {
        const { token, port } = await getConn();
        const j = await fetch(`http://127.0.0.1:${port}/vault-secret`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
          body: JSON.stringify({ value: msg.value, url: msg.url })
        }).then((r) => r.json());
        sendResponse(j);
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
  if (msg.type === 'srvprice:autopair') {
    const port = Number(msg.port || DEFAULT_PORT);
    autoPair(port).then((token) => {
      if (!token) {
        sendResponse({ ok: false, error: '配对失败：确认客户端 start 在运行，然后重试' });
        return;
      }
      try { if (ws) ws.close(); } catch (_) {}
      connect();
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'srvprice:pair') {
    const port = Number(msg.port || DEFAULT_PORT);
    fetch(`http://127.0.0.1:${port}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce: msg.nonce })
    }).then((r) => r.json()).then((j) => {
      if (!j || !j.ok) {
        sendResponse({ ok: false, error: (j && j.error) || 'pair rejected' });
        return;
      }
      chrome.storage.local.set({ bridgeToken: j.token, bridgePort: j.port || port }, () => {
        try { if (ws) ws.close(); } catch (_) {}
        connect();
        sendResponse({ ok: true });
      });
    }).catch((e) => {
      sendResponse({ ok: false, error: String(e && e.message || e) });
    });
    return true;
  }
  if (msg.type === 'srvprice:reconnect') {
    try { if (ws) ws.close(); } catch (_) {}
    connect().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'srvprice:status') {
    storageGet(['bridgeToken']).then((d) => {
      sendResponse({
        ok: true,
        connected: !!ws && ws.readyState === 1,
        wsState: ws ? ws.readyState : -1,
        hasToken: !!d.bridgeToken
      });
    });
    return true;
  }
});

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());
chrome.alarms.create('srvprice-keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'srvprice-keepalive') connect();
});
connect();
