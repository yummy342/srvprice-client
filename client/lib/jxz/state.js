'use strict';

// 本机状态：state.json（client_token / ext_token / api_base / port）+ pending.json（最近一次拉取的任务/动作）。
// 位置：JXZ_CLIENT_STATE_DIR 覆盖，否则 Windows %LOCALAPPDATA%\jxz-client，其他 ~/.local/share/jxz-client。
// 独立于 srvprice-client 自己的 state（%LOCALAPPDATA%\srvprice-client）：与独立 jxz-client 共用同一目录，既有配对直接可用。
// 凭据只在本机；state.json 0600（Windows 用 icacls 收紧，失败不阻塞）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const PKG = require('../../package.json');

function stateDir() {
  if (process.env.JXZ_CLIENT_STATE_DIR) return path.resolve(process.env.JXZ_CLIENT_STATE_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'jxz-client');
  }
  return path.join(os.homedir(), '.local', 'share', 'jxz-client');
}

function statePath() { return path.join(stateDir(), 'state.json'); }
function pendingPath() { return path.join(stateDir(), 'pending.json'); }
function extStatePath() { return path.join(stateDir(), 'extension-state.json'); }

function ensureDir() { fs.mkdirSync(stateDir(), { recursive: true }); }

function lockDown(file) {
  try {
    if (process.platform === 'win32') {
      spawnSync('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME || os.userInfo().username}:(R,W)`], { stdio: 'ignore' });
    } else {
      fs.chmodSync(file, 0o600);
    }
  } catch (_) {}
}

function writeJson(file, obj) {
  ensureDir();
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  lockDown(file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function defaultApiBase() {
  return process.env.JXZ_API_BASE || 'https://www.srvprice.com/jxz';
}

function defaultPort() {
  const n = Number(process.env.JXZ_CLIENT_PORT);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 8790;
}

function loadState() {
  const s = readJson(statePath(), {}) || {};
  return {
    version: 1,
    api_base: s.api_base || defaultApiBase(),
    client_id: s.client_id || null,
    client_token: s.client_token || null,
    ext_token: s.ext_token || null,
    min_version: s.min_version || null,
    port: Number.isFinite(Number(s.port)) && Number(s.port) > 0 ? Number(s.port) : defaultPort(),
    paired_at: s.paired_at || null,
  };
}

function saveState(patch) {
  const cur = loadState();
  const next = Object.assign({}, cur, patch);
  writeJson(statePath(), next);
  return next;
}

function ensureExtToken() {
  const s = loadState();
  if (s.ext_token) return s.ext_token;
  const tok = crypto.randomBytes(24).toString('hex');
  saveState({ ext_token: tok });
  return tok;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a), bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

module.exports = {
  PKG, stateDir, statePath, pendingPath, extStatePath, ensureDir, writeJson, readJson,
  defaultApiBase, defaultPort, loadState, saveState, ensureExtToken, safeEqual, lockDown,
};
