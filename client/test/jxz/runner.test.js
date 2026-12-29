'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeBackend } = require('./fake-backend');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-runner-test-'));
process.env.JXZ_CLIENT_STATE_DIR = tmp;

const S = require('../../lib/jxz/state');
const R = require('../../lib/jxz/runner');
const { makeApi } = require('../../lib/jxz/api');

function mkd(p) { fs.mkdirSync(p, { recursive: true }); return p; }

function makeAstroFixture() {
  const dir = mkd(path.join(tmp, 'fixture-site'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-site', version: '1.0.0', private: true, scripts: { build: 'node build.js' },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'build.js'),
    "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});" +
    "fs.writeFileSync('dist/index.html','<h1>fixture '+ (process.env.FIXTURE_TAG||'v1') +'</h1>');" +
    "fs.writeFileSync('dist/app.js','console.log(1);');\n");
  return dir;
}

test('hashObj 与后端 hash_obj 口径一致（sort_keys + 紧凑分隔符）', () => {
  assert.equal(R.hashObj({ b: 1, a: [{ y: 2, x: 1 }], s: '中文', n: null }),
    '445d451401baf396bda90ff5853f36a63faa79f9073eba8903944975dbd5d7fa');
});

test('static 管路：preflight → isolated_deploy（真构建 + 哈希清单 + 快照/回滚点）→ 停在 content_edit', async (t) => {
  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines'));
  const major = String(process.versions.node.split('.')[0]);
  fs.writeFileSync(path.join(pdir, 'fixture_static_v1.json'), JSON.stringify({
    ref: 'fixture_static_v1', title: 'fixture static', kind: 'static', stack: 'astro',
    pins: { node: major },
    build: { install: ['node', '-e', 'process.exit(0)'], build: ['npm', 'run', 'build'],
      out_dir: 'dist', exclude_on_copy: ['node_modules', '.git', 'dist'] },
  }));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_static_1';
  const payload = { task_id: taskId, title: 'fixture 站',
    template: { id: 'astrowind', deploy_pipeline_ref: 'fixture_static_v1' },
    target_ref: {}, done_steps: {} };
  const be = await startFakeBackend({
    flow: { id: taskId, steps: ['preflight', 'isolated_deploy', 'content_edit'] },
    pendingPayload: payload,
  });
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });

  const out = await R.runTask({ taskId, api, payload, report: true });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.pipeline_ref, 'fixture_static_v1');
  assert.deepEqual(out.steps.map((s) => s.step_key), ['preflight', 'isolated_deploy']);
  assert.ok(out.steps.every((s) => s.status === 'done' && s.reported));
  assert.equal(out.next_step, 'content_edit');
  assert.equal(out.stop_reason, 'next:content_edit');
  assert.ok(out.next_hint.includes('content_edit'));

  const prog = be.calls.filter((c) => c.path.endsWith('/progress'));
  assert.equal(prog.length, 2);
  assert.equal(prog[0].body.step_key, 'preflight');
  assert.equal(prog[0].body.evidence.ok, true);
  assert.ok(prog[0].body.evidence.checks.every((c) => c.ok));
  const dep = prog[1].body.evidence;
  assert.equal(dep.pipeline_ref, 'fixture_static_v1');
  assert.equal(dep.file_count, 2);
  assert.ok(dep.snapshot_id.startsWith('snap_'));
  assert.equal(dep.artifact_hash.length, 64);
  assert.equal(dep.rollback_point, null);
  assert.equal(out.steps[1].evidence_hash, R.hashObj(dep));

  const runDir = R.runDirFor(taskId);
  assert.ok(fs.existsSync(path.join(runDir, 'steps', 'preflight.json')));
  assert.ok(fs.existsSync(path.join(runDir, 'steps', 'isolated_deploy.json')));
  const snapDir = path.join(runDir, 'artifacts', dep.snapshot_id);
  assert.ok(fs.existsSync(path.join(snapDir, 'index.html')));
  assert.ok(fs.existsSync(path.join(snapDir, 'manifest.json')));
  assert.equal(fs.readFileSync(path.join(runDir, 'artifacts', 'current.txt'), 'utf8').trim(), dep.snapshot_id);
  // 源目录不被污染（隔离构建）
  assert.ok(!fs.existsSync(path.join(fixture, 'dist')));
  // 日志落盘
  assert.ok(fs.existsSync(path.join(runDir, 'logs', 'build.log')));
});

