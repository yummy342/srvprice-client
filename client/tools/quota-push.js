'use strict';

// 把 canonical 免费额度 JSON 推到 165 / 43（经 srv-vault 远端执行，分片 base64，原子替换）。
const fs = require('fs');
const { spawnSync } = require('child_process');

const SRV_CLI = process.env.SRV_VAULT_CLI || 'C:/project/srv-vault/srv-vault-bundle/srv-http-cli.js';
const TARGETS = {
  '165': { server: '165', path: '/opt/srvprice-backend/free-quotas.json', mode: '644' },
  '43': { server: 'gateway', path: '/root/admin/config/free_quota_shared.json', mode: '600' }
};

function run(args, timeout = 60000) {
  return spawnSync(process.execPath, [SRV_CLI].concat(args), {
    encoding: 'utf8', timeout, windowsHide: true
  });
}

function execRemote(server, cmd, timeout = 60000) {
  const r = run(['exec', server, cmd], timeout);
  if (r.status !== 0) throw new Error('remote exec failed: ' + String(r.stderr || r.stdout || '').slice(0, 300));
  return String(r.stdout || '');
}

function ensureTunnel() {
  run(['tunnel', 'up'], 30000);
}

function push(server, remotePath, content, mode) {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const tmp = '/tmp/fqpush-' + process.pid + '-' + Date.now();
  const chunkSize = 6000;
  let first = true;
  for (let i = 0; i < b64.length; i += chunkSize) {
    const chunk = b64.slice(i, i + chunkSize);
    const op = first ? '>' : '>>';
    first = false;
    let ok = false;
    for (let t = 0; t < 3 && !ok; t++) {
      try {
        execRemote(server, `printf '%s' '${chunk}' ${op} ${tmp}.b64`, 45000);
        ok = true;
      } catch (_) { ensureTunnel(); }
    }
    if (!ok) throw new Error('chunk upload failed at ' + i);
  }
  const cmd = [
    `base64 -d ${tmp}.b64 > ${tmp}.json`,
    `python3 -c 'import json,sys;d=json.load(open("${tmp}.json"));print(d.get("schema_version"),len(d.get("items")||[]))'`,
    `sudo -n cp -a ${remotePath} ${remotePath}.bak-$(date +%Y%m%dT%H%M%S) 2>/dev/null || true`,
    `sudo -n cp ${tmp}.json ${remotePath}`,
    `sudo -n chown root:root ${remotePath}`,
    `sudo -n chmod ${mode} ${remotePath}`
  ].join(' && ');
  return execRemote(server, cmd, 90000).trim();
}

function pushFile(file, targets) {
  const content = fs.readFileSync(file, 'utf8');
  JSON.parse(content);
  ensureTunnel();
  const names = targets && targets.length ? targets : Object.keys(TARGETS);
  const out = [];
  for (const name of names) {
    const t = TARGETS[name];
    if (!t) { out.push({ target: name, ok: false, error: 'unknown target' }); continue; }
    try {
      const detail = push(t.server, t.path, content, t.mode);
      out.push({ target: name, ok: true, server: t.server, path: t.path, detail });
    } catch (e) {
      out.push({ target: name, ok: false, server: t.server, path: t.path, error: String(e.message || e).slice(0, 300) });
    }
  }
  return { ok: out.every((x) => x.ok), results: out };
}

module.exports = { TARGETS, pushFile };
