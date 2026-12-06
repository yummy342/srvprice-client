#!/usr/bin/env node
'use strict';

// 平台 CLI 集成安装器：按 data/platform-clis.json 安装缺失的官方 CLI。
// 默认只装 npm/pip；二进制/远程安装脚本需 --scripts 显式允许。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MANIFEST = path.join(__dirname, '..', 'data', 'platform-clis.json');

function loadManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
}

function hasCmd(cmd) {
  if (!cmd || cmd === 'npx') return false;
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(probe, [cmd], { encoding: 'utf8', timeout: 10000 });
  if (r.status === 0) return true;
  // 新装 CLI 的目录可能尚未进入当前进程 PATH
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  if (exts.some((e) => fs.existsSync(path.join(localBin, cmd + e)))) return true;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    if (fs.existsSync(path.join(process.env.LOCALAPPDATA, 'aihubmix', 'bin', cmd + '.exe'))) return true;
  }
  return false;
}

function nodeSatisfies(spec) {
  const m = /^>=\s*(\d+)(?:\.(\d+))?/.exec(String(spec || ''));
  if (!m) return true;
  const cur = String(process.versions.node || '').split('.').map(Number);
  const reqMajor = Number(m[1]);
  const reqMinor = Number(m[2] || 0);
  return cur[0] > reqMajor || (cur[0] === reqMajor && (cur[1] || 0) >= reqMinor);
}

function runCmd(cmd, args, timeoutMs = 300000, opts = {}) {
  const shell = opts.shell !== undefined ? opts.shell : (process.platform === 'win32');
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, shell, env: opts.env });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: String(r.stdout || '').slice(-800),
    stderr: String(r.stderr || '').slice(-800),
    error: r.error ? String(r.error.message || r.error) : ''
  };
}

