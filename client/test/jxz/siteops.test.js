'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeBackend } = require('./fake-backend');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-siteops-test-'));
process.env.JXZ_CLIENT_STATE_DIR = tmp;

const S = require('../../lib/jxz/state');
const R = require('../../lib/jxz/runner');
const A = require('../../lib/jxz/actrunner');
const SO = require('../../lib/jxz/siteops');
const { makeApi } = require('../../lib/jxz/api');

function writeWpConfig() {
  S.writeJson(path.join(tmp, 'config.json'), {
    servers: { srv1: { host: '203.0.113.9', user: 'root', port: 22, web_root: '/var/www/shop', snapshot_dir: '/var/backups/jxz' } },
    sites: { site_wp: { kind: 'wordpress', server_ref: 'srv1' } },
  });
}

test('wp update：SSH 固定脚本 → 解析回执 → 回报 update-report(ok)', async (t) => {
  writeWpConfig();
  const calls = [];
  const sshExec = (server, cmd, opts) => {
    calls.push({ server, cmd, stdin: opts.stdin || '' });
    return { status: 0, stdout: '[jxz] backup\n{"snapshot_id":"snap_upd_1","from_version":"core:7.2.1;plugins:aaaa","to_version":"core:7.2.4;plugins:bbbb"}\n' };
  };
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await SO.runWpUpdate({ siteId: 'site_wp', api, deps: { sshExec } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.backup_ref, 'snap_upd_1');
  assert.equal(out.from_version, 'core:7.2.1;plugins:aaaa');
  assert.equal(out.to_version, 'core:7.2.4;plugins:bbbb');
  assert.equal(out.evidence_ref, 'ssh:update:site_wp:snap_upd_1');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].stdin.includes('wpj core update'));
  assert.ok(calls[0].stdin.includes('wpj plugin update --all'));
  assert.ok(calls[0].stdin.includes('wpj core verify-checksums'));
  assert.ok(calls[0].stdin.includes('memory_limit=512M'));
  assert.ok(calls[0].stdin.includes('--allow-root'));
  assert.ok(calls[0].cmd.includes("JXZ_WEB_ROOT='/var/www/shop'"));
  assert.ok(calls[0].cmd.includes("JXZ_SNAPSHOT_DIR='/var/backups/jxz'"));
  const rep = be.calls.filter((c) => c.path === '/api/client/sites/site_wp/update-report');
  assert.equal(rep.length, 1);
  assert.equal(rep[0].body.result, 'ok');
  assert.equal(rep[0].body.backup_ref, 'snap_upd_1');
  assert.equal(rep[0].body.evidence_ref, 'ssh:update:site_wp:snap_upd_1');
  assert.ok(!/password|passwd|secret/i.test(JSON.stringify(rep[0].body)));
});

test('wp update 失败 → 回报 update-report(failed)（带 evidence_ref 与 unknown 版本）', async (t) => {
  writeWpConfig();
  const sshExec = () => ({ status: 1, stderr: 'WP_CLI_MISSING: 目标机没有 wp-cli' });
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await SO.runWpUpdate({ siteId: 'site_wp', api, deps: { sshExec } });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'script_failed');
  assert.ok(out.message.includes('WP_CLI_MISSING'));
  const rep = be.calls.filter((c) => c.path.endsWith('/update-report')).pop();
  assert.equal(rep.body.result, 'failed');
  assert.equal(rep.body.from_version, 'unknown');
  assert.ok(rep.body.evidence_ref.startsWith('ssh:update_failed:site_wp:'));
});

test('未配置 wp 站点 → 明确失败不回报；dry-run 不连 SSH 不回报', async (t) => {
  writeWpConfig();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await SO.runWpUpdate({ siteId: 'site_unknown', api });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'wp_site_not_configured');
  assert.equal(out.reported, false);
  assert.equal(be.calls.length, 0);

  let sshCalled = false;
  const dry = await SO.runWpUpdate({ siteId: 'site_wp', api, dryRun: true,
    deps: { sshExec: () => { sshCalled = true; return { status: 0, stdout: '{}' }; } } });
  assert.equal(dry.ok, true);
  assert.equal(dry.dry_run, true);
  assert.equal(sshCalled, false);
  assert.equal(be.calls.length, 0);
});

