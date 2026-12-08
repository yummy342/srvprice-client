'use strict';

// csdn-article-sync-mcp 子进程管理。
//
// 它是 stdio MCP server，stdin 关闭即退出 —— 必须保持 stdin 管道打开。
// 优先用依赖里的 dist/index.js 直接 spawn；解析不到时回退 `npx -y`。
// 只负责启动/重启/探活，不打印 token。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const ports = require('./ports');

// 子进程只继承运行必需的环境变量（凭据一律显式传入）。
const ENV_KEEP = [
  'PATH', 'Path', 'PATHEXT', 'COMSPEC', 'ComSpec', 'SystemRoot', 'SYSTEMROOT', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'LANG', 'LC_ALL',
];

function minimalEnv(extra = {}) {
  const out = {};
  for (const k of ENV_KEEP) if (process.env[k] !== undefined) out[k] = process.env[k];
  return Object.assign(out, extra);
}

function resolveEntry() {
  if (process.env.CSDN_MCP_ENTRY && fs.existsSync(process.env.CSDN_MCP_ENTRY)) {
    return process.env.CSDN_MCP_ENTRY;
  }
  const tries = ['csdn-article-sync-mcp/dist/index.js', 'csdn-article-sync-mcp'];
  for (const t of tries) {
    try { return require.resolve(t); } catch (_) { /* 继续 */ }
  }
  return '';
}

class McpServer {
  constructor({ port, token, logFile, packageName = 'csdn-article-sync-mcp', version = '1.0.1' }) {
    this.port = Number(port);
    this.token = String(token || '');
    this.logFile = logFile;
    this.packageName = packageName;
    this.version = version;
    this.proc = null;
    this.stdin = null;
    this.stopping = false;
    this.restarts = 0;
    this.lastError = '';
    this.startedAt = 0;
    this._timer = null;
    this._log = null;
  }

  url() { return `http://127.0.0.1:${this.port}`; }

  log(line) {
    try {
      if (!this._log && this.logFile) {
        fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
        try {
          if (fs.statSync(this.logFile).size > 10 * 1024 * 1024) {
            fs.renameSync(this.logFile, this.logFile + '.1');
          }
        } catch (_) {}
        this._log = fs.createWriteStream(this.logFile, { flags: 'a' });
      }
      if (this._log) this._log.write(`[${new Date().toISOString()}] ${line}\n`);
    } catch (_) {}
  }

  start() {
    if (this.proc) return { ok: true, already: true };
    this.stopping = false;
    // 最小环境：不要把 PUBLISHER_TOKEN 等凭据继承给第三方 MCP 包。
    const env = minimalEnv({
      CSDN_PUBLISH_MCP_TOKEN: this.token,
      CSDN_PUBLISH_MCP_PORT: String(this.port),
    });
    const entry = resolveEntry();
    let cmd;
    let args;
    if (entry) {
      cmd = process.execPath;
      args = [entry];
    } else {
      cmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      args = ['-y', `${this.packageName}@${this.version}`];
    }
    this.log(`spawn ${cmd} ${args.join(' ')} (port ${this.port})`);
    // Windows 上 .cmd/.bat 不能直接 spawn（EINVAL），必须经 cmd.exe /c。
    const isCmdShim = /\.(cmd|bat)$/i.test(cmd);
    const realCmd = isCmdShim ? (process.env.ComSpec || 'cmd.exe') : cmd;
    const realArgs = isCmdShim ? ['/d', '/s', '/c', cmd, ...args] : args;
    const child = spawn(realCmd, realArgs, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this.stdin = child.stdin; // 保持引用 = 保持管道打开
    this.startedAt = Date.now();
    child.stdout.on('data', (b) => this.log('[mcp] ' + String(b).trimEnd()));
    child.stderr.on('data', (b) => this.log('[mcp!] ' + String(b).trimEnd()));
    child.on('error', (e) => { this.lastError = e.message; this.log('spawn error: ' + e.message); });
    child.on('exit', (code, signal) => {
      this.log(`exit code=${code} signal=${signal || ''}`);
      this.proc = null;
      this.stdin = null;
      if (!this.stopping) this.scheduleRestart();
    });
    return { ok: true, entry: entry || null, pid: child.pid };
  }

  scheduleRestart() {
    if (this.stopping) return;
    this.restarts += 1;
    const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(this.restarts - 1, 5)));
    this.log(`restart in ${delay}ms`);
    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this.stopping) this.start();
    }, delay);
  }

  async status(timeoutMs = 2500) {
    const r = await ports.httpJson(`${this.url()}/mcp-bridge/status`, {
      token: this.token, timeoutMs,
    });
    if (!r) return { up: false, connected: false, error: this.lastError || 'unreachable' };
    if (!r.ok) return { up: true, connected: false, status: r.status };
    return { up: true, connected: !!(r.json && r.json.connected), instanceId: r.json && r.json.instanceId };
  }

  async waitUp({ timeoutMs = 20000 } = {}) {
    const got = await ports.waitFor(async () => {
      const s = await this.status(1500);
      return s.up ? s : null;
    }, { timeoutMs, intervalMs: 400 });
    return got || { up: false, connected: false, error: 'MCP 未在超时内启动' };
  }

  stop() {
    this.stopping = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    try { if (this.stdin) this.stdin.end(); } catch (_) {}
    try { if (this.proc) this.proc.kill(); } catch (_) {}
    this.proc = null;
    this.stdin = null;
  }
}

function createMcpServer(opts) {
  return new McpServer(opts);
}

module.exports = { createMcpServer, McpServer, resolveEntry };
