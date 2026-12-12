'use strict';

// 机器身份：只用于 cookie 包/console 的「同机续用」判别。
// 只输出主机名 + 硬件哈希（SHA-256 前 16 hex）；原始 MachineGuid / CPU 串不返回、不落盘、不上传。
// 硬件哈希在 VM 克隆里可能相同；主机名变化且取不到 GUID 时会变，这属于已知限制。

const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let _ipCache = null; // { at, ip }

function readMachineGuid() {
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000
      });
      const m = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(String(r.stdout || ''));
      if (m) return m[1];
    } catch (_) {}
    return null;
  }
  try {
    const s = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    if (s) return s;
  } catch (_) {}
  return null;
}

function machineHash(guid, cpuModel) {
  return crypto.createHash('sha256')
    .update(['srvprice-m1', String(guid || ''), String(cpuModel || '')].join('|'))
    .digest('hex')
    .slice(0, 16);
}

// opts 仅用于测试注入 {guid, cpuModel}；默认读本机。
function collect(opts) {
  opts = opts || {};
  const guid = opts.guid !== undefined ? opts.guid : readMachineGuid();
  const cpuModel = opts.cpuModel !== undefined ? opts.cpuModel : ((os.cpus()[0] || {}).model || '');
  const hostname = opts.hostname !== undefined ? String(opts.hostname) : os.hostname();
  let version = '';
  try { version = require('../package.json').version || ''; } catch (_) {}
  return {
    hostname: hostname,
    machine_hash: machineHash(guid || hostname, cpuModel),
    os: process.platform,
    arch: process.arch,
    client_version: version
  };
}

function publicIp() {
  if (process.env.SRVPRICE_NO_IP === '1') return Promise.resolve(null);
  if (_ipCache && Date.now() - _ipCache.at < 10 * 60 * 1000) return Promise.resolve(_ipCache.ip);
  return new Promise((resolve) => {
    const https = require('https');
    const req = https.request({
      hostname: 'api.ipify.org', path: '/?format=json', method: 'GET', timeout: 3000,
      headers: { accept: 'application/json', 'user-agent': 'srvprice-client' }
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        let ip = null;
        try { ip = (JSON.parse(b) || {}).ip || null; } catch (_) { ip = String(b || '').trim(); }
        if (ip && require('net').isIP(ip)) { _ipCache = { at: Date.now(), ip }; resolve(ip); }
        else resolve(null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function _resetCache() { _ipCache = null; }

module.exports = { collect, publicIp, machineHash, readMachineGuid, _resetCache };