test('restore drill：备份解到临时目录校验 → 回报 restore-drill-report；坏引用/脚本失败如实回报', async (t) => {
  writeWpConfig();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });

  const seen = [];
  const sshExec = (server, cmd, opts) => {
    seen.push({ cmd, stdin: opts.stdin || '' });
    return { status: 0, stdout: '{"ok":true,"restored_files":12,"has_wp_config":true}\n' };
  };
  const out = await SO.runWpRestoreDrill({ siteId: 'site_wp', backupRef: 'snap_upd_1.tar.gz', api, deps: { sshExec } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.restored_files, 12);
  assert.equal(out.has_wp_config, true);
  assert.equal(out.evidence_ref, 'ssh:drill:site_wp:snap_upd_1.tar.gz:files=12');
  assert.ok(seen[0].stdin.includes('JXZ_BACKUP_REF'));
  assert.ok(seen[0].cmd.includes("JXZ_BACKUP_REF='snap_upd_1.tar.gz'"));
  const rep = be.calls.filter((c) => c.path === '/api/client/sites/site_wp/restore-drill-report');
  assert.equal(rep.length, 1);
  assert.equal(rep[0].body.result, 'ok');
  assert.equal(rep[0].body.backup_ref, 'snap_upd_1.tar.gz');

  // 带路径的 backup_ref 直接拒绝，不连 SSH
  const bad = await SO.runWpRestoreDrill({ siteId: 'site_wp', backupRef: '../../etc/passwd', api, deps: { sshExec } });
  assert.equal(bad.ok, false);
  assert.equal(bad.failure_class, 'bad_backup_ref');
  assert.equal(seen.length, 1);

  // 脚本失败 → 回报 failed
  const outFail = await SO.runWpRestoreDrill({ siteId: 'site_wp', backupRef: 'snap_missing',
    api, deps: { sshExec: () => ({ status: 42, stderr: 'BACKUP_NOT_FOUND' }) } });
  assert.equal(outFail.ok, false);
  const repFail = be.calls.filter((c) => c.path.endsWith('/restore-drill-report')).pop();
  assert.equal(repFail.body.result, 'failed');
  assert.equal(repFail.body.backup_ref, 'snap_missing');
});

test('action-do site_auto_update_apply（WordPress 站点）：备份→更新→同时回报 action 与 update-report', async (t) => {
  writeWpConfig();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const sshExec = () => ({ status: 0,
    stdout: '{"snapshot_id":"snap_upd_9","from_version":"core:7.2.1;plugins:1111","to_version":"core:7.2.4;plugins:2222"}\n' });
  const out = await A.runAction({ api, deps: { sshExec }, action: { id: 'act_wp_upd', kind: 'site_auto_update_apply',
    payload: { site_id: 'site_wp', desired: 'enable' } } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.target, 'wordpress');
  assert.equal(out.backup_ref, 'snap_upd_9');
  assert.equal(out.reported, true);
  const upd = be.calls.filter((c) => c.path.endsWith('/update-report'));
  assert.equal(upd.length, 1);
  assert.equal(upd[0].body.result, 'ok');
  assert.equal(upd[0].body.backup_ref, 'snap_upd_9');
  const rep = be.calls.filter((c) => c.path.endsWith('/actions/act_wp_upd/report')).pop();
  assert.equal(rep.body.status, 'done');
  assert.equal(rep.body.result.applied, true);
  assert.equal(rep.body.result.backup_ref, 'snap_upd_9');
  assert.equal(rep.body.result.from_version, 'core:7.2.1;plugins:1111');
  assert.equal(rep.body.result.update_reported, true);
  assert.ok(be.calls.some((c) => c.path.endsWith('/actions/act_wp_upd/ack')));
});

test('action-do site_auto_update_apply（WordPress）失败：回报 action failed + update-report failed', async (t) => {
  writeWpConfig();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await A.runAction({ api, deps: { sshExec: () => ({ status: 1, stderr: 'verify-checksums failed' }) },
    action: { id: 'act_wp_upd2', kind: 'site_auto_update_apply', payload: { site_id: 'site_wp', desired: 'enable' } } });
  assert.equal(out.ok, false);
  const rep = be.calls.filter((c) => c.path.endsWith('/actions/act_wp_upd2/report')).pop();
  assert.equal(rep.body.status, 'failed');
  assert.ok(rep.body.evidence_ref.includes('ssh:update_failed'));
  assert.equal(rep.body.result.applied, false);
});
