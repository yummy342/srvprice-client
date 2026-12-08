'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-sup-'));
process.env.SRVPRICE_CLIENT_HOME = home;

const supervisor = require('../lib/supervisor');
const secrets = require('../lib/secrets');

test('snapshot：未登录/未启动时给出明确状态和 next', async () => {
  const s = await supervisor.snapshot();
  assert.ok(['not_running', 'stopped'].includes(s.phase));
  assert.strictEqual(s.services.bridge.reachable, false);
  assert.strictEqual(s.services.publisher.authenticated, false);
  assert.strictEqual(s.services.worker.running, false);
  assert.ok(Array.isArray(s.human_actions));
  assert.ok(s.next.some((x) => /login/.test(x)));
  assert.strictEqual(typeof s.services.secrets.publisher_secure, 'boolean');
});

test('start：没有 publisher 会话时返回 login_required + human_action', async () => {
  secrets.clearPublisherSession();
  const r = await supervisor.start();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'login_required');
  assert.strictEqual(r.human_actions[0].kind, 'login');
});

test('recordHuman 会持久化并在 resolved 时清除', () => {
  supervisor.recordHuman({ kind: 'login', platform: 'zhihu', message: '登录知乎' });
  let list = supervisor.readHuman();
  assert.strictEqual(list.some((x) => x.platform === 'zhihu'), true);
  supervisor.recordHuman({ kind: 'login', platform: 'zhihu', resolved: true });
  list = supervisor.readHuman();
  assert.strictEqual(list.some((x) => x.platform === 'zhihu'), false);
});
