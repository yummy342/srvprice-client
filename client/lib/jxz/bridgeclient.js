'use strict';

// 本机桥 HTTP 客户端（CLI / 动作执行器用）：/status、/cmd、等待 /cmd-result。
// 与 bin 里的 bridgeCall 同语义，但可被 lib 复用与测试注入。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bridgeCall(port, method, p, body, timeoutMs = 35000) {
  const url = `http://127.0.0.1:${port}${p}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw Object.assign(new Error(`本机桥没在跑（127.0.0.1:${port}）？先另开一个终端跑 \`srvc jxz daemon\`。（${e.message}）`),
      { code: 'BRIDGE_DOWN' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw Object.assign(new Error(data.plain || data.error || ('桥返回 HTTP ' + res.status)),
      { code: data.error || 'BRIDGE_ERROR', data });
  }
  return data;
}

async function status(port) {
  return bridgeCall(port, 'GET', '/status', null, 5000);
}

async function runCommand(port, cmd, { timeoutMs = 60000, pollMs = 400 } = {}) {
  const r = await bridgeCall(port, 'POST', '/cmd', cmd, 10000);
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    const cr = await bridgeCall(port, 'GET', `/cmd-result?id=${encodeURIComponent(r.id)}`, null, 5000);
    last = cr.command;
    if (cr.done) return { id: r.id, done: true, ok: !!(cr.command.result && cr.command.result.ok), result: cr.command.result };
    await sleep(pollMs);
  }
  return { id: r.id, done: false, ok: false, result: last && last.result };
}

module.exports = { bridgeCall, status, runCommand, sleep };
