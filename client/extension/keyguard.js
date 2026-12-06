'use strict';

// 页面侧「Key 守卫」：在厂商控制台页面上检测到形如 API Key 的值时，不直接放行，
// 弹一个小卡片让用户二选一：① 自动存入本机 vault  ② 手动处理（自己决定）。
// 硬规则：只有用户点「自动存入」才把值交给本地桥写 vault；不自动发送、不写日志、
// 不回显明文（只显示前缀＋长度）。

(function () {
  window.__srvpriceKeyguard = true;
  const PATTERNS = [
    /^sk-[A-Za-z0-9._-]{16,}$/,
    /^AIza[0-9A-Za-z_-]{30,}$/,
    /^gsk_[A-Za-z0-9]{20,}$/
  ];
  const done = new Set();      // 已提示过 / 已处理的打码值
  let host = null;             // 当前卡片宿主
  let processing = false;
  let clipboardMode = false;   // 收到剪贴板写入后，以它为准，停掉 DOM 轮询

  const KEY_CHARS = /^[A-Za-z0-9._:+/=-]+$/;

  function looksLikeKeyText(v) {
    if (!v || v.length < 20 || v.length > 400) return false;
    return PATTERNS.some((re) => re.test(v));
  }

  // 输入框里放宽：厂商 key 未必 sk- 开头（火山方舟等是 UUID/长串）。
  // 要求字母+数字混合、长度≥28、无空格、非 api-key- 名称、非 URL，压低误报。
  function looksLikeKeyInput(v) {
    if (!v) return false;
    if (looksLikeKeyText(v)) return true;
    if (v.length < 28 || v.length > 300) return false;
    if (!KEY_CHARS.test(v)) return false;
    if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return false;
    if (/^https?:/i.test(v)) return false;
    if (/^api-?key[-_]/i.test(v)) return false;
    return true;
  }
  // 通用长串（方舟等非 sk- 的 key）：只在「弹窗/抽屉」里才算，避免表格里的资源 ID 误弹。
  function looksLikeKeyGeneric(v) {
    if (!v || v.length < 32 || v.length > 300) return false; // 门槛 32：避开模型 ID 之类的中短串
    if (!KEY_CHARS.test(v)) return false;
    if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return false;
    if (/^https?:/i.test(v)) return false;
    if (/^--/.test(v)) return false;            // CSS 变量名（--color-…）排除
    if (/^api-?key[-_]/i.test(v)) return false; // 资源 ID（apikey-…）排除
    if (/^(proj|project|org|team|app)[-_]/i.test(v)) return false; // 项目/组织等资源 ID（proj-…）
    return true;
  }
  function inDialog(el) {
    let n = el;
    for (let i = 0; i < 8 && n; i++) {
      const role = n.getAttribute && n.getAttribute('role');
      const am = n.getAttribute && n.getAttribute('aria-modal');
      const cls = (n.className && typeof n.className === 'string') ? n.className : '';
      if (role === 'dialog' || am === 'true' || /(modal|dialog|drawer|popup)/i.test(cls)) return true;
      n = n.parentElement;
    }
    return false;
  }

  function mask(v) { return v.slice(0, 4) + '…（' + v.length + ' 位）'; }

  function collect() {
    const out = [];
    const els = document.querySelectorAll('input,textarea');
    for (const el of els) out.push({ v: String(el.value || '').trim(), input: true, el });
    const blocks = document.querySelectorAll('pre,code,td,div,span');
    for (const el of blocks) {
      const tag = el.tagName;
      if ((tag === 'DIV' || tag === 'SPAN') && el.children.length) continue; // 只看叶子节点，避免大容器 textContent 开销
      const t = String(el.textContent || '').trim();
      if (t && t.length <= 400) out.push({ v: t, input: false, el });
    }
    return out;
  }

  function card(value, how) {
    if (host) return;
    host = document.createElement('div');
    host.id = 'srvprice-keyguard';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = [
      '<style>',
      '.card{position:fixed;right:16px;bottom:16px;width:320px;z-index:2147483647;',
      'background:#1f2430;color:#e8eaed;border-radius:10px;padding:12px 14px;',
      'font:13px/1.6 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.4)}',
      '.t{font-weight:600;margin-bottom:4px}',
      '.m{font-family:ui-monospace,monospace;color:#cbd5e1;word-break:break-all}',
      '.r{color:#9aa4b2;margin-top:8px;min-height:16px;white-space:pre-wrap}',
      '.row{display:flex;gap:8px;margin-top:10px}',
      'button{flex:1;padding:7px 10px;border-radius:6px;border:0;cursor:pointer;font:inherit}',
      '.auto{background:#3b82f6;color:#fff}.manual{background:#374151;color:#cbd5e1}',
      '</style>',
      '<div class="card">',
      '<div class="t" id="t">检测到 API Key</div>',
      '<div class="m" id="v"></div>',
      '<div class="r" id="r">要自动存进本机 vault 吗？</div>',
      '<div class="row"><button class="auto" id="auto">自动存入 vault</button>',
      '<button class="manual" id="manual">手动处理</button></div>',
      '</div>'
    ].join('');
    document.documentElement.appendChild(host);
    const $ = (id) => root.getElementById(id);
    $('v').textContent = mask(value);
    if (how === 'clipboard') {
      const tt = root.getElementById('t');
      if (tt) tt.textContent = '检测到复制的 API Key';
    }

    $('auto').onclick = () => {
      if (processing) return;
      processing = true;
      $('r').textContent = '正在写入本机 vault…';
      try {
        // 扩展重载后，旧页面里的 content script 上下文会失效，消息发不出去
        if (!chrome.runtime || !chrome.runtime.id) throw new Error('扩展已更新，请刷新页面后重试');
        chrome.runtime.sendMessage({ type: 'srvprice:vault-secret', value, url: location.href }, (res) => {
          const err = chrome.runtime.lastError;
          processing = false;
          if (err) {
            $('r').textContent = '❌ ' + (err.message || '扩展未响应，请刷新页面后重试');
            return;
          }
          if (res && res.ok) {
            $('r').textContent = '✅ 已存 vault：' + res.item;
            done.add(mask(value));
            $('auto').disabled = true;
          } else {
            $('r').textContent = '❌ ' + ((res && (res.error || res.message)) || '保存失败');
          }
        });
      } catch (e) {
        processing = false;
        $('r').textContent = '❌ ' + ((e && e.message) || '扩展上下文已失效，请刷新页面后重试');
      }
    };
    $('manual').onclick = () => {
      done.add(mask(value));      // 用户自己决定怎么用，不再打扰
      close();
    };
  }

  function close() {
    if (host) { try { host.remove(); } catch (_) {} }
    host = null;
  }

  function scan() {
    if (clipboardMode) return;
    if (host) return;
    const hits = [];
    for (const item of collect()) {
      const v = item.v;
      let hit;
      if (item.input) {
        hit = looksLikeKeyInput(v);
      } else {
        // 非输入：叶子 div/span、td/pre/code 都允许通用长串（方舟 key 就渲染在 div/span 里），
        // 已排除 sk- 类、CSS 变量(--)、资源 ID(apikey-)、URL、日期/纯数字。
        hit = looksLikeKeyText(v) || looksLikeKeyGeneric(v);
      }
      if (!hit) continue;
      if (done.has(mask(v))) continue;
      hits.push(v);
    }
    if (!hits.length) return;
    const uniq = Array.from(new Set(hits));
    // 明确格式（sk- / AIza / gsk_）可以放心弹卡
    const strong = uniq.filter((v) => PATTERNS.some((re) => re.test(v)));
    if (strong.length) { card(strong[0]); return; }
    // 通用长串：同页出现多个不同值时无法判断哪个才是 key（如智谱的 Key ID + API Key），
    // 交给剪贴板钩子（用户点复制得到的值才是权威值）。
    if (uniq.length > 1) return;
    card(uniq[0]);
  }

  // 页面世界 clipboard-hook.js 拦截到的「复制写入」：这里决定要不要弹卡
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'srvprice-clipboard' || typeof d.value !== 'string') return;
    const v = d.value.trim();
    if (v.length < 20 || v.length > 400) return;
    if (/\s/.test(v)) return;
    if (!/^[A-Za-z0-9._:+/=-]+$/.test(v)) return;
    if (!/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return;
    if (done.has(mask(v))) return;
    clipboardMode = true;   // 复制写入的是权威值；不再让 DOM 扫描把 ID 之类当 key
    close();
    card(v, 'clipboard');
  });

  // 页面是 SPA，key 往往在新建后弹出；轮询即可，配合「已提醒」去重。
  setInterval(scan, 1500);
  scan();
})();
