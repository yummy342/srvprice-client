'use strict';

// 本地桥 HTTP 客户端的唯一实现（/exec 与其它 POST 端点）。
// 错误文案保持与历史实现一致，避免调用方判断漂移。

const http = require('http');
const cfg = require('./config');

function request(pathname, payload, timeoutMs, msg = {}, port) {
  const p = Number.isFinite(Number(port)) && Number(port) > 0 ? Number(port) : cfg.defaultPort();
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    const req = http.request({
      host: '127.0.0.1',
      port: p,
      path: pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-srvprice-token': cfg.readToken(),
        'content-length': Buffer.byteLength(body)
      },
      timeout: timeoutMs
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch (_) {
          resolve({ ok: false, error: msg.badJson || '桥返回的不是 JSON' });
        }
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: (msg.errorPrefix || '') + e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: msg.timeout || '执行超时' }); });
    req.write(body);
    req.end();
  });
}

function execStep(step, timeoutMs = 45000, opts = {}) {
  return request('/exec', { step, timeoutMs }, timeoutMs, { errorPrefix: '连不上本地桥：' }, opts.port);
}

function postJson(pathname, payload, timeoutMs = 8000, opts = {}) {
  return request(pathname, payload, timeoutMs,
    { badJson: 'bad response', timeout: 'timeout' }, opts.port);
}

module.exports = { request, execStep, postJson };