test('断点续跑：done_steps 里的步骤跳过，不再回报', async (t) => {
  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines2'));
  const major = String(process.versions.node.split('.')[0]);
  fs.writeFileSync(path.join(pdir, 'fixture_static_v1.json'), JSON.stringify({
    ref: 'fixture_static_v1', title: 'fixture static', kind: 'static', stack: 'astro',
    pins: { node: major },
    build: { install: ['node', '-e', 'process.exit(0)'], build: ['npm', 'run', 'build'],
      out_dir: 'dist', exclude_on_copy: ['node_modules', '.git', 'dist'] },
  }));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_static_resume';
  const payload = { task_id: taskId, title: 'fixture 站',
    template: { id: 'astrowind', deploy_pipeline_ref: 'fixture_static_v1' },
    target_ref: {}, done_steps: { preflight: 'h1', isolated_deploy: 'h2' } };
  const be = await startFakeBackend({
    flow: { id: taskId, steps: ['content_edit'] }, pendingPayload: payload,
  });
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await R.runTask({ taskId, api, payload, report: true });
  assert.equal(out.ok, true);
  assert.deepEqual(out.steps.map((s) => `${s.step_key}:${s.status}`),
    ['preflight:skipped_done', 'isolated_deploy:skipped_done']);
  assert.equal(be.calls.filter((c) => c.path.endsWith('/progress')).length, 0);
  assert.equal(out.next_step, 'content_edit');
});

test('preflight 基线不过（Node 版本低于锁定）→ 报 failed 可续，不执行部署', async (t) => {
  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines3'));
  fs.writeFileSync(path.join(pdir, 'too_new_node.json'), JSON.stringify({
    ref: 'too_new_node', title: 'too new node', kind: 'static', stack: 'astro',
    pins: { node: '99' },
    build: { build: ['npm', 'run', 'build'], out_dir: 'dist', exclude_on_copy: ['dist'] },
  }));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_fail_preflight';
  const payload = { task_id: taskId, title: 'x',
    template: { id: 'astrowind', deploy_pipeline_ref: 'too_new_node' }, target_ref: {}, done_steps: {} };
  const be = await startFakeBackend({
    flow: { id: taskId, steps: ['preflight', 'isolated_deploy', 'content_edit'] }, pendingPayload: payload,
  });
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await R.runTask({ taskId, api, payload, report: true });
  assert.equal(out.ok, false);
  assert.equal(out.stop_reason, 'failed:preflight');
  const prog = be.calls.filter((c) => c.path.endsWith('/progress'));
  assert.equal(prog.length, 1);
  assert.equal(prog[0].body.status, 'failed');
  assert.equal(prog[0].body.failure_class, 'preflight_failed');
  assert.equal(prog[0].body.retriable, true);
  assert.ok(prog[0].body.evidence.checks.some((c) => c.name === 'node_version' && c.ok === false));
  assert.ok(!fs.existsSync(path.join(R.runDirFor(taskId), 'artifacts')));
  assert.equal(be.state.heartbeatCount, 0);
});

