'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { startDeviceFlow, pollForToken } = require('../lib/release/oauth');

function res(body) {
  return { status: 200, ok: true, headers: {}, text: async () => JSON.stringify(body) };
}

test('Device Flow 启动返回 user_code/verification_uri', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, body: String(init.body) };
    return res({ device_code: 'dc1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
  };
  const r = await startDeviceFlow({ clientId: 'cid', scopes: 'repo', fetchImpl });
  assert.match(seen.url, /github\.com\/login\/device\/code/);
  assert.match(seen.body, /client_id=cid/);
  assert.strictEqual(r.deviceCode, 'dc1');
  assert.strictEqual(r.userCode, 'ABCD-1234');
  assert.strictEqual(r.interval, 5);
});

test('poll 处理 pending / slow_down / 成功', async () => {
  const seq = [
    { error: 'authorization_pending' },
    { error: 'slow_down' },
    { access_token: 'tok', token_type: 'bearer', scope: 'repo' },
  ];
  let i = 0;
  const fetchImpl = async () => res(seq[i++]);
  const r = await pollForToken({ clientId: 'cid', deviceCode: 'dc1', expiresIn: 60, interval: 1, fetchImpl, sleep: async () => {} });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.token, 'tok');
  assert.strictEqual(i, 3);
});

test('poll 处理 denied / expired', async () => {
  const denied = await pollForToken({
    clientId: 'cid', deviceCode: 'dc1', interval: 1,
    fetchImpl: async () => res({ error: 'access_denied' }), sleep: async () => {},
  });
  assert.strictEqual(denied.ok, false);
  assert.match(denied.error, /拒绝/);
  const expired = await pollForToken({
    clientId: 'cid', deviceCode: 'dc1', interval: 1,
    fetchImpl: async () => res({ error: 'expired_token' }), sleep: async () => {},
  });
  assert.strictEqual(expired.ok, false);
  assert.match(expired.error, /过期/);
});
