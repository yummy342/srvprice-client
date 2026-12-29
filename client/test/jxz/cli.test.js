'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { startFakeBackend } = require('./fake-backend');

const BIN = path.join(__dirname, '..', '..', 'bin', 'srvprice-client.js');
// 统一入口：`srvc jxz <子命令>`（jxz-client 已并入 srvprice-client）

function run(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, 'jxz', ...args], { env: Object.assign({}, process.env, env), timeout: 20000 },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) code = typeof err.code === 'number' ? err.code : 1;
        resolve({ code, stdout, stderr });
      });
  });
}

test('CLI end-to-end: pair → status → tasks → ack → progress → report-action → daemon --once', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-cli-'));
  const be = await startFakeBackend();
  t.after(() => be.close());
  const env = { JXZ_CLIENT_STATE_DIR: tmp };

  let r = await run(['pair', '--code', '123456', '--api', be.base, '--port', '8791'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const pairOut = JSON.parse(r.stdout);
  assert.equal(pairOut.ok, true);
  assert.equal(pairOut.port, 8791);
  const state = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8'));
  assert.equal(state.client_token, 'tok_test');
  assert.equal(state.port, 8791);

  r = await run(['status'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const st = JSON.parse(r.stdout);
  assert.equal(st.paired, true);
  assert.equal(st.connection.state, 'paired');
  assert.equal(st.extension.connected, false);

  r = await run(['tasks'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const tasks = JSON.parse(r.stdout);
  assert.equal(tasks.count, 1);
  assert.equal(tasks.actions_count, 1);
  assert.ok(fs.existsSync(path.join(tmp, 'pending.json')));

  r = await run(['ack', 'task_1'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).acked, true);

  r = await run(['progress', 'task_1', '--step', 'preflight', '--status', 'done', '--evidence', '{"checks":"ok"}'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).task.current_step, 'isolated_deploy');
  const pg = be.calls.filter((c) => c.path === '/api/client/tasks/task_1/progress').pop();
  assert.deepEqual(pg.body.evidence, { checks: 'ok' });

  r = await run(['ack-action', 'act_1'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).acked, true);

  // report-action 缺 evidence_ref → 服务端 422，CLI 非 0 退出并给 code
  r = await run(['report-action', 'act_1', '--status', 'done'], env);
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(r.stdout).code, 'EVIDENCE_REQUIRED');

  r = await run(['report-action', 'act_1', '--status', 'done', '--evidence-ref', 'client:hook-1'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).action.state, 'done');

  r = await run(['token'], env);
  const tok = JSON.parse(r.stdout);
  assert.equal(tok.ok, true);
  assert.ok(tok.ext_token.length >= 32);

  r = await run(['doctor'], env);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.checks.paired.ok, true);
  assert.equal(doc.checks.api.ok, true);
  assert.equal(doc.checks.heartbeat.ok, true);

  r = await run(['daemon', '--once'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const once = JSON.parse(r.stdout);
  assert.equal(once.mode, 'once');
  assert.equal(once.connection, 'paired');

  r = await run(['bogus-command'], env);
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(r.stdout).code, 'UNKNOWN_CMD');
});

test('CLI refuses to pair with bad code format and unpair-local clears token', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-cli2-'));
  const be = await startFakeBackend();
  t.after(() => be.close());
  const env = { JXZ_CLIENT_STATE_DIR: tmp };
  let r = await run(['pair', '--code', '12', '--api', be.base], env);
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(r.stdout).code, 'BAD_PAIR_CODE');
  r = await run(['pair', '--code', '123456', '--api', be.base], env);
  assert.equal(r.code, 0);
  r = await run(['unpair-local'], env);
  assert.equal(JSON.parse(r.stdout).unpair_local, true);
  r = await run(['tasks'], env);
  assert.notEqual(r.code, 0);
  assert.equal(JSON.parse(r.stdout).code, 'NOT_PAIRED');
});