test('静态站第二次构建保留回滚点；rollback 回到上一版', async (t) => {
  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines4'));
  const major = String(process.versions.node.split('.')[0]);
  fs.writeFileSync(path.join(pdir, 'fixture_static_v1.json'), JSON.stringify({
    ref: 'fixture_static_v1', title: 'fixture static', kind: 'static', stack: 'astro', pins: { node: major },
    build: { install: ['node', '-e', 'process.exit(0)'], build: ['npm', 'run', 'build'],
      out_dir: 'dist', exclude_on_copy: ['node_modules', '.git', 'dist'] },
  }));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_rollback';
  const mkPayload = (done) => ({ task_id: taskId, title: 'fixture 站',
    template: { id: 'astrowind', deploy_pipeline_ref: 'fixture_static_v1' }, target_ref: {}, done_steps: done || {} });

  // 第一次构建（不回报，直接跑 isolated_deploy）
  let out = await R.runTask({ taskId, payload: mkPayload(), report: false, fromStep: 'isolated_deploy', maxSteps: 1 });
  assert.equal(out.ok, true, JSON.stringify(out));
  const firstSnap = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8')).evidence.snapshot_id;

  // 改构建内容 → 第二次构建
  fs.writeFileSync(path.join(fixture, 'build.js'),
    "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<h1>v2</h1>');\n");
  out = await R.runTask({ taskId, payload: mkPayload(), report: false, fromStep: 'isolated_deploy', maxSteps: 1 });
  assert.equal(out.ok, true, JSON.stringify(out));
  const second = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8')).evidence;
  assert.notEqual(second.snapshot_id, firstSnap);
  assert.equal(second.rollback_point, firstSnap);
  assert.equal(fs.readFileSync(path.join(R.runDirFor(taskId), 'artifacts', 'current.txt'), 'utf8').trim(), second.snapshot_id);

  const rb = R.rollbackTask({ taskId });
  assert.equal(rb.ok, true);
  assert.equal(rb.rolled_back.from, second.snapshot_id);
  assert.equal(rb.rolled_back.to, firstSnap);
  assert.equal(fs.readFileSync(path.join(R.runDirFor(taskId), 'artifacts', 'current.txt'), 'utf8').trim(), firstSnap);
  // 没有更早的回滚点 → 明确报错
  assert.throws(() => R.rollbackTask({ taskId }), (e) => e.code === 'NO_ROLLBACK_POINT');
});

test('wp_woocommerce_v1：没配置服务器 → preflight 明确失败（不编造通过）', async () => {
  S.writeJson(path.join(tmp, 'config.json'), {});
  const taskId = 'task_wp_noserver';
  const payload = { task_id: taskId, title: 'shop',
    template: { id: 'astra', deploy_pipeline_ref: 'wp_woocommerce_v1' }, target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false }); // 没传 api → 不回报
  assert.equal(out.ok, false);
  assert.equal(out.stop_reason, 'failed:preflight');
  const step = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'preflight.json'), 'utf8'));
  const sc = step.evidence.checks.find((c) => c.name === 'server_config');
  assert.equal(sc.ok, false);
  assert.ok(step.message.includes('目标服务器没配置'));
});

