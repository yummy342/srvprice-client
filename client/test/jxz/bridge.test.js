'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createBridge } = require('../../lib/jxz/bridge');

function jpost(url, body) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('bridge: status / auth / long-poll / report flow', async (t) => {
  const bridge = createBridge({ port: 0, extToken: 'ext_tok', pollWaitMs: 400 });
  const port = await bridge.listen();
  t.after(() => bridge.close());
  const base = `http://127.0.0.1:${port}`;

  let st = await fetch(base + '/status').then((r) => r.json());
  assert.equal(st.ok, true);
  assert.equal(st.extension_connected, false);
  assert.equal(st.port, port);

  assert.equal((await fetch(base + '/ext/poll')).status, 401);
  assert.equal((await jpost(base + '/cmd', { type: 'check_login_state', platform: 'tencent' })).status, 409);

  const hello = await jpost(base + '/ext/hello', { token: 'ext_tok', version: '0.1.0' }).then((r) => r.json());
  assert.equal(hello.ok, true);
  st = await fetch(base + '/status').then((r) => r.json());
  assert.equal(st.extension_connected, true);

  const empty = await fetch(base + '/ext/poll?token=ext_tok&wait=50').then((r) => r.json());
  assert.deepEqual(empty.commands, []);

  // 下发检查登录态命令 → 扩展长轮询取到
  const cmd = await jpost(base + '/cmd', { type: 'check_login_state', platform: 'tencent', account_id: 'acct_1' }).then((r) => r.json());
  assert.equal(cmd.ok, true);
  const polled = await fetch(base + '/ext/poll?token=ext_tok&wait=0').then((r) => r.json());
  assert.equal(polled.commands.length, 1);
  assert.equal(polled.commands[0].type, 'check_login_state');
  assert.equal(polled.commands[0].account_id, 'acct_1');
  // 已投递的不再重复下发
  const none = await fetch(base + '/ext/poll?token=ext_tok&wait=50').then((r) => r.json());
  assert.equal(none.commands.length, 0);

  // 扩展回报：登录态 + 账号状态/浏览器会话带进心跳
  await jpost(base + '/ext/report', { token: 'ext_tok', id: cmd.id, type: 'check_login_state',
    platform: 'tencent', status: 'logged_in', login_name: 'main', ok: true });
  const ex = bridge.heartbeatExtras();
  assert.equal(ex.extension_connected, true);
  assert.deepEqual(ex.account_states, [{ account_id: 'acct_1', status: 'ok' }]);
  assert.deepEqual(ex.browser_sessions, [{ platform: 'tencent', account_id: 'acct_1' }]);
  const result = await fetch(base + `/cmd-result?id=${cmd.id}`).then((r) => r.json());
  assert.equal(result.done, true);
  st = await fetch(base + '/status').then((r) => r.json());
  assert.equal(st.results.tencent.status, 'logged_in');
  assert.equal(st.results.tencent.login_name, 'main');

  // 未登录 → gone
  const cmd2 = await jpost(base + '/cmd', { type: 'check_login_state', platform: 'aliyun', account_id: 'acct_2' }).then((r) => r.json());
  await fetch(base + '/ext/poll?token=ext_tok&wait=0');
  await jpost(base + '/ext/report', { token: 'ext_tok', id: cmd2.id, type: 'check_login_state',
    platform: 'aliyun', status: 'not_logged_in' });
  const ex2 = bridge.heartbeatExtras();
  assert.deepEqual(ex2.account_states.find((x) => x.account_id === 'acct_2'), { account_id: 'acct_2', status: 'gone' });

  // 长轮询：命令到达时立刻返回
  const waiting = fetch(base + '/ext/poll?token=ext_tok&wait=350').then((r) => r.json());
  await new Promise((r) => setTimeout(r, 120));
  await jpost(base + '/cmd', { type: 'open_login_page', platform: 'tencent' });
  const got = await waiting;
  assert.equal(got.commands[0].type, 'open_login_page');
});

test('bridge: report with wrong token rejected', async (t) => {
  const bridge = createBridge({ port: 0, extToken: 'ext_tok', pollWaitMs: 100 });
  const port = await bridge.listen();
  t.after(() => bridge.close());
  const res = await jpost(`http://127.0.0.1:${port}/ext/report`, { token: 'bad', type: 'check_login_state', platform: 'tencent', status: 'logged_in' });
  assert.equal(res.status, 401);
});
