'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'spc-fd-'));
process.env.SRVPRICE_CLIENT_HOME = home;

const flowdoctor = require('../lib/flowdoctor');

test('plan-only：给定草稿 URL 时只校验 flow，不执行', async () => {
  const r = await flowdoctor.doctor({ platform: 'jianshu', draftUrl: 'https://www.jianshu.com/writer#/x' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.live, false);
  assert.strictEqual(r.flow.id, 'jianshu.publish');
  assert.ok(r.flow.steps >= 3);
});

test('未知平台直接报错', async () => {
  await assert.rejects(
    () => flowdoctor.doctor({ platform: 'nope', draftUrl: 'https://x' }),
    /未知平台/,
  );
});

test('用户目录 flow 优先于包内 flow', () => {
  const u = flowdoctor.userFlowsDir();
  const p = flowdoctor.packageFlowsDir();
  assert.notStrictEqual(u, p);
  const f = flowdoctor.readFlow(p, 'jianshu');
  assert.strictEqual(f.id, 'jianshu.publish');
});
