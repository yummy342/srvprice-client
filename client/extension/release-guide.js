'use strict';

// 发布设置引导：只把凭据 POST 到本机桥（127.0.0.1）的 /release-capture，
// 由桥写入 vault；页面不保存、不打印任何密钥。

const $ = (id) => document.getElementById(id);

function getBridge() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['bridgePort', 'bridgeToken'], (d) => {
      void chrome.runtime.lastError;
      resolve({ port: Number(d.bridgePort || 8790), token: d.bridgeToken || '' });
    });
  });
}

async function postCapture(payload) {
  const { port, token } = await getBridge();
  if (!token) throw new Error('扩展还没配对：先打开扩展弹窗点「一键配对」');
  const res = await fetch(`http://127.0.0.1:${port}/release-capture`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
    body: JSON.stringify(payload),
  });
  let j = null;
  try { j = await res.json(); } catch (_) { j = { ok: false, error: 'HTTP ' + res.status }; }
  if (!res.ok) throw new Error(j.error || ('HTTP ' + res.status));
  return j;
}

function setMsg(id, text, cls) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = 'hint ' + (cls || '');
}

function summarize(result) {
  const items = (result && result.items) || [];
  const bad = items.filter((x) => !x.ok);
  if (bad.length) return '写入失败：' + bad.map((x) => x.name + '（' + (x.message || 'error') + '）').join('，');
  return '已写入 vault：' + items.map((x) => x.name + '（' + (x.masked || '') + '）').join('，');
}

$('gh-open').addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://github.com/login/device' });
});

$('wecom-save').addEventListener('click', async () => {
  const url = $('wecom-url').value.trim();
  if (!url) { setMsg('wecom-msg', '请先粘贴群机器人 webhook', 'off'); return; }
  setMsg('wecom-msg', '正在写入 vault…', 'wait');
  try {
    const r = await postCapture({ channel: 'wecom', fields: { url } });
    if (!r.ok) throw new Error(r.error || '保存失败');
    $('wecom-url').value = '';
    setMsg('wecom-msg', summarize(r), 'on');
  } catch (e) {
    setMsg('wecom-msg', String(e.message || e), 'off');
  }
});

$('feishu-save').addEventListener('click', async () => {
  const appId = $('feishu-app-id').value.trim();
  const appSecret = $('feishu-app-secret').value.trim();
  const chatId = $('feishu-chat-id').value.trim();
  if (!appId || !appSecret) { setMsg('feishu-msg', 'app_id / app_secret 不能为空', 'off'); return; }
  setMsg('feishu-msg', '正在写入 vault…', 'wait');
  try {
    const r = await postCapture({ channel: 'feishu', fields: { app_id: appId, app_secret: appSecret, chat_id: chatId } });
    if (!r.ok) throw new Error(r.error || '保存失败');
    $('feishu-app-secret').value = '';
    setMsg('feishu-msg', summarize(r), 'on');
  } catch (e) {
    setMsg('feishu-msg', String(e.message || e), 'off');
  }
});
