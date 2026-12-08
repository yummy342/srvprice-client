'use strict';

// 端口探测：绑定 127.0.0.1 判断空闲；健康检查用于复用已运行的桥/MCP。

const net = require('net');

function isFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function findFreePort(candidates, preferred) {
  const list = [];
  const p0 = Number(preferred || 0);
  if (p0) list.push(p0);
  for (const p of candidates || []) if (!list.includes(Number(p))) list.push(Number(p));
  for (const p of list) {
    if (p > 0 && await isFree(p)) return p;
  }
  // 全部被占：让系统分配一个临时端口
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen({ port: 0, host: '127.0.0.1' }, () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function httpJson(url, { token, timeoutMs = 2000 } = {}) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  return fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
    .then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json().catch(() => null) }))
    .catch(() => null);
}

async function waitFor(checkFn, { timeoutMs = 15000, intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await checkFn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

module.exports = { isFree, findFreePort, httpJson, waitFor };
