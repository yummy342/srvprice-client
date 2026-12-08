'use strict';

// 用户级配置与运行时状态。
//
// 家目录沿用 lib/config.js 的 appDir()（Windows 下是 %LOCALAPPDATA%\srvprice-client，
// SRVPRICE_CLIENT_HOME 可覆盖）——已有安装的 bridge-token/state.json 都在这，不迁移，
// 避免升级后扩展配对失效。
//
//   config.json   用户配置（非机密）
//   runtime.json  本次运行的端口/pid（由 up 写入）
//   secrets/      DPAPI 加密的会话 token / MCP token（见 lib/secrets.js）

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');

const DEFAULT_BRIDGE_PORTS = [8790, 8791, 8792, 8793];
const DEFAULT_MCP_PORTS = [3721, 3722, 3723, 3724];

function home() {
  return cfg.appDir();
}

function configFile() {
  return path.join(home(), 'config.json');
}

function runtimeFile() {
  return path.join(home(), 'runtime.json');
}

function logsDir() {
  return cfg.ensureDir(path.join(home(), 'logs'));
}

function sanitizeNodeId(s) {
  return String(s || '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-')
    .replace(/^-|-$/g, '').slice(0, 34) || 'node';
}

function defaultNodeId() {
  const host = sanitizeNodeId(os.hostname().toLowerCase());
  const salt = crypto.randomBytes(2).toString('hex');
  return (host + '-' + salt).slice(0, 40);
}

function defaults() {
  return {
    version: 1,
    publisher: {
      base_url: process.env.PUBLISHER_BASE || 'https://pub.xgeo.asia',
      node_id: defaultNodeId(),
      account_ids: ['default'],
      platforms: null,
      // 只有 status:active 的 flow 会真正点发布；未验证的 flow 仍是草稿。
      auto_publish: true,
      draft_only: false,
    },
    bridge: { ports: DEFAULT_BRIDGE_PORTS },
    mcp: { ports: DEFAULT_MCP_PORTS, package: 'csdn-article-sync-mcp', version: '1.0.1' },
    chrome: {
      exe: 'auto',
      profile_dir: path.join(home(), 'chrome-profile'),
      debug_port: 9222,
    },
    flows: { dir: path.join(home(), 'flows') },
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function writeJson(file, obj, mode) {
  cfg.ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
  return obj;
}

function merge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const [k, v] of Object.entries(patch)) {
    out[k] = (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object')
      ? merge(base[k], v) : v;
  }
  return out;
}

function load() {
  const d = defaults();
  const file = readJson(configFile(), {});
  const merged = merge(d, file);
  // 老配置里没有 node_id 时补一个稳定值，并写回文件（否则每次 load 都会生成新 id）
  if (!merged.publisher.node_id) {
    merged.publisher.node_id = d.publisher.node_id;
    try { if (fs.existsSync(configFile())) writeJson(configFile(), merged); } catch (_) {}
  }
  if (!Array.isArray(merged.publisher.account_ids) || !merged.publisher.account_ids.length) {
    merged.publisher.account_ids = ['default'];
  }
  return merged;
}

function save(patch) {
  const next = merge(load(), patch || {});
  writeJson(configFile(), next);
  return next;
}

function runtime() {
  return readJson(runtimeFile(), {}) || {};
}

function setRuntime(patch) {
  return writeJson(runtimeFile(), merge(runtime(), patch || {}));
}

function ensure() {
  cfg.ensureDir(home());
  logsDir();
  const c = load();
  if (!fs.existsSync(configFile())) writeJson(configFile(), c);
  return c;
}

module.exports = {
  home, configFile, runtimeFile, logsDir, defaults, load, save,
  runtime, setRuntime, ensure, defaultNodeId, sanitizeNodeId,
  DEFAULT_BRIDGE_PORTS, DEFAULT_MCP_PORTS,
};
