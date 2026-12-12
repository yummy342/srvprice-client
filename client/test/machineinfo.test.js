'use strict';

const test = require('node:test');
const assert = require('node:assert');
const mi = require('../lib/machineinfo');

test('machineHash：确定性 + 16 位小写 hex', () => {
  const a = mi.machineHash('GUID-123', 'CPU X');
  const b = mi.machineHash('GUID-123', 'CPU X');
  const c = mi.machineHash('GUID-124', 'CPU X');
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
});

test('collect：只输出主机名/哈希，不泄露原始 GUID', () => {
  const out = mi.collect({ guid: 'SECRET-GUID-ABC', cpuModel: 'SECRET-CPU', hostname: 'HOST1' });
  assert.strictEqual(out.hostname, 'HOST1');
  assert.match(out.machine_hash, /^[0-9a-f]{16}$/);
  const s = JSON.stringify(out);
  assert.ok(!s.includes('SECRET-GUID-ABC'));
  assert.ok(!s.includes('SECRET-CPU'));
});

test('publicIp：SRVPRICE_NO_IP=1 时不外呼，返回 null', async () => {
  const old = process.env.SRVPRICE_NO_IP;
  process.env.SRVPRICE_NO_IP = '1';
  try {
    mi._resetCache();
    assert.strictEqual(await mi.publicIp(), null);
  } finally {
    if (old === undefined) delete process.env.SRVPRICE_NO_IP; else process.env.SRVPRICE_NO_IP = old;
  }
});
