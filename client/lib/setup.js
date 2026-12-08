'use strict';

// 一次性安装：目录、配置、token、扩展副本、flows 副本、skill。
// 只写当前用户目录，不申请管理员权限，不触碰浏览器账号态。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const userconfig = require('./userconfig');
const secrets = require('./secrets');
const skill = require('./skill');

function packageRoot() {
  return path.join(__dirname, '..');
}

function copyDir(src, dest, { force = false } = {}) {
  if (!fs.existsSync(src)) return { ok: false, error: '源目录不存在：' + src };
  const exists = fs.existsSync(dest);
  if (exists && !force) return { ok: true, skipped: true, dest };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (exists && force) fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
  return { ok: true, dest };
}

function verifyExtension(dir) {
  const manifestPath = path.join(dir, 'manifest.json');
  const bundle = path.join(dir, 'dist', 'background', 'index.js');
  if (!fs.existsSync(manifestPath) || !fs.existsSync(bundle)) {
    return { ok: false, error: '扩展不完整' };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const text = fs.readFileSync(bundle, 'utf8');
  const patched = text.includes('/*srvprice-patch:2*/');
  return { ok: true, version: manifest.version, patched, dir };
}

function flowVersion(file) {
  try { return Number(JSON.parse(fs.readFileSync(file, 'utf8')).version) || 0; } catch (_) { return 0; }
}

function flowStatus(file) {
  try { return String(JSON.parse(fs.readFileSync(file, 'utf8')).status || 'draft'); } catch (_) { return 'draft'; }
}

function syncFlows({ force = false } = {}) {
  const src = path.join(packageRoot(), 'flows');
  const dest = userconfig.load().flows.dir;
  fs.mkdirSync(dest, { recursive: true });
  let copied = 0;
  for (const name of fs.readdirSync(src)) {
    if (!/\.json$/.test(name)) continue;
    const to = path.join(dest, name);
    if (fs.existsSync(to) && !force) {
      // 版本化升级：用户手工 promote 成 active 的 flow 不覆盖（避免未验证新步骤被自动跑）
      const localV = flowVersion(to);
      const pkgV = flowVersion(path.join(src, name));
      if (pkgV <= localV || flowStatus(to) === 'active') continue;
    }
    fs.copyFileSync(path.join(src, name), to);
    copied += 1;
  }
  return { ok: true, dir: dest, copied };
}

function run({ force = false, noSkill = false, projectSkill = false } = {}) {
  cfg.ensureDir(cfg.appDir());
  const conf = userconfig.ensure();
  const bridgeToken = cfg.ensureToken();
  const mcpToken = secrets.ensureMcpToken();

  const extCopy = copyDir(path.join(packageRoot(), 'extension'),
    path.join(userconfig.home(), 'extension'), { force });
  const ext = extCopy.ok ? verifyExtension(path.join(userconfig.home(), 'extension'))
    : { ok: false, error: extCopy.error };

  // 用户目录里若还是旧版本/未打补丁，强制覆盖一次
  if (ext.ok && (!ext.patched || ext.version !== require(path.join(packageRoot(), 'package.json')).version)) {
    const again = copyDir(path.join(packageRoot(), 'extension'),
      path.join(userconfig.home(), 'extension'), { force: true });
    if (again.ok) Object.assign(ext, verifyExtension(path.join(userconfig.home(), 'extension')));
  }

  const flows = syncFlows({ force });
  const sk = noSkill ? { ok: true, skipped: true } : skill.install({ project: projectSkill, force });

  return {
    ok: !!(bridgeToken && mcpToken && ext.ok && flows.ok && sk.ok),
    home: userconfig.home(),
    config: userconfig.configFile(),
    bridge_token: !!bridgeToken,
    mcp_token: !!mcpToken,
    extension: ext,
    flows,
    skill: sk,
    node_id: conf.publisher.node_id,
    account_ids: conf.publisher.account_ids,
  };
}

module.exports = { run, syncFlows, verifyExtension, copyDir, packageRoot };