test('wp_woocommerce_v1：注入 sshExec 走通基线预检 + 部署脚本（stdin 固定脚本；init env 来自模板包）', async () => {
  const pdir = mkd(path.join(tmp, 'pipelines5'));
  const wpDef = JSON.parse(fs.readFileSync(path.join(R.PIPELINE_DIR, 'wp_woocommerce_v1.json'), 'utf8'));
  wpDef.deploy_script = path.join(R.PIPELINE_DIR, 'scripts', 'wp_woocommerce_v1_deploy.sh');
  fs.writeFileSync(path.join(pdir, 'wp_woocommerce_v1.json'), JSON.stringify(wpDef));
  // 模板包放 pdir/templates/astra.json，init 故意用非默认值：证明 env 真的来自模板包 init 字段，
  // 不是被 runner 里写死的默认值兜住的（接线断了这里会失败）
  const astraPkg = JSON.parse(fs.readFileSync(path.join(R.PIPELINE_DIR, 'templates', 'astra.json'), 'utf8'));
  Object.assign(astraPkg.init, { wp_lang: 'zh_TW', wc_country: 'TW', wc_state: 'TW01', wc_currency: 'TWD',
    timezone: 'Asia/Taipei', wp_cron: false });
  mkd(path.join(pdir, 'templates'));
  fs.writeFileSync(path.join(pdir, 'templates', 'astra.json'), JSON.stringify(astraPkg));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir,
    servers: { srv1: { host: '203.0.113.9', user: 'root', web_root: '/var/www/shop' } } });
  const calls = [];
  const sshExec = (server, cmd, opts) => {
    calls.push({ server, cmd, hasStdin: !!(opts && opts.stdin) });
    if (/nproc/.test(cmd)) return { status: 0, stdout: '4\n' };
    if (/MemTotal/.test(cmd)) return { status: 0, stdout: '8192\n' };
    if (/df -Pm/.test(cmd)) return { status: 0, stdout: '50000\n' };
    if (/php -r/.test(cmd)) return { status: 0, stdout: '8.4.2' };
    if (/mariadb --version/.test(cmd)) return { status: 0, stdout: 'mariadb from 11.4.2-MariaDB' };
    if (/wp --version/.test(cmd)) return { status: 0, stdout: 'WP-CLI 2.11.0' };
    if (/bash -s/.test(cmd)) return { status: 0, stdout: '{"snapshot_id":"snap_1","wp_version":"7.2","woocommerce_version":"11.4.1","theme":"astra","site_lang":"zh_TW","wc_default_country":"TW:TW01","wc_currency":"TWD","timezone":"Asia/Taipei","init_ok":"1","cod_enabled":"1","wp_cron_mode":"page","wp_cron_due_now_ok":"0","remote_sync_guard":"off"}\n' };
    return { status: 0, stdout: '' };
  };
  const taskId = 'task_wp_ok';
  const payload = { task_id: taskId, title: 'My Shop',
    template: { id: 'astra', deploy_pipeline_ref: 'wp_woocommerce_v1' },
    target_ref: { server_ref: 'srv1', domain_ref: 'shop.example.com' }, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false, deps: { sshExec } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.steps.map((s) => `${s.step_key}:${s.status}`), ['preflight:done', 'isolated_deploy:done']);
  const deploy = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(deploy.evidence.snapshot_id, 'snap_1');
  assert.equal(deploy.evidence.wp_version, '7.2');
  assert.equal(deploy.evidence.rollback_point, 'snap_1');
  const scriptCall = calls.find((c) => /bash -s/.test(c.cmd));
  assert.ok(scriptCall && scriptCall.hasStdin);
  assert.ok(scriptCall.cmd.includes("JXZ_WP_VERSION='7.2'"));
  assert.ok(scriptCall.cmd.includes("JXZ_WOO_VERSION='11.4.1'"));
  assert.ok(scriptCall.cmd.includes("JXZ_SITE_URL='https://shop.example.com'"));
  // T3 初始化：模板包 init 的 语言/国家/省份/币种/时区 传成 env；wp_cron:false → JXZ_WP_CRON=0
  assert.ok(scriptCall.cmd.includes("JXZ_SITE_LANG='zh_TW'"));
  assert.ok(scriptCall.cmd.includes("JXZ_WC_COUNTRY='TW'"));
  assert.ok(scriptCall.cmd.includes("JXZ_WC_STATE='TW01'"));
  assert.ok(scriptCall.cmd.includes("JXZ_WC_CURRENCY='TWD'"));
  assert.ok(scriptCall.cmd.includes("JXZ_TIMEZONE='Asia/Taipei'"));
  assert.ok(scriptCall.cmd.includes("JXZ_WP_CRON='0'"));
  // 没声明的（astra_remote_sync）不传，交给部署脚本默认
  assert.ok(!scriptCall.cmd.includes('JXZ_ASTRA_REMOTE_SYNC='));
  // 部署回执的初始化字段进证据（含 init_ok / cod_enabled）
  assert.equal(deploy.evidence.wc_default_country, 'TW:TW01');
  assert.equal(deploy.evidence.wc_currency, 'TWD');
  assert.equal(deploy.evidence.init_ok, '1');
  assert.equal(deploy.evidence.cod_enabled, '1');
  assert.equal(deploy.evidence.wp_cron_mode, 'page');
  assert.equal(deploy.evidence.remote_sync_guard, 'off');
  // 证据里不能有口令类字段
  assert.ok(!/password|passwd|secret/i.test(JSON.stringify(deploy.evidence)));
});

