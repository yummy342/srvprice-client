'use strict';
// 页面世界（MAIN）脚本：拦截 Clipboard API 的写操作，把「用户点复制时写入的文本」
// 交给扩展侧（隔离世界）判断是不是 key。跨平台，不依赖 debugger / 剪贴板读取权限。
// 硬规则：不改变原行为（仍调用原 writeText）；不写日志；只 post，不落盘。
(function () {
  if (window.__srvpriceClipHook) return;
  window.__srvpriceClipHook = true;

  function post(v) {
    try {
      if (typeof v !== 'string') return;
      v = v.trim();
      if (v.length < 20 || v.length > 400) return;
      if (/\s/.test(v)) return;
      window.postMessage({ source: 'srvprice-clipboard', value: v }, '*');
    } catch (_) {}
  }

  try {
    const clip = navigator.clipboard;
    if (clip) {
      const orig = clip.writeText;
      if (typeof orig === 'function') {
        const patched = function (text) {
          post(String(text == null ? '' : text));
          return orig.apply(clip, arguments);
        };
        patched.__srvprice = true;
        try { clip.writeText = patched; } catch (_) {
          try {
            Object.defineProperty(clip, 'writeText', { value: patched, configurable: true, writable: true });
          } catch (_) {}
        }
      }
    }
  } catch (_) {}

  // 老式 execCommand('copy') 站点：复制时取当前选区
  try {
    const origExec = document.execCommand;
    if (typeof origExec === 'function') {
      document.execCommand = function (cmd) {
        if (String(cmd || '').toLowerCase() === 'copy') {
          try { post(String(window.getSelection() || '')); } catch (_) {}
          try {
            const ae = document.activeElement;
            if (ae && /^(INPUT|TEXTAREA)$/.test(ae.tagName) && typeof ae.selectionStart === 'number') {
              post(String((ae.value || '').slice(ae.selectionStart, ae.selectionEnd) || ''));
            }
          } catch (_) {}
        }
        return origExec.apply(document, arguments);
      };
    }
  } catch (_) {}

  // copy 事件：覆盖 execCommand / 用户 Ctrl+C；clipboardData 里就是被复制的文本
  try {
    document.addEventListener('copy', (e) => {
      try {
        const v = e.clipboardData && e.clipboardData.getData('text/plain');
        if (v) post(String(v));
      } catch (_) {}
    }, true);
  } catch (_) {}

  // navigator.clipboard.write(ClipboardItem)：异步取 text/plain
  try {
    const clip2 = navigator.clipboard;
    if (clip2 && typeof clip2.write === 'function') {
      const origWrite = clip2.write;
      const patchedWrite = function (items) {
        try {
          for (const it of Array.from(items || [])) {
            if (it && typeof it.getType === 'function') {
              it.getType('text/plain').then((b) => b.text()).then((t) => post(String(t || ''))).catch(() => {});
            }
          }
        } catch (_) {}
        return origWrite.apply(clip2, arguments);
      };
      patchedWrite.__srvprice = true;
      try { clip2.write = patchedWrite; } catch (_) {
        try { Object.defineProperty(clip2, 'write', { value: patchedWrite, configurable: true, writable: true }); } catch (_) {}
      }
    }
  } catch (_) {}
})();
