'use strict';

// WordPress 站点运维动作（经 SSH 在用户自己的服务器上跑固定脚本）：
// - runWpUpdate：备份快照 → wp core update/update-db → 插件更新 → verify-checksums → 回报 update-report；
// - runWpRestoreDrill：把备份解到临时隔离目录校验能恢复（不动线上）→ 回报 restore-drill-report。
// 站点映射来自 config.json：sites.<site_id> = {"kind":"wordpress","server_ref":"srv1"}（或直接给 host/user）。
// 红线：口令不进日志/证据；脚本只做备份/更新/校验，不碰登录/付款等人工门。

const fs = require('fs');
const path = require('path');
const R = require('./runner');

function wpSiteFor(config, siteId) {
  const s = (config && config.sites && config.sites[siteId]) || null;
  if (!s) return null;
  const servers = (config && config.servers) || {};
  let server = null;
  if (s.server_ref && servers[s.server_ref]) server = Object.assign({}, servers[s.server_ref]);
  else if (s.host) server = Object.assign({}, servers.default || {}, s);
  else if (s.kind === 'wordpress' && servers.default) server = Object.assign({}, servers.default);
  if (!server || !server.host) return null;
  return Object.assign({}, server, {
    site_id: siteId,
    web_root: s.web_root || server.web_root || '/var/www/jxz-site',
    snapshot_dir: s.snapshot_dir || server.snapshot_dir || '/var/backups/jxz',
  });
}

function runRemoteScript(server, scriptText, envVars, deps) {
  const sshExec = (deps && deps.sshExec !== undefined) ? deps.sshExec : R.defaultSshExec;
  if (!sshExec) return { ok: false, failure_class: 'ssh_unavailable', message: '本机没有 ssh 可执行。' };
  let prefix;
  try {
    prefix = Object.entries(envVars).map(([k, v]) => `${k}='${R.safeEnvVal(v, k)}'`).join(' ');
  } catch (e) {
    return { ok: false, failure_class: 'bad_env', message: e.message };
  }
  let r;
  try {
    r = sshExec(server, `${prefix} bash -s`, { timeoutMs: 900000, stdin: scriptText });
  } catch (e) {
    return { ok: false, failure_class: 'ssh_error', message: String(e && e.message || e) };
  }
  if (!r || r.error || r.status !== 0) {
    const tail = String((r && (r.stderr || r.stdout)) || (r && r.error && r.error.message) || '').trim().slice(-400);
    return { ok: false, failure_class: 'script_failed', message: tail || ('exit ' + (r && r.status)), exit_code: r && r.status };
  }
  const last = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  try {
    return { ok: true, parsed: JSON.parse(last) };
  } catch (_) {
    return { ok: false, failure_class: 'bad_script_output', message: '脚本输出不是 JSON：' + last.slice(0, 120) };
  }
}

async function runWpUpdate({ siteId, api, config, dryRun = false, deps = {} } = {}) {
  const cfg = config || R.loadConfig();
  const site = wpSiteFor(cfg, siteId);
  if (!site) {
    return { ok: false, site_id: siteId, failure_class: 'wp_site_not_configured', reported: false,
      message: `站点 ${siteId} 没配成 WordPress/SSH 站点：在 config.json 的 sites.${siteId} 配 {"kind":"wordpress","server_ref":"..."}。` };
  }
  const scriptText = fs.readFileSync(path.join(R.PIPELINE_DIR, 'scripts', 'wp_woocommerce_update.sh'), 'utf8');
  const env = { JXZ_WEB_ROOT: site.web_root, JXZ_SNAPSHOT_DIR: site.snapshot_dir };
  if (dryRun) return { ok: true, dry_run: true, site_id: siteId, kind: 'wordpress_update', host: site.host, env };
  const res = runRemoteScript(site, scriptText, env, deps);
  if (!res.ok) {
    const body = { result: 'failed', from_version: 'unknown', to_version: 'unknown',
      evidence_ref: `ssh:update_failed:${siteId}:${res.failure_class}` };
    const update_report = api ? await api.updateReport(siteId, body).catch((e) => ({ error: e.message })) : { skipped: true };
    return { ok: false, site_id: siteId, failure_class: res.failure_class, message: res.message,
      evidence_ref: body.evidence_ref, reported: !!api, update_report };
  }
  const p = res.parsed || {};
  const snapshot = p.snapshot_id || null;
  const evidence_ref = `ssh:update:${siteId}:${snapshot || 'nosnap'}`;
  const body = { result: 'ok', from_version: p.from_version || 'unknown', to_version: p.to_version || 'unknown',
    backup_ref: snapshot, evidence_ref };
  const update_report = api ? await api.updateReport(siteId, body).catch((e) => ({ error: e.message })) : { skipped: true };
  return { ok: true, site_id: siteId, kind: 'wordpress_update', backup_ref: snapshot,
    from_version: body.from_version, to_version: body.to_version, evidence_ref,
    reported: !!api, update_report };
}

async function runWpRestoreDrill({ siteId, backupRef, api, config, dryRun = false, deps = {} } = {}) {
  const cfg = config || R.loadConfig();
  const site = wpSiteFor(cfg, siteId);
  if (!site) {
    return { ok: false, site_id: siteId, failure_class: 'wp_site_not_configured', reported: false,
      message: `站点 ${siteId} 没配成 WordPress/SSH 站点（config.json 的 sites.${siteId}）。` };
  }
  const ref = String(backupRef || '');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(ref)) {
    return { ok: false, site_id: siteId, failure_class: 'bad_backup_ref', reported: false,
      message: 'backup_ref 只能是快照名（如 snap_... 或 snap_....tar.gz），不能带路径。' };
  }
  const scriptText = fs.readFileSync(path.join(R.PIPELINE_DIR, 'scripts', 'wp_restore_drill.sh'), 'utf8');
  const env = { JXZ_SNAPSHOT_DIR: site.snapshot_dir, JXZ_BACKUP_REF: ref };
  if (dryRun) return { ok: true, dry_run: true, site_id: siteId, kind: 'wordpress_restore_drill', host: site.host, env };
  const res = runRemoteScript(site, scriptText, env, deps);
  if (!res.ok) {
    const body = { result: 'failed', backup_ref: ref, evidence_ref: `ssh:drill_failed:${siteId}:${res.failure_class}` };
    const report = api ? await api.restoreDrillReport(siteId, body).catch((e) => ({ error: e.message })) : { skipped: true };
    return { ok: false, site_id: siteId, failure_class: res.failure_class, message: res.message,
      evidence_ref: body.evidence_ref, reported: !!api, report };
  }
  const p = res.parsed || {};
  const evidence_ref = `ssh:drill:${siteId}:${ref}:files=${p.restored_files}`;
  const body = { result: 'ok', backup_ref: ref, evidence_ref };
  const report = api ? await api.restoreDrillReport(siteId, body).catch((e) => ({ error: e.message })) : { skipped: true };
  return { ok: true, dry_run: false, site_id: siteId, backup_ref: ref,
    restored_files: p.restored_files, has_wp_config: !!p.has_wp_config, evidence_ref,
    reported: !!api, report };
}

module.exports = { wpSiteFor, runRemoteScript, runWpUpdate, runWpRestoreDrill };
