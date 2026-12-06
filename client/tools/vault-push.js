#!/usr/bin/env node
'use strict';
// 由 vault-cli run 注入 env 执行：把本机某个 vault 条目 upsert 到 43。
// 远端地址与 token 从 ~/.srv/remote.json 读，secret 只从环境变量读，不打印。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const [name, type, envName] = process.argv.slice(2);
if (!name || !envName) {
  console.error('用法：node vault-push.js <name> <type> <envName>');
  process.exit(2);
}
const secret = process.env[envName];
if (!secret) {
  console.error('没有拿到 secret（env ' + envName + '）');
  process.exit(2);
}

let remote;
try {
  remote = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.srv', 'remote.json'), 'utf8'));
} catch (e) {
  console.error('读不到 ~/.srv/remote.json');
  process.exit(2);
}
if (!remote.apiUrl || !remote.token) {
  console.error('remote.json 缺 apiUrl/token');
  process.exit(2);
}

const body = JSON.stringify({ name, type: type || 'password', env_name: envName, secret, kind: 'password' });
const url = new URL('/api/vault', remote.apiUrl);
const req = http.request({
  hostname: url.hostname,
  port: url.port || 80,
  path: url.pathname,
  method: 'PUT',
  timeout: 20000,
  headers: {
    'content-type': 'application/json',
    authorization: 'Bearer ' + remote.token,
    'content-length': Buffer.byteLength(body)
  }
}, (res) => {
  let b = '';
  res.on('data', (d) => { b += d; });
  res.on('end', () => {
    let j = null;
    try { j = JSON.parse(b); } catch (_) {}
    if (res.statusCode >= 200 && res.statusCode < 300) {
      process.stdout.write(JSON.stringify({ ok: true, name, status: res.statusCode, created: j && j.created }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ ok: false, name, status: res.statusCode, error: (j && (j.error || j.message)) || b.slice(0, 120) }) + '\n');
      process.exitCode = 5;
    }
  });
});
req.on('timeout', () => { req.destroy(new Error('remote timeout')); });
req.on('error', (e) => {
  process.stdout.write(JSON.stringify({ ok: false, name, error: e.message }) + '\n');
  process.exitCode = 5;
});
req.end(body);
