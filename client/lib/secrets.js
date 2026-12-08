'use strict';

// 本机机密存储。
//
// Windows 用 DPAPI（当前用户 + 当前机器绑定）加密，明文只走 stdin，不进 argv/日志。
// 其它平台（或 PowerShell 不可用）退化为 0600 文件，并在 status 里标 insecure:true——
// 绝不假装安全。
//
// 文件：<home>/secrets/<name>.json
//   { v:1, dpapi:true, data:"<ConvertFrom-SecureString 输出>" }
//   { v:1, insecure:true, data:{...} }

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('./config');

const PS_SCRIPT = [
  "$ErrorActionPreference='Stop';",
  '$raw=[Console]::In.ReadToEnd();',
  '$o=$raw|ConvertFrom-Json;',
  "if($o.op -eq 'encrypt'){",
  '  $s=ConvertTo-SecureString -String $o.value -AsPlainText -Force;',
  '  [Console]::Out.Write((ConvertFrom-SecureString -SecureString $s));',
  "} elseif($o.op -eq 'decrypt'){",
  '  $s=ConvertTo-SecureString -String $o.value;',
  '  $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);',
  '  try { $p=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) }',
  '  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) };',
  '  [Console]::Out.Write($p)',
  '} else { throw "bad op" }',
].join('');

function secretsDir() {
  return cfg.ensureDir(path.join(cfg.appDir(), 'secrets'));
}

function secretFile(name) {
  if (!/^[a-z0-9_-]+$/i.test(String(name))) throw new Error('非法 secret 名称');
  return path.join(secretsDir(), String(name) + '.json');
}

function dpapi(op, value) {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-Command', PS_SCRIPT,
  ], {
    input: JSON.stringify({ op, value }),
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  const out = String(r.stdout || '').trim();
  return out || null;
}

function setSecret(name, obj) {
  if (!obj || typeof obj !== 'object') throw new Error('secret 必须是对象');
  const raw = JSON.stringify(obj);
  const enc = dpapi('encrypt', raw);
  const file = secretFile(name);
  const payload = enc
    ? { v: 1, dpapi: true, data: enc }
    : { v: 1, insecure: true, data: obj };
  cfg.ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  return { ok: true, secure: !!enc };
}

function getSecret(name) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(secretFile(name), 'utf8'));
  } catch (_) {
    return null;
  }
  if (!payload || payload.v !== 1) return null;
  if (payload.dpapi) {
    const raw = dpapi('decrypt', String(payload.data || ''));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  }
  return payload.data || null;
}

function deleteSecret(name) {
  try { fs.unlinkSync(secretFile(name)); return true; } catch (_) { return false; }
}

function isSecure(name) {
  try {
    const payload = JSON.parse(fs.readFileSync(secretFile(name), 'utf8'));
    return !!(payload && payload.dpapi);
  } catch (_) { return false; }
}

// publisher session：{ token, user_name, expires_at, base_url }
function getPublisherSession() {
  const s = getSecret('publisher');
  if (!s || !s.token) return null;
  if (s.expires_at) {
    const t = Date.parse(s.expires_at);
    if (Number.isFinite(t) && t < Date.now()) return null;
  }
  return s;
}

function setPublisherSession(sess) {
  return setSecret('publisher', sess);
}

function clearPublisherSession() {
  return deleteSecret('publisher');
}

// MCP token：首次使用时随机生成（扩展与 MCP 服务共用，不打印）
function ensureMcpToken() {
  const s = getSecret('mcp');
  if (s && s.token) return s.token;
  const token = require('crypto').randomBytes(24).toString('hex');
  setSecret('mcp', { token });
  return token;
}

function getMcpToken() {
  const s = getSecret('mcp');
  return (s && s.token) || '';
}

module.exports = {
  secretsDir, secretFile, setSecret, getSecret, deleteSecret, isSecure,
  getPublisherSession, setPublisherSession, clearPublisherSession,
  ensureMcpToken, getMcpToken,
};
