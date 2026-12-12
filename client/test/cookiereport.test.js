'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cr = require('../lib/cookiereport');

const C = (domain, name, value) => ({ domain, name, value });

const COOKIES = [
  C('.aliyun.com', 'login_current_pk', 'SECRET-ALIYUN-PK'),
  C('.aliyun.com', 'login_aliyunid', 'SECRET-ALIYUN-ID'),
  C('account.aliyun.com', 'cna', 'SECRET-CNA'),
  C('.volcengine.com', 'sessionid', 'SECRET-VOLC-1'),
  C('console.volcengine.com', 'sid', 'SECRET-VOLC-2')
];
const PLATFORMS = {
  '.aliyun.com': { by: 'aliyun_pk', id: '1192039159078549', display: '119…49' },
  '.volcengine.com': { by: 'fingerprint', id_hash: 'abcdef0123456789', display: null }
};

test('domainMatches：含子域', () => {
  assert.strictEqual(cr.domainMatches('account.aliyun.com', 'aliyun.com'), true);
  assert.strictEqual(cr.domainMatches('.aliyun.com', 'aliyun.com'), true);
  assert.strictEqual(cr.domainMatches('aliyun.com.evil.com', 'aliyun.com'), false);
});

test('buildRows：按 console 平台聚合数量与账号；不含 cookie 名值', () => {
  const rows = cr.buildRows({ cookies: COOKIES, platforms: PLATFORMS });
  const byPlatform = Object.fromEntries(rows.map((r) => [r.platform, r]));
  // 阿里云域下三个板块/平台：阿里云域名、阿里云、百炼
  assert.strictEqual(byPlatform['阿里云域名'].cookie_count, 3);
  assert.strictEqual(byPlatform['阿里云'].cookie_count, 3);
  assert.strictEqual(byPlatform['百炼'].cookie_count, 3);
  assert.deepStrictEqual(byPlatform['阿里云'].account, { by: 'aliyun_pk', id: '1192039159078549', display: '119…49' });
  assert.strictEqual(byPlatform['火山方舟'].cookie_count, 2);
  assert.strictEqual(byPlatform['火山方舟'].account.by, 'fingerprint');
  assert.ok(rows.every((r) => r.cookie_count > 0), '0 数量的平台不应上报');
  assert.ok(!JSON.stringify(rows).includes('SECRET'));
});

test('buildPayload：白名单 + 自检拒绝 cookie 值', () => {
  const rows = cr.buildRows({ cookies: COOKIES, platforms: PLATFORMS });
  const p = cr.buildPayload({
    accountId: 'aliyun_1192039159078549', nodeId: 'node-a',
    machine: { hostname: 'H', machine_hash: '0123456789abcdef', public_ip: '1.2.3.4', os: 'win32', client_version: '0.3.0' },
    rows, savedAt: '2026-12-12T00:00:00.000Z'
  });
  const s = JSON.stringify(p);
  assert.ok(!s.includes('SECRET'));
  assert.ok(!/"value"\s*:/.test(s));
  assert.strictEqual(p.client.account_id, 'aliyun_1192039159078549');
  assert.strictEqual(p.machine.machine_hash, '0123456789abcdef');
  assert.strictEqual(p.cookies.length, rows.length);
  assert.ok(p.cookies.every((x) => typeof x.cookie_count === 'number'));
});

test('sendReport：401/no_session 映射为 skipped', async () => {
  const r1 = await cr.sendReport({}, { call: async () => ({ ok: false, error: 'session_expired', status: 401 }) });
  assert.strictEqual(r1.skipped, true);
  assert.strictEqual(r1.reason, 'session_expired');
  const r2 = await cr.sendReport({}, { call: async () => ({ ok: true, stored: 3 }) });
  assert.strictEqual(r2.ok, true);
});
