#!/usr/bin/env node
'use strict';
// 从 43 显式取回一个条目并写入本机 vault（--yes 由调用方保证）。
// reveal 只用于本机的显式同步；服务端审计只记 name，不记值。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function bundleLib() {
  const cli = process.env.SRVPRICE_VAULT_CLI ||
    path.join('C:', 'project', 'srv-vault', 'srv-vault-bundle', 'vault-cli.js');
  return path.join(path.dirname(cli), 'lib', 'vault.js');
}

const [name, type, envName] = process.argv.slice(2);
if (!name) {
  console.error('用法：node vault-pull.js <name> [type] [envName]');
  process.exit(2);
}

let remote;
try {
  remote = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.srv', 'remote.json'), 'utf8'));
} catch (_) {
  console.error('读不到 ~/.srv/remote.json');
  process.exit(2);
}

const body = JSON.stringify({ name, confirm: true });
const url = new URL('/api/vault/reveal', remote.apiUrl);
const req = http.request({
  hostname: url.hostname,
  port: url.port || 80,
  path: url.pathname,
  method: 'POST',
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
    if (res.statusCode !== 200 || !j || !j.value) {
      process.stdout.write(JSON.stringify({ ok: false, name, status: res.statusCode, error: (j && (j.error || j.message)) || 'no value' }) + '\n');
      process.exitCode = 5;
      return;
    }
    try {
      const v = require(bundleLib());
      const env = envName || j.env_name || name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
      let it = v.getItem(name);
      if (!it) {
        it = v.addItem({ name, type: type || 'password', env_name: env });
      }
      v.setSecret(it.id, String(j.value), 'password');
      process.stdout.write(JSON.stringify({ ok: true, name, env_name: env }) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ ok: false, name, error: e.message }) + '\n');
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