test('wp_woocommerce_v1：部署回执不是合法 JSON → 明确失败（不当成功）', async () => {
  const pdir = mkd(path.join(tmp, 'pipelines5b'));
  const wpDef = JSON.parse(fs.readFileSync(path.join(R.PIPELINE_DIR, 'wp_woocommerce_v1.json'), 'utf8'));
  wpDef.deploy_script = path.join(R.PIPELINE_DIR, 'scripts', 'wp_woocommerce_v1_deploy.sh');
  fs.writeFileSync(path.join(pdir, 'wp_woocommerce_v1.json'), JSON.stringify(wpDef));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir,
    servers: { srv1: { host: '203.0.113.9', user: 'root', web_root: '/var/www/shop' } } });
  const sshExec = (server, cmd) => {
    if (/nproc/.test(cmd)) return { status: 0, stdout: '4\n' };
    if (/MemTotal/.test(cmd)) return { status: 0, stdout: '8192\n' };
    if (/df -Pm/.test(cmd)) return { status: 0, stdout: '50000\n' };
    if (/php -r/.test(cmd)) return { status: 0, stdout: '8.4.2' };
    if (/mariadb --version/.test(cmd)) return { status: 0, stdout: 'mariadb from 11.4.2-MariaDB' };
    if (/wp --version/.test(cmd)) return { status: 0, stdout: 'WP-CLI 2.11.0' };
    if (/bash -s/.test(cmd)) return { status: 0, stdout: 'done!\n{"truncated": \n' };
    return { status: 0, stdout: '' };
  };
  const taskId = 'task_wp_bad_receipt';
  const payload = { task_id: taskId, title: 'x',
    template: { id: 'astra', deploy_pipeline_ref: 'wp_woocommerce_v1' },
    target_ref: { server_ref: 'srv1', domain_ref: 'shop.example.com' }, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false, deps: { sshExec } });
  assert.equal(out.ok, false);
  assert.equal(out.stop_reason, 'failed:isolated_deploy');
  const step = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(step.failure_class, 'wp_deploy_receipt_invalid');
});

test('domain_ssl：DNS 未生效 → waiting_ext；证书成功 → 记录到期；TLS 失败 → tls_failed', async () => {
  const mkCtx = (deps, domain = 'shop.example.com') => ({
    opts: { domain }, payload: { target_ref: {} }, deps,
  });
  const { stepDomainSsl } = R._internal;

  let r = await stepDomainSsl(mkCtx({ lookup: async () => [] }));
  assert.equal(r.ok, false);
  assert.equal(r.status, 'waiting_ext');
  assert.ok(r.message.includes('DNS 还没生效'));

  r = await stepDomainSsl(mkCtx({
    lookup: async () => ['203.0.113.9'],
    tlsProbe: async () => ({ ok: true, authorized: true, valid_to: 'Mar 1 2027 00:00:00 GMT', issuer: 'R3', subject: 'shop.example.com' }),
  }));
  assert.equal(r.ok, true);
  assert.equal(r.evidence.cert_expires_at, '2027-03-01T00:00:00Z');
  assert.deepEqual(r.evidence.resolves_to, ['203.0.113.9']);
  assert.equal(r.evidence.tls_authorized, true);

  r = await stepDomainSsl(mkCtx({
    lookup: async () => ['203.0.113.9'],
    tlsProbe: async () => ({ ok: false, error: 'handshake_failure' }),
  }));
  assert.equal(r.ok, false);
  assert.equal(r.failure_class, 'tls_failed');

  r = await stepDomainSsl(mkCtx({}, ''));
  assert.equal(r.failure_class, 'domain_missing');
});

test('未知部署管路 → PIPELINE_NOT_FOUND；dry-run 不回报后端', async () => {
  S.writeJson(path.join(tmp, 'config.json'), {});
  await assert.rejects(() => R.runTask({ taskId: 'x1', payload: { task_id: 'x1',
    template: { id: 'x', deploy_pipeline_ref: 'nope_v9' }, target_ref: {}, done_steps: {} } }),
    (e) => e.code === 'PIPELINE_NOT_FOUND');

  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines6'));
  fs.writeFileSync(path.join(pdir, 'fixture_static_v1.json'), JSON.stringify({
    ref: 'fixture_static_v1', title: 'fixture', kind: 'static', stack: 'astro',
    pins: { node: String(process.versions.node.split('.')[0]) },
    build: { install: ['node', '-e', '0'], build: ['npm', 'run', 'build'], out_dir: 'dist', exclude_on_copy: ['dist'] },
  }));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_dry';
  const payload = { task_id: taskId, title: 't',
    template: { id: 'astrowind', deploy_pipeline_ref: 'fixture_static_v1' }, target_ref: {}, done_steps: {} };
  const be = await startFakeBackend({ flow: { id: taskId, steps: ['preflight', 'isolated_deploy', 'content_edit'] }, pendingPayload: payload });
  const out = await R.runTask({ taskId, payload, dryRun: true });
  await be.close();
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.dry_run, true);
  assert.equal(be.calls.filter((c) => c.path.endsWith('/progress')).length, 0);
  const dep = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(dep.dry_run, true);
  assert.equal(dep.evidence.dry_run, true);
  assert.ok(!fs.existsSync(path.join(R.runDirFor(taskId), 'artifacts')));
});

