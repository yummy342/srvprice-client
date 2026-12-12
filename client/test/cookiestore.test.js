'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srvcookies-'));
process.env.SRVPRICE_COOKIE_DIR = tmp;

const cs = require('../lib/cookiestore');

const C = (domain, name, value) => ({ domain, name, value, hostOnly: false, path: '/', secure: true, httpOnly: true, sameSite: 'lax' });

test('safeId：清洗/兜底', () => {
  assert.strictEqual(cs.safeId('acc2'), 'acc2');
  assert.strictEqual(cs.safeId('a/b c'), 'a_b_c');
  assert.strictEqual(cs.safeId(''), 'default');
  assert.strictEqual(cs.safeId('..'), 'default'); // 拒绝路径穿越
  assert.strictEqual(cs.safeId('.'), 'default');
});

test('resolveAccountId：显式优先；可从平台主账号派生；不以 accN 兜底', () => {
  assert.strictEqual(cs.resolveAccountId('someone@example.com'), 'someone@example.com');
  const plats = { '.csdn.net': { by: 'cookie:UserName', id: 'alice' }, '.aliyun.com': { by: 'aliyun_pk', id: '1192039159078549' } };
  // 检测到的平台主账号优先于 config；ignoreConfigured 让测试不依赖本机配置。
  assert.strictEqual(cs.resolveAccountId('', plats, { ignoreConfigured: true }), 'aliyun_1192039159078549');
  const fallback = cs.resolveAccountId();
  // 无配置/无可派生账号时返回 null，而不是退回 acc2/acc1
  assert.ok(fallback === null || (typeof fallback === 'string' && !/^acc\d/i.test(fallback)));
});

test('primaryPlatformAccount：优先级 aliyun > csdn，key 平台_id', () => {
  const plats = {
    '.csdn.net': { by: 'cookie:UserName', id: 'alice' },
    '.aliyun.com': { by: 'aliyun_pk', id: '1192039159078549', display: '119…49' }
  };
  const p = cs.primaryPlatformAccount(plats);
  assert.strictEqual(p.label, 'aliyun');
  assert.strictEqual(p.key, 'aliyun_1192039159078549');
  assert.strictEqual(cs.primaryPlatformAccount({ '.csdn.net': { by: 'cookie:UserName', id: 'alice' } }).key, 'csdn_alice');
  assert.strictEqual(cs.primaryPlatformAccount({}), null);
});

test('mask：短值全遮，长值保留前3后2', () => {
  assert.strictEqual(cs.mask('12345'), '***');
  assert.strictEqual(cs.mask('12345678'), '***');
  assert.strictEqual(cs.mask('1192039159078549'), '119…49');
  assert.strictEqual(cs.mask(null), null);
});

test('detectPlatforms：阿里云 PK 直接记 id；登录名只记哈希', () => {
  const p1 = cs.detectPlatforms([C('.aliyun.com', 'login_current_pk', '1192039159078549')]);
  assert.strictEqual(p1['.aliyun.com'].by, 'aliyun_pk');
  assert.strictEqual(p1['.aliyun.com'].id, '1192039159078549');
  assert.ok(!String(p1['.aliyun.com'].display).includes('203915'));

  const p2 = cs.detectPlatforms([C('.aliyun.com', 'login_aliyunid', 'nick*613010491')]);
  assert.strictEqual(p2['.aliyun.com'].by, 'aliyun_loginid_hash');
  assert.match(p2['.aliyun.com'].id_hash, /^[0-9a-f]{16}$/);
  assert.strictEqual(p2['.aliyun.com'].id, undefined);
});

test('detectPlatforms：通用用户名字段 + 指纹兜底（不落明文）', () => {
  const p1 = cs.detectPlatforms([C('blog.csdn.net', 'UserName', 'alice')]);
  assert.strictEqual(p1['blog.csdn.net'].id, 'alice');

  const p2 = cs.detectPlatforms([C('example.com', 'sessionid', 'SECRET-TOKEN-123')]);
  assert.strictEqual(p2['example.com'].by, 'fingerprint');
  assert.match(p2['example.com'].id_hash, /^[0-9a-f]{16}$/);
  assert.strictEqual(p2['example.com'].display, null);
  assert.ok(!JSON.stringify(p2).includes('SECRET'));

  assert.deepStrictEqual(cs.detectPlatforms([C('static.example.com', 'theme', 'dark')]), {});
});

test('buildState：检出同域名平台账号变化', () => {
  const cookies = [C('.aliyun.com', 'login_current_pk', '1192039159078549')];
  const state = cs.buildState({ accountId: 'acc2', nodeId: 'node-a', cookies });
  assert.strictEqual(state.version, 2);
  assert.strictEqual(state.account_id, 'acc2');
  assert.strictEqual(state.node_id, 'node-a');
  assert.strictEqual(state.cookies.length, 1);
  const changed = cs.buildState({
    accountId: 'acc2', nodeId: 'node-a',
    cookies: [C('.aliyun.com', 'login_current_pk', '1999999999999999')],
    previous: state
  });
  assert.strictEqual(changed.changed_platform_accounts.length, 1);
  assert.strictEqual(changed.changed_platform_accounts[0].domain, '.aliyun.com');
});

test('writeState/readState：按账号分包、覆盖前备份、旧扁平包回退', () => {
  const st = cs.buildState({ accountId: 'acc2', nodeId: 'node-a', cookies: [C('a.com', 'UserName', 'alice')] });
  const w1 = cs.writeState('acc2', st);
  assert.ok(fs.existsSync(w1.file));
  assert.strictEqual(w1.backup, null);
  // 第二次写 → 备份旧包
  const st2 = cs.buildState({ accountId: 'acc2', nodeId: 'node-a', cookies: [C('a.com', 'UserName', 'bob')] });
  const w2 = cs.writeState('acc2', st2);
  assert.ok(w2.backup && fs.existsSync(w2.backup));
  // 两个客户端账号互不覆盖
  const w3 = cs.writeState('acc1', cs.buildState({ accountId: 'acc1', cookies: [C('a.com', 'UserName', 'carol')] }));
  assert.notStrictEqual(w1.file, w3.file);
  const r = cs.readState('acc2');
  assert.strictEqual(r.legacy, false);
  assert.strictEqual(r.state.account_id, 'acc2');
  // 未知账号回退旧版扁平包
  fs.writeFileSync(path.join(tmp, 'state.json'), JSON.stringify({ saved_at: 'x', cookies: [C('old.com', 'k', 'v')] }), { mode: 0o600 });
  const legacy = cs.readState('missing');
  assert.strictEqual(legacy.legacy, true);
  assert.strictEqual(legacy.state.cookies.length, 1);
  // listAccounts 带 legacy 标记
  const list = cs.listAccounts();
  assert.ok(list.some((a) => a.account_id === 'acc2'));
  assert.ok(list.some((a) => a.legacy === true));
});

test.after(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
