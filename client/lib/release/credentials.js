'use strict';

// 发布线凭据：vault 是唯一真源。
// - 写：vault-add 走 stdin（值不进 argv/日志）
// - 读：父进程用 vault-cli run 把条目注入子进程 env 后重执行本命令
// - 展示：scrub 把已加载的密钥值替换成 [redacted]

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('../config');
const vault = require('../vault');

const ITEMS = {
  githubToken: 'GITHUB_RELEASE_TOKEN',
  wecomWebhook: 'WECOM_RELEASE_WEBHOOK_URL',
  feishuAppId: 'FEISHU_RELEASE_APP_ID',
  feishuAppSecret: 'FEISHU_RELEASE_APP_SECRET',
  feishuChatId: 'FEISHU_RELEASE_CHAT_ID',
};

const MARKER = '__SRVPRICE_RELEASE_MATERIALIZED';
// vault 的 srv.run 用 baseEnv() 起子进程，不会透传父进程 env；
// 因此“已注入”状态必须放在子进程命令行里，才能跨 vault 层可靠传递。
const ARG_MARKER = '--__srvprice-release-materialized';

function isMaterialized() {
  return process.env[MARKER] === '1' || process.argv.includes(ARG_MARKER);
}

// 一次列全，避免每个条目都 spawn 一次 vault-cli。
function checkItems(names) {
  const all = vault.listItems();
  const have = new Set(all.map((i) => i.name));
  return names.map((name) => ({ name, exists: have.has(name) }));
}

function envValue(name) {
  return process.env[name] || '';
}

// 父进程：若当前不是 vault 子进程，则用 vault-cli run 注入所需条目后重执行。
// 返回 { ok, code, skipped }；skipped=true 表示已在子进程里，应继续执行。
function materialize(names, argv, opts = {}) {
  if (isMaterialized()) return { ok: true, skipped: true };
  const unique = [...new Set(names.filter(Boolean))];
  if (!unique.length) return { ok: true, skipped: true };
  const cli = opts.vaultCli || vault.vaultCli();
  const bin = opts.bin || process.argv[1];
  const quote = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  const childArgv = [...argv, ARG_MARKER];
  const command = [process.execPath, bin, ...childArgv].map(quote).join(' ');
  const r = spawnSync(process.execPath, [cli, 'run', unique.join(','), command], {
    stdio: 'inherit',
    windowsHide: true,
    env: Object.assign({}, process.env, { [MARKER]: '1' }),
  });
  return {
    ok: r.status === 0,
    code: r.status == null ? 1 : r.status,
    error: r.error ? r.error.message : null,
  };
}

function scrub(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const s of secrets || []) {
    const v = String(s || '');
    if (v.length < 6) continue;
    out = out.split(v).join('[redacted]');
  }
  return out;
}

function loadedSecrets(names) {
  return (names || []).map((n) => envValue(n)).filter(Boolean);
}

function oauthMetaFile() {
  return path.join(cfg.appDir(), 'release-oauth.json');
}

function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readOauthMeta() {
  try { return JSON.parse(fs.readFileSync(oauthMetaFile(), 'utf8')); } catch (_) { return {}; }
}

function writeOauthMeta(patch) {
  const next = Object.assign({}, readOauthMeta(), patch, { updated_at: new Date().toISOString() });
  atomicWriteJson(oauthMetaFile(), next);
  return next;
}

module.exports = {
  ITEMS,
  MARKER,
  isMaterialized,
  checkItems,
  envValue,
  materialize,
  scrub,
  loadedSecrets,
  oauthMetaFile,
  readOauthMeta,
  writeOauthMeta,
};