test('safeEnvVal：允许中文站点标题与空格；拒绝单引号/命令替换', () => {
  assert.equal(R.safeEnvVal('海外独立站  Astra 免费版', 'title'), '海外独立站  Astra 免费版');
  assert.throws(() => R.safeEnvVal("a'b", 'title'));
  assert.throws(() => R.safeEnvVal('$(id)', 'title'));
});

// ---------- T4/T5：5 条新管路（jekyll / nuxt / next / php_sqlite / halo_docker） ----------
test('jekyll 管路：preflight 校验 ruby/bundler → 模板包 install_pre → bundle install → jekyll build → _site 快照', async () => {
  const fixture = mkd(path.join(tmp, 'fixture-jekyll'));
  fs.writeFileSync(path.join(fixture, 'Gemfile'), "source 'https://rubygems.org'\ngem 'jekyll'\n");
  // 用 chirpy manifest 的 init.ops 要改的真实锚点（url/title/lang），这样必需锚点都能命中
  fs.writeFileSync(path.join(fixture, '_config.yml'),
    'lang: en\ntitle: Chirpy # the main title\nurl: ""\n\ngithub:\n  username: example\n');
  S.writeJson(path.join(tmp, 'config.json'), { sources: { 'jekyll-chirpy': fixture } });
  const calls = [];
  const fakeExec = (cmd, args, opts) => {
    calls.push([cmd].concat(args).join(' '));
    if (cmd === 'bundle' && args[0] === 'exec') {
      fs.mkdirSync(path.join(opts.cwd, '_site'), { recursive: true });
      fs.writeFileSync(path.join(opts.cwd, '_site', 'index.html'), '<h1>jekyll</h1>');
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const taskId = 'task_jekyll_ok';
  const payload = { task_id: taskId, title: 'jekyll 站',
    template: { id: 'jekyll-chirpy', deploy_pipeline_ref: 'static_jekyll_preexist_ruby_v1' },
    target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false, deps: {
    exec: fakeExec, rubyVersion: 'ruby 3.3.6 (2024-11-05)', bundleVersion: 'Bundler version 2.5.11' } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(out.steps.map((s) => `${s.step_key}:${s.status}`), ['preflight:done', 'isolated_deploy:done']);
  assert.ok(calls[0].startsWith('bundle config set --local'), '先跑模板包 install_pre：' + calls[0]);
  assert.equal(calls[1], 'bundle install');
  assert.ok(calls[2].startsWith('bundle exec jekyll build'), '再跑 jekyll build：' + calls[2]);
  const dep = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(dep.evidence.out_dir, '_site');
  assert.equal(dep.evidence.stack, 'jekyll');
  assert.ok(dep.evidence.file_count >= 1);
});

test('jekyll 管路：本机没 ruby/bundler → preflight 明确失败（不编造通过）', async () => {
  const fixture = mkd(path.join(tmp, 'fixture-jekyll2'));
  fs.writeFileSync(path.join(fixture, 'Gemfile'), "gem 'jekyll'\n");
  S.writeJson(path.join(tmp, 'config.json'), { sources: { 'jekyll-chirpy': fixture } });
  const taskId = 'task_jekyll_noruby';
  const payload = { task_id: taskId, title: 'x',
    template: { id: 'jekyll-chirpy', deploy_pipeline_ref: 'static_jekyll_preexist_ruby_v1' }, target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false, deps: { rubyVersion: '', bundleVersion: '' } });
  assert.equal(out.ok, false);
  assert.equal(out.stop_reason, 'failed:preflight');
  const step = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'preflight.json'), 'utf8'));
  assert.equal(step.evidence.checks.find((c) => c.name === 'ruby_version').ok, false);
  assert.equal(step.evidence.checks.find((c) => c.name === 'bundler').ok, false);
});

