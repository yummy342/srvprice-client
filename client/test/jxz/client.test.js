'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeBackend } = require('./fake-backend');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-client-test-'));
process.env.JXZ_CLIENT_STATE_DIR = tmp;

const S = require('../../lib/jxz/state');
const C = require('../../lib/jxz/client');
const { ApiClientError } = require('../../lib/jxz/api');

test('pair stores client token locally and sends client info (no secret leaves except code)', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  const out = await C.pair({ code: '123456', apiBase: be.base, port: 8790 });
  assert.equal(out.client_id, 'cli_fake');
  assert.equal(out.api_base, be.base);
  const st = S.loadState();
  assert.equal(st.client_token, 'tok_test');
  assert.equal(st.api_base, be.base);
  assert.ok(st.ext_token && st.ext_token.length >= 32);
  const call = be.calls.find((c) => c.path === '/api/client/pair/confirm');
  assert.equal(call.body.pair_code, '123456');
  assert.ok(call.body.client.version);
  assert.equal(call.body.client.port, 8790);
  assert.equal(call.body.client.extension_connected, false);
});

test('pair rejects non 6-digit code before network', async () => {
  await assert.rejects(() => C.pair({ code: 'abc', apiBase: 'http://127.0.0.1:1' }), /6 位/);
});

test('heartbeat sends X-Client-Token and bridge extras', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const bridge = {
    heartbeatExtras: () => ({ extension_connected: true,
      browser_sessions: [{ platform: 'tencent', account_id: 'a1' }],
      account_states: [{ account_id: 'a1', status: 'ok' }] }),
  };
  const hb = await C.heartbeatOnce({ bridge });
  assert.equal(hb.connection.state, 'paired');
  const call = be.calls.filter((c) => c.path === '/api/client/heartbeat').pop();
  assert.equal(call.headers['x-client-token'], 'tok_test');
  assert.equal(call.body.extension_connected, true);
  assert.deepEqual(call.body.browser_sessions, [{ platform: 'tencent', account_id: 'a1' }]);
  assert.deepEqual(call.body.account_states, [{ account_id: 'a1', status: 'ok' }]);
  assert.ok(call.body.version);
});

test('syncPending writes local pending.json; bad token surfaces ApiClientError', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'wrong' });
  await assert.rejects(() => C.syncPending(),
    (e) => e instanceof ApiClientError && e.status === 401 && e.code === 'CLIENT_UNAUTHENTICATED');
  S.saveState({ client_token: 'tok_test' });
  const p = await C.syncPending();
  assert.equal(p.count, 1);
  assert.equal(p.actions_count, 1);
  const pend = S.readJson(S.pendingPath());
  assert.equal(pend.tasks[0].task_id, 'task_1');
  assert.equal(pend.actions[0].id, 'act_1');
});

test('unpaired heartbeat is refused locally with NOT_PAIRED', async () => {
  S.saveState({ client_token: null });
  await assert.rejects(() => C.heartbeatOnce(), (e) => e.code === 'NOT_PAIRED');
});

test('compareVersion pads short versions', () => {
  assert.equal(C.compareVersion('0.1', '0.1.0'), 0);
  assert.equal(C.compareVersion('0.0.9', '0.1.0'), -1);
  assert.equal(C.compareVersion('0.2', '0.1.0'), 1);
});
