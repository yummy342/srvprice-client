'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-ps-'));
process.env.SRVPRICE_CLIENT_HOME = tmp;
const ps = require('../lib/platformstate');

test('platformstate: 记录登录态并支持 TTL 读取', () => {
  const now = new Date('2026-12-16T00:00:00Z');
  ps.recordProbeResult('zhihu', 'default', { authenticated: true }, { now });
  const rec = ps.get('zhihu', 'default', { maxAgeMs: 60000, now: now.getTime() + 1000 });
  assert.equal(rec.logged_in, true);
  assert.equal(rec.reason, 'ok');
  assert.equal(ps.get('zhihu', 'default', { maxAgeMs: 60000, now: now.getTime() + 120000 }), null, '过期返回 null');
});

test('platformstate: 未登录记录 reason 与登录 URL 无关字段', () => {
  const now = new Date('2026-12-16T00:01:00Z');
  ps.recordProbeResult('juejin', 'default', { authenticated: false, reason: 'login_wall' }, { now });
  const rec = ps.get('juejin', 'default', { now: now.getTime() });
  assert.equal(rec.logged_in, false);
  assert.equal(rec.reason, 'login_wall');
});

test('platformstate: 探测异常不把已登录改写成未登录', () => {
  const now = new Date('2026-12-16T00:02:00Z');
  ps.recordProbeResult('csdn', 'default', { authenticated: true }, { now });
  const r = ps.recordProbeResult('csdn', 'default', { error: 'infra_error', message: 'bridge down' }, { now: new Date(now.getTime() + 1000) });
  assert.equal(r.logged_in, true, '保留旧 logged_in');
  assert.equal(r.last_probe_error, 'bridge down');
  const s = ps.summary();
  assert.equal(s.accounts.default.csdn.reason, 'infra_error');
});

test('platformstate: probeWithMcp 异常归 infra 并写盘', async () => {
  const mcp = { checkAuth: async () => { throw new Error('boom'); } };
  const r = await ps.probeWithMcp('weibo', mcp, 'default');
  assert.equal(r.last_probe_error, 'boom');
  const ok = await ps.probeWithMcp('weibo', { checkAuth: async () => ({ loggedIn: true }) }, 'default');
  assert.equal(ok.logged_in, true);
});

test('platformstate: classifyLoginText 识别登录墙与短信验证', () => {
  assert.equal(ps.classifyLoginText('扫码登录 密码登录').logged_in, false);
  assert.equal(ps.classifyLoginText('请先登录').logged_in, false);
  assert.equal(ps.classifyLoginText('请完成短信验证').reason, 'sms_verify_required');
  assert.equal(ps.classifyLoginText('正常页面').logged_in, null);
});

test('platformstate: cookie 只记录元数据，不存 cookie 内容', () => {
  ps.recordCookieSave({ account: 'default', platforms: ['zhihu', 'csdn'], file: 'C:/secret/state.json', savedAt: new Date('2026-12-16T00:03:00Z') });
  const all = ps.readAll();
  const rec = all.platforms['zhihu|default'];
  assert.equal(rec.cookie_saved_at, '2026-12-16T00:03:00.000Z');
  assert.equal(rec.cookie_file, 'state.json');
  const raw = fs.readFileSync(ps.statePath(), 'utf8');
  assert(!/cookie_value|document\.cookie|"value"/.test(raw), '状态文件不含 cookie 值');
});

test('platformstate: recordFromSnapshot 忽略缺 authenticated 字段的条目（F4）', () => {
  
  const out = ps.recordFromSnapshot({ zhihu: { authenticated: true }, bad: {} }, 'default');
  assert.equal(out.length, 1);
  assert.equal(out[0].platform, 'zhihu');
  assert.equal(ps.readAll().platforms['bad|default'], undefined);
});
