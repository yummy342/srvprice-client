'use strict';

// 发布控制台：只与本机 bridge（127.0.0.1）通信；凭据写入 vault，不在扩展里保存。

const $ = (id) => document.getElementById(id);

function getBridge() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['bridgePort', 'bridgeToken'], (d) => {
      void chrome.runtime.lastError;
      resolve({ port: Number(d.bridgePort || 8790), token: d.bridgeToken || '' });
    });
  });
}

async function api(pathname, opts = {}) {
  const { port, token } = await getBridge();
  if (!token) throw new Error('扩展还没配对：先打开扩展弹窗点「一键配对」');
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json', 'x-srvprice-token': token },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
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

function summary(result) {
  const items = (result && result.items) || [];
  const bad = items.filter((x) => !x.ok);
  if (bad.length) return '写入失败：' + bad.map((x) => x.name + '（' + (x.message || 'error') + '）').join('，');
  return '已写入 vault：' + items.map((x) => x.name + '（' + (x.masked || '') + '）').join('，');
}

async function postCapture(payload) {
  const r = await api('/release-capture', { method: 'POST', body: payload });
  if (!r.ok) throw new Error(r.error || '保存失败');
  return r;
}

function renderStatus(s) {
  const bridge = s.bridge || {};
  setMsg('bridgeStatus', bridge.connected ? '● 本地桥已连接（端口 ' + bridge.port + '）' : '● 本地桥未连接',
    bridge.connected ? 'on' : 'off');
  const gh = s.github || {};
  setMsg('ghStatus', gh.token ? 'GitHub：● 已连接' : 'GitHub：未连接' + (gh.oauthClientId ? '' : '（未配置 OAuth App client_id）'),
    gh.token ? 'on' : 'wait');
  const wc = s.wecom || {};
  setMsg('wecomStatus', wc.webhook ? '企业微信：● 已配置' : '企业微信：未配置', wc.webhook ? 'on' : 'wait');
  const fs = s.feishu || {};
  setMsg('feishuStatus', fs.appId && fs.appSecret ? '飞书：● 已配置' + (fs.chatId ? '（含 chat_id）' : '') : '飞书：未配置',
    fs.appId && fs.appSecret ? 'on' : 'wait');
  const ledger = $('ledger');
  const rows = s.ledger || [];
  if (!rows.length) { ledger.textContent = '暂无发布记录'; return; }
  ledger.textContent = rows.map((r) => {
    const steps = Object.entries(r.steps || {}).map(([k, v]) => k + ':' + v).join(' ');
    return `${r.repo || ''} ${r.version || ''} · ${r.status || ''}${steps ? ' · ' + steps : ''}`;
  }).join('\n');
}

async function refreshStatus() {
  try {
    const s = await api('/release/status');
    renderStatus(s);
  } catch (e) {
    setMsg('bridgeStatus', String(e.message || e), 'off');
  }
}

$('refresh').addEventListener('click', refreshStatus);

$('gh-connect').addEventListener('click', async () => {
  setMsg('gh-msg', '正在启动 GitHub 授权…', 'wait');
  try {
    const r = await api('/release/github/device', { method: 'POST', body: {} });
    if (!r.ok) throw new Error(r.error || '启动失败');
    chrome.tabs.create({ url: r.verificationUri });
    setMsg('gh-msg', '在打开的页面输入代码：' + r.userCode + '（约 ' + Math.round((r.expiresIn || 900) / 60) + ' 分钟有效）', 'wait');
    const poll = async () => {
      try {
        const s = await api('/release/github/device/status?id=' + encodeURIComponent(r.id));
        if (s.state === 'done') { setMsg('gh-msg', '● GitHub 已连接', 'on'); refreshStatus(); return; }
        if (s.state === 'error') { setMsg('gh-msg', '授权失败：' + (s.error || 'unknown'), 'off'); return; }
        setTimeout(poll, 3000);
      } catch (e) {
        setMsg('gh-msg', String(e.message || e), 'off');
      }
    };
    setTimeout(poll, 3000);
  } catch (e) {
    setMsg('gh-msg', String(e.message || e), 'off');
  }
});

$('wecom-save').addEventListener('click', async () => {
  const url = $('wecom-url').value.trim();
  if (!url) { setMsg('wecom-msg', '请先粘贴群机器人 webhook', 'off'); return; }
  setMsg('wecom-msg', '正在写入 vault…', 'wait');
  try {
    const r = await postCapture({ channel: 'wecom', fields: { url } });
    $('wecom-url').value = '';
    setMsg('wecom-msg', summary(r), 'on');
    refreshStatus();
  } catch (e) {
    setMsg('wecom-msg', String(e.message || e), 'off');
  }
});

$('wecom-test').addEventListener('click', async () => {
  if (!confirm('向企业微信群发送一条测试消息？')) return;
  setMsg('wecom-msg', '发送中…', 'wait');
  try {
    const r = await api('/release/channel-test', { method: 'POST', body: { channel: 'wecom', yes: true } });
    if (!r.ok) throw new Error(r.error || '发送失败');
    const ok = !!(r.result && r.result.announcement && r.result.announcement.ok);
    setMsg('wecom-msg', ok ? '● 测试消息已发送' : ('发送结果：' + JSON.stringify(r.result || r)), ok ? 'on' : 'off');
    refreshStatus();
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
    $('feishu-app-secret').value = '';
    setMsg('feishu-msg', summary(r), 'on');
    refreshStatus();
  } catch (e) {
    setMsg('feishu-msg', String(e.message || e), 'off');
  }
});

$('feishu-test').addEventListener('click', async () => {
  if (!confirm('向飞书群发送一条测试消息？')) return;
  setMsg('feishu-msg', '发送中…', 'wait');
  try {
    const r = await api('/release/channel-test', { method: 'POST', body: { channel: 'feishu', yes: true } });
    if (!r.ok) throw new Error(r.error || '发送失败');
    setMsg('feishu-msg', '● 测试消息已发送', 'on');
    refreshStatus();
  } catch (e) {
    setMsg('feishu-msg', String(e.message || e), 'off');
  }
});

function relBody(extra) {
  const body = {
    workdir: $('rel-workdir').value.trim(),
    configPath: $('rel-config').value.trim(),
    repo: $('rel-repo').value.trim(),
    version: $('rel-version').value.trim(),
    artifact: $('rel-artifact').value.trim(),
    notesFile: $('rel-notes-file').value.trim(),
    only: $('rel-only').value.trim(),
  };
  return Object.assign(body, extra || {});
}

function showResult(r) {
  $('rel-result').textContent = JSON.stringify(r, null, 2);
}

$('rel-plan').addEventListener('click', async () => {
  showResult({ ok: null, message: '预检中…' });
  try {
    showResult(await api('/release/plan', { method: 'POST', body: relBody({}) }));
  } catch (e) {
    showResult({ ok: false, error: String(e.message || e) });
  }
});

$('rel-publish').addEventListener('click', async () => {
  const body = relBody({ yes: true });
  if (!confirm('确认发布？\n版本：' + (body.version || '(来自 release.json)') + '\n产物：' + (body.artifact || '(来自 release.json)') + '\n通道：' + (body.only || '(全部启用通道)'))) return;
  showResult({ ok: null, message: '发布中…' });
  try {
    showResult(await api('/release/publish', { method: 'POST', body }));
    refreshStatus();
  } catch (e) {
    showResult({ ok: false, error: String(e.message || e) });
  }
});

refreshStatus();
