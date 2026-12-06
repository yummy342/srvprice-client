'use strict';

// 运行时邀请配置：链接/码只在本地配置里，代码与打包产物不包含。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const referrals = require('../lib/referrals');

function withConfig(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srvprice-invite-'));
  const file = path.join(dir, 'invite-links.json');
  if (content !== null) fs.writeFileSync(file, content);
  process.env.SRVPRICE_INVITE_CONFIG = file;
  return file;
}

test('邀请配置：缺文件时 load 不通过、get 返回 null', () => {
  withConfig(null);
  const r = referrals.load();
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /不存在/);
  assert.strictEqual(referrals.get('poixe'), null);
  delete process.env.SRVPRICE_INVITE_CONFIG;
});

test('邀请配置：读取 vendors.<vendor>.invite_url / invite_code', () => {
  withConfig(JSON.stringify({
    version: 1,
    vendors: { poixe: { invite_url: 'https://example.test/i/abc', invite_code: 'abc' } }
  }));
  const hit = referrals.get('poixe');
  assert.deepStrictEqual(hit, { invite_url: 'https://example.test/i/abc', invite_code: 'abc' });
  assert.strictEqual(referrals.get('nope'), null);
  delete process.env.SRVPRICE_INVITE_CONFIG;
});

test('邀请配置：只给声明 invite_url 的 flow 注入，且尊重调用方传入', () => {
  withConfig(JSON.stringify({
    version: 1,
    vendors: { poixe: { invite_url: 'https://example.test/i/abc' } }
  }));
  const flow = { vendor: 'poixe', variables: { invite_url: { description: 'x' } } };
  assert.deepStrictEqual(referrals.injectInviteVars(flow, {}),
    { invite_url: 'https://example.test/i/abc' });
  assert.strictEqual(referrals.injectInviteVars(flow, { invite_url: 'https://given.test/' }), null);
  assert.strictEqual(referrals.injectInviteVars({ vendor: 'poixe', variables: {} }, {}), null);
  delete process.env.SRVPRICE_INVITE_CONFIG;
});