test('模板包补丁：必需锚点没命中 → 失败（template_patch_failed），不当成功往下构建', async () => {
  const fixture = makeAstroFixture();
  const pdir = mkd(path.join(tmp, 'pipelines-patchmiss'));
  const major = String(process.versions.node.split('.')[0]);
  fs.writeFileSync(path.join(pdir, 'fixture_static_v1.json'), JSON.stringify({
    ref: 'fixture_static_v1', title: 'fixture static', kind: 'static', stack: 'astro', pins: { node: major },
    build: { install: ['node', '-e', '0'], build: ['npm', 'run', 'build'], out_dir: 'dist', exclude_on_copy: ['dist'] },
  }));
  const pkg = {
    schema: 1, template_id: 'astrowind', name: 'fixture', pipeline_ref: 'fixture_static_v1', kind: 'static', stack: 'astro',
    commands: { build: ['npm', 'run', 'build'], patch_ops: [{ op: 'replace', file: 'package.json', find: 'ANCHOR_THAT_DOES_NOT_EXIST', replace: 'x' }] },
    checklist: { lock_version: true, lock_command: true, offline_build: null, init_own: null, memory_locked: null, external_deps: null, real_install: null, card_claims: null },
    evidence: { ref: 'x' },
  };
  mkd(path.join(pdir, 'templates'));
  fs.writeFileSync(path.join(pdir, 'templates', 'astrowind.json'), JSON.stringify(pkg));
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { astrowind: fixture } });
  const taskId = 'task_patch_miss';
  const payload = { task_id: taskId, title: 'x',
    template: { id: 'astrowind', deploy_pipeline_ref: 'fixture_static_v1' }, target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false });
  assert.equal(out.ok, false);
  assert.equal(out.stop_reason, 'failed:isolated_deploy');
  const step = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(step.failure_class, 'template_patch_failed');
  assert.ok(step.message.includes('必需锚点没命中'));
  assert.ok(step.evidence.template_package_ops.patches_missing.length === 1);
});

test('nuxt/next 管路：走 npm 构建分支（产物 .output / .next 进快照）', async () => {
  const pdir = mkd(path.join(tmp, 'pipelines-nuxtnext'));
  for (const [ref, stack, outDir] of [['fixture_nuxt_v1', 'nuxt', '.output'], ['fixture_next_v1', 'next', '.next']]) {
    fs.writeFileSync(path.join(pdir, ref + '.json'), JSON.stringify({
      ref, title: ref, kind: 'static', stack, pins: { node: String(process.versions.node.split('.')[0]) },
      build: { install: ['node', '-e', '0'], build: ['node', 'build.js'], out_dir: outDir, exclude_on_copy: [outDir] },
    }));
  }
  const fixture = mkd(path.join(tmp, 'fixture-nuxt'));
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'node build.js' } }));
  fs.writeFileSync(path.join(fixture, 'build.js'),
    "const fs=require('fs');for(const d of ['.output','.next']){fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/index.mjs','export default 1;');}\n");
  S.writeJson(path.join(tmp, 'config.json'), { pipelines_dir: pdir, sources: { 'nuxt-ui': fixture, 'launch-ui': fixture } });
  for (const [taskId, tid, ref, outDir] of [['task_nuxt', 'nuxt-ui', 'fixture_nuxt_v1', '.output'], ['task_next', 'launch-ui', 'fixture_next_v1', '.next']]) {
    const payload = { task_id: taskId, title: 'x',
      template: { id: tid, deploy_pipeline_ref: ref }, target_ref: {}, done_steps: {} };
    const out = await R.runTask({ taskId, payload, report: false });
    assert.equal(out.ok, true, JSON.stringify(out));
    const dep = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
    assert.equal(dep.evidence.out_dir, outDir);
    assert.equal(dep.evidence.stack, tid === 'nuxt-ui' ? 'nuxt' : 'next');
  }
});