function runScript(url) {
  if (!/^https:\/\//i.test(String(url || ''))) return { ok: false, error: 'install script must be https' };
  if (process.platform === 'win32' && /\.ps1($|\?)/i.test(url)) {
    // 不能走 cmd.exe（会把未加引号的 | 当管道拆掉）；PowerShell 里用单引号包 URL
    const quoted = String(url).replace(/'/g, "''");
    return runCmd('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `irm '${quoted}' | iex`], 300000, { shell: false });
  }
  if (process.platform !== 'win32' && /\.sh($|\?)/i.test(url)) {
    const quoted = String(url).replace(/"/g, '\\"');
    return runCmd('bash', ['-lc', `curl -fsSL "${quoted}" | bash`], 300000, { shell: false });
  }
  return { ok: false, error: `install script not supported on ${process.platform}: ${url}` };
}

function installNpmPrefix(ins) {
  const prefix = String(ins.prefix || '').replace(/%LOCALAPPDATA%/gi, process.env.LOCALAPPDATA || '');
  if (!prefix) return { ok: false, error: 'prefix missing' };
  const r = runCmd(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['i', '-g', ins.name, '--prefix', prefix]);
  if (!r.ok) return r;
  const target = path.join(prefix, ins.target || '');
  const binDir = path.join(os.homedir(), '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, ins.bin + '.cmd'), '@ECHO off\r\nnode "' + target + '" %*\r\n');
  fs.writeFileSync(path.join(binDir, ins.bin), '#!/bin/sh\nexec node "' + target.replace(/\\/g, '/') + '" "$@"\n');
  return { ok: true, stdout: 'wrapped ' + ins.bin };
}

function npmPrefix() {
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'],
    { encoding: 'utf8', timeout: 30000, shell: process.platform === 'win32' });
  return String(r.stdout || '').trim();
}

function kimiShimmed() {
  const dir = npmPrefix();
  if (!dir) return false;
  for (const f of ['kimi', 'kimi.cmd', 'kimi.ps1']) {
    try { if (fs.readFileSync(path.join(dir, f), 'utf8').includes('node@22')) return true; } catch (_) {}
  }
  return false;
}

function nodeOkFor(p, c) {
  const req = c && c.requires_node;
  if (!req) return true;
  if (nodeSatisfies(req)) return true;
  return !!(p && p.id === 'kimi' && kimiShimmed());
}

// Kimi 的 npm 包要求 Node >=22.19；低版本 Node 上把 shim 指向 npx node@22。
function patchKimiShim(ins = {}) {
  const dir = npmPrefix();
  if (!dir) return 'no_npm_prefix';
  const name = String(ins.name || '@moonshot-ai/kimi-code');
  const entry = String(ins.entry || 'dist/main.mjs');
  const target = path.join(dir, 'node_modules', ...name.split('/'), ...entry.split('/'));
  const backup = (p) => { try { if (fs.existsSync(p) && !fs.existsSync(p + '.bak-srvprice-node22')) fs.copyFileSync(p, p + '.bak-srvprice-node22'); } catch (_) {} };
  const sh = path.join(dir, 'kimi');
  backup(sh);
  fs.writeFileSync(sh, '#!/bin/sh\nexec npx -y node@22 "' + target.replace(/\\/g, '/') + '" "$@"\n');
  const cmd = path.join(dir, 'kimi.cmd');
  backup(cmd);
  fs.writeFileSync(cmd, '@ECHO off\r\nnpx -y node@22 "' + target + '" %*\r\n');
  const ps1 = path.join(dir, 'kimi.ps1');
  backup(ps1);
  fs.writeFileSync(ps1, [
    '#!/usr/bin/env pwsh',
    'if ($MyInvocation.ExpectingInput) {',
    '  $input | & "npx.cmd" -y node@22 "' + target + '" $args',
    '} else {',
    '  & "npx.cmd" -y node@22 "' + target + '" $args',
    '}',
    'exit $LASTEXITCODE',
    ''
  ].join('\n'));
  return 'node22';
}

function list() {
  const m = loadManifest();
  return {
    total: m.platforms.length,
    items: m.platforms.map((p) => ({
      id: p.id, label: p.label,
      status: (p.cli && p.cli.status) || 'unknown',
      command: (p.cli && p.cli.command) || null,
      installed: !!(p.cli && p.cli.command && hasCmd(p.cli.command)),
      node_ok: nodeOkFor(p, p.cli),
      usable: !!(p.cli && p.cli.command && hasCmd(p.cli.command) && nodeOkFor(p, p.cli)),
      install: (p.cli && p.cli.install) || null
    }))
  };
}

function runInstaller(opts = {}) {
  const m = loadManifest();
  const only = opts.only ? new Set(String(opts.only).split(',').map((s) => s.trim()).filter(Boolean)) : null;
  const results = [];
  for (const p of m.platforms) {
    if (only && !only.has(p.id)) continue;
    const c = p.cli || {};
    if (!c.status || c.status === 'none') { results.push({ id: p.id, status: 'no_cli' }); continue; }
    if (c.command && hasCmd(c.command)) {
      let shim = null;
      if (c.requires_node && !nodeSatisfies(c.requires_node)) shim = patchKimiShim(c.install || {});
      results.push({ id: p.id, status: 'installed', command: c.command, shim });
      continue;
    }
    if (!c.install) {
      if (!nodeOkFor(p, c)) {
        results.push({ id: p.id, status: 'needs_node', requires_node: c.requires_node, current: process.versions.node });
      } else {
        results.push({ id: p.id, status: 'manual', command: c.command, notes: c.notes || '' });
      }
      continue;
    }
    const ins = c.install;
    if (opts.dryRun) { results.push({ id: p.id, status: 'would_install', manager: ins.manager, name: ins.name || ins.url }); continue; }
    if (ins.manager === 'npx') { results.push({ id: p.id, status: 'npx_manual', name: ins.name }); continue; }
    if (ins.manager === 'script' && !opts.scripts) { results.push({ id: p.id, status: 'skipped_scripts', url: ins.url }); continue; }
    let r;
    if (ins.manager === 'npm') r = runCmd(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['i', '-g', ins.name]);
    else if (ins.manager === 'pip') r = runCmd('python', ['-m', 'pip', 'install', ins.name]);
    else if (ins.manager === 'npm-prefix') r = installNpmPrefix(ins);
    else if (ins.manager === 'script') r = runScript(ins.url);
    else r = { ok: false, error: 'unknown manager: ' + ins.manager };
    let shim = null;
    if (r.ok && c.requires_node && !nodeSatisfies(c.requires_node)) shim = patchKimiShim(ins);
    const after = c.command ? hasCmd(c.command) : false;
    results.push({
      id: p.id,
      status: r.ok && after ? 'installed' : (r.ok ? 'installed_unverified' : 'failed'),
      manager: ins.manager,
      name: ins.name || ins.url,
      shim,
      error: r.ok ? '' : (r.error || r.stderr || 'install failed')
    });
  }
  const summary = results.reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {});
  return { summary, results };
}

function main() {
  const args = process.argv.slice(2);
  const has = (x) => args.includes(x);
  const val = (x) => { const i = args.indexOf(x); return i >= 0 ? args[i + 1] : ''; };
  if (has('--install')) {
    const r = runInstaller({ dryRun: has('--dry-run'), only: val('--only'), scripts: has('--scripts') });
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.summary.failed ? 6 : 0);
  }
  console.log(JSON.stringify(list(), null, 2));
}

if (require.main === module) main();

module.exports = { loadManifest, hasCmd, nodeSatisfies, nodeOkFor, kimiShimmed, runCmd, runScript, list, runInstaller };
