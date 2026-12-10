'use strict';

// 安装层的「能装几家装几家」：
// - Claude Code：复用 lib/skill 安装 SKILL；带 --yes 时用 `claude mcp add` 写 MCP 配置。
// - Codex / WorkBuddy：只探测目录，给出可复制的手动接入路径，不擅自改配置。

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const skilllib = require('./skill');
const capabilities = require('./capabilities');

// 固定到当前安装版本：避免每次 agent 会话都去执行 npm 上的任意 latest。
let PKG_VERSION = '0.0.0';
try { PKG_VERSION = require('../package.json').version; } catch (_) {}
const MCP_ARGS = ['npx', '-y', `srvprice-client@${PKG_VERSION}`, 'mcp', 'serve'];

function which(name) {
  try {
    const r = cp.spawnSync(process.platform === 'win32' ? 'where' : 'which',
                           [name], { encoding: 'utf8', timeout: 5000 });
    return r.status === 0 && String(r.stdout || '').trim() !== '';
  } catch (_) {
    return false;
  }
}

function detectAgents() {
  const home = os.homedir();
  return {
    claude_code: fs.existsSync(path.join(home, '.claude')) || which('claude'),
    codex: fs.existsSync(path.join(home, '.codex')) || which('codex'),
    workbuddy: ['/.workbuddy', '/.work-buddy', '/.workbuddy-cli']
      .some((d) => fs.existsSync(path.join(home, d))),
  };
}

function claudeBin() {
  // Windows 上 npm 全局 bin 是 claude.cmd；直接 spawn 'claude' 会 ENOENT。
  return process.platform === 'win32' ? 'claude.cmd' : 'claude';
}

function spawnClaude(argv, timeout) {
  // Windows 的 claude 是 .cmd，Node 的 spawnSync 对 .cmd 必须走 shell，否则 ENOENT。
  return cp.spawnSync(claudeBin(), argv, {
    encoding: 'utf8', timeout, shell: process.platform === 'win32',
  });
}

function claudeMcpAdd() {
  const addArgs = ['mcp', 'add', '--scope', 'user', 'srvprice', '--', ...MCP_ARGS];
  let add = spawnClaude(addArgs, 60000);
  if (add.status !== 0) {
    // 只有 add 失败时才尝试清理同名旧条目；不先删，避免 add 失败留下空配置。
    const rm = spawnClaude(['mcp', 'remove', '--scope', 'user', 'srvprice'], 30000);
    if (rm.status === 0) add = spawnClaude(addArgs, 60000);
  }
  const ok = add.status === 0;
  return {
    installed: ok,
    ok,
    status: add.status,
    stderr: String(add.stderr || (add.error && add.error.message) || '').slice(0, 500),
    command: `claude mcp add --scope user srvprice -- ${MCP_ARGS.join(' ')}`,
  };
}

function run({ project, force, yes } = {}) {
  const skill = skilllib.install({ project, force });
  const agents = detectAgents();
  const manual = {
    claude_code: `claude mcp add --scope user srvprice -- ${MCP_ARGS.join(' ')}`,
    codex: `在 Codex 的 MCP 配置里加入：${MCP_ARGS.join(' ')}`,
    workbuddy: `在 WorkBuddy 的 MCP 设置里加入：${MCP_ARGS.join(' ')}`,
  };
  let mcp = { installed: false, ok: false, status: null, stderr: '',
              command: manual.claude_code };
  if (yes && agents.claude_code && which('claude')) {
    mcp = claudeMcpAdd();
  }
  return {
    ok: !!skill.ok,
    registry: { version: capabilities.version(), hash: capabilities.hash() },
    skill,
    agents,
    mcp,
    manual,
    next: yes ? [] : ['确认后运行：srvprice-client init --yes'],
  };
}

module.exports = { run, detectAgents };