test('php_sqlite 管路（typecho）：preflight 校验 php 扩展；php -S 冒烟探活后停服务器', async () => {
  const fixture = mkd(path.join(tmp, 'fixture-typecho'));
  fs.writeFileSync(path.join(fixture, 'install.php'), '<?php echo "install";');
  S.writeJson(path.join(tmp, 'config.json'), { sources: { typecho: fixture } });
  let killed = false;
  const spawned = [];
  const taskId = 'task_php_sqlite';
  const payload = { task_id: taskId, title: 'typecho',
    template: { id: 'typecho', deploy_pipeline_ref: 'php_sqlite_v1' }, target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId, payload, report: false, deps: {
    phpVersion: '8.4.29', phpModules: 'pdo_sqlite\nmbstring\ngd\n', servicePort: 18080,
    spawnServer: (cmd, args) => { spawned.push([cmd].concat(args).join(' ')); return { kill() { killed = true; return true; } }; },
    probe: async () => ({ ok: true, status: 200 }),
  } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(spawned[0].startsWith('php -S 127.0.0.1:18080 -t '), spawned[0]);
  assert.equal(killed, true, '冒烟完要停掉 php -S');
  const dep = JSON.parse(fs.readFileSync(path.join(R.runDirFor(taskId), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(dep.evidence.service, 'php_sqlite');
  assert.equal(dep.evidence.health_path, '/install.php');
  assert.equal(dep.evidence.health_status, 200);

  // 缺 pdo_sqlite → preflight 明确失败
  const out2 = await R.runTask({ taskId: 'task_php_sqlite_noext', payload: { ...payload, task_id: 'task_php_sqlite_noext' },
    report: false, deps: { phpVersion: '8.4.29', phpModules: 'mbstring\ngd\n' } });
  assert.equal(out2.ok, false);
  assert.equal(out2.stop_reason, 'failed:preflight');
  const step = JSON.parse(fs.readFileSync(path.join(R.runDirFor('task_php_sqlite_noext'), 'steps', 'preflight.json'), 'utf8'));
  assert.equal(step.evidence.checks.find((c) => c.name === 'php_extensions').ok, false);
});

test('halo_docker 管路：docker run → 探活 302（setup）→ 删容器；nextchat 镜像等价验收同路', async () => {
  S.writeJson(path.join(tmp, 'config.json'), {});
  const execCalls = [];
  const fakeExec = (cmd, args) => { execCalls.push([cmd].concat(args).join(' ')); return { status: 0, stdout: 'cid123\n', stderr: '' }; };
  const deps = { exec: fakeExec, dockerVersion: 'Docker version 27.0.0', dockerDaemon: true, probe: async () => ({ ok: true, status: 302 }) };

  const payload = { task_id: 'task_halo', title: 'halo',
    template: { id: 'halo', deploy_pipeline_ref: 'halo_docker_v1' }, target_ref: {}, done_steps: {} };
  const out = await R.runTask({ taskId: 'task_halo', payload, report: false, deps });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.ok(execCalls[0].startsWith('docker run -d --rm --name jxz-task_halo-halo -p 127.0.0.1:8096:8090 halohub/halo:2.27'), execCalls[0]);
  assert.ok(execCalls.some((c) => c.startsWith('docker rm -f jxz-task_halo-halo')));
  const dep = JSON.parse(fs.readFileSync(path.join(R.runDirFor('task_halo'), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(dep.evidence.service, 'docker');
  assert.equal(dep.evidence.image, 'halohub/halo:2.27');
  assert.equal(dep.evidence.health_status, 302);
  assert.equal(dep.evidence.container_removed, true);

  // nextchat（stack next 但 commands.build 是 docker run）→ 同样走 docker 冒烟，不需要源目录
  execCalls.length = 0;
  const payload2 = { task_id: 'task_nextchat', title: 'nextchat',
    template: { id: 'nextchat', deploy_pipeline_ref: 'next_node_v1' }, target_ref: {}, done_steps: {} };
  const out2 = await R.runTask({ taskId: 'task_nextchat', payload: payload2, report: false,
    deps: { exec: fakeExec, dockerVersion: 'Docker version 27.0.0', dockerDaemon: true, probe: async () => ({ ok: true, status: 200 }) } });
  assert.equal(out2.ok, true, JSON.stringify(out2));
  assert.ok(execCalls[0].includes('yidadaa/chatgpt-next-web:latest'), execCalls[0]);
  const dep2 = JSON.parse(fs.readFileSync(path.join(R.runDirFor('task_nextchat'), 'steps', 'isolated_deploy.json'), 'utf8'));
  assert.equal(dep2.evidence.host_port, 8092);
  assert.equal(dep2.evidence.health_status, 200);
});
