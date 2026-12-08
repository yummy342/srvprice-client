'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const ports = require('../lib/ports');

test('isFree 识别占用/空闲端口', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ port: 0, host: '127.0.0.1' }, r));
  const busy = srv.address().port;
  assert.strictEqual(await ports.isFree(busy), false);
  await new Promise((r) => srv.close(r));
  assert.strictEqual(await ports.isFree(busy), true);
});

test('findFreePort 跳过被占端口', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ port: 0, host: '127.0.0.1' }, r));
  const busy = srv.address().port;
  const got = await ports.findFreePort([busy, 0], 0);
  assert.notStrictEqual(got, busy);
  await new Promise((r) => srv.close(r));
});

test('httpJson 对不可达端口返回 null', async () => {
  const r = await ports.httpJson('http://127.0.0.1:1/health', { timeoutMs: 500 });
  assert.strictEqual(r, null);
});

test('httpJson 对刚关闭的端口返回 null', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ port: 0, host: '127.0.0.1' }, r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const r = await ports.httpJson(`http://127.0.0.1:${port}/health`, { timeoutMs: 500 });
  assert.strictEqual(r, null);
});
