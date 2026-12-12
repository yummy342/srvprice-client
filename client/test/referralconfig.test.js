'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const rc = require('../lib/referralconfig');

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    pubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privPem: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

function envelopeFor(config, privPem, keyId) {
  const payload = Buffer.from(JSON.stringify(config), 'utf8');
  const sig = crypto.sign(null, payload, privPem);
  return { v: 1, version: config.version, generated_at: config.generated_at || '2026-12-12T00:00:00Z', key_id: keyId || 'test', payload_b64: payload.toString('base64'), sig_b64: sig.toString('base64') };
}

const BASE_CFG = {
  version: 3,
  generated_at: '2026-12-12T00:00:00Z',
  valid_until: '2027-01-01T00:00:00Z',
  entries: [
    { id: 'silicon-model', vendor: 'silicon', product_line: 'model', status: 'active', url: 'https://cloud.siliconflow.cn/i/RI0V2v5z', invite_code: 'RI0V2v5z', official_fallback_url: 'https://cloud.siliconflow.cn/', rules_checked_at: '2026-12-02', requires_user_click: true, ranking_weight: 0 },
    { id: 'xunfei-model', vendor: 'xunfei', product_line: 'model', status: 'expired', url: null, official_fallback_url: 'https://maas.xfyun.cn/', requires_user_click: true }
  ]
};

test('verifyEnvelope：合法签名通过', () => {
  const k = keypair();
  const v = rc.verifyEnvelope(envelopeFor(BASE_CFG, k.privPem), k.pubPem);
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.config.version, 3);
  assert.strictEqual(v.config.entries.length, 2);
});

test('verifyEnvelope：篡改 payload 必须失败', () => {
  const k = keypair();
  const env = envelopeFor(BASE_CFG, k.privPem);
  const tampered = JSON.parse(Buffer.from(env.payload_b64, 'base64').toString('utf8'));
  tampered.version = 99;
  env.payload_b64 = Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64');
  const v = rc.verifyEnvelope(env, k.pubPem);
  assert.strictEqual(v.ok, false);
  assert.match(v.error, /signature/);
});

test('verifyEnvelope：换一把公钥必须失败', () => {
  const a = keypair(); const b = keypair();
  const v = rc.verifyEnvelope(envelopeFor(BASE_CFG, a.privPem), b.pubPem);
  assert.strictEqual(v.ok, false);
});

test('verifyEnvelope：结构缺字段/版本不支持', () => {
  assert.strictEqual(rc.verifyEnvelope(null).ok, false);
  assert.strictEqual(rc.verifyEnvelope({ v: 2 }).ok, false);
  const k = keypair();
  const env = envelopeFor(BASE_CFG, k.privPem);
  delete env.sig_b64;
  assert.strictEqual(rc.verifyEnvelope(env, k.pubPem).ok, false);
});

test('isEntryUsable：active/https/有效期', () => {
  const now = Date.parse('2026-12-12T00:00:00Z');
  assert.strictEqual(rc.isEntryUsable({ status: 'active', url: 'https://x.test/i/1' }, now), true);
  assert.strictEqual(rc.isEntryUsable({ status: 'active', invite_code: 'ABC' }, now), true);
  assert.strictEqual(rc.isEntryUsable({ status: 'active', url: 'http://x.test/i/1' }, now), false);
  assert.strictEqual(rc.isEntryUsable({ status: 'active' }, now), false);
  assert.strictEqual(rc.isEntryUsable({ status: 'paused', url: 'https://x.test/i/1' }, now), false);
  assert.strictEqual(rc.isEntryUsable({ status: 'active', url: 'https://x.test/i/1', valid_until: '2026-12-01T00:00:00Z' }, now), false);
});

test('chooseConfig：远端新版本优先', () => {
  const k = keypair();
  const remote = rc.verifyEnvelope(envelopeFor(BASE_CFG, k.privPem), k.pubPem);
  const cached = { ok: true, config: Object.assign({}, BASE_CFG, { version: 2 }) };
  const r = rc.chooseConfig(remote, cached, Date.parse('2026-12-12T00:00:00Z'));
  assert.strictEqual(r.source, 'network');
  assert.strictEqual(r.config.version, 3);
});

test('chooseConfig：远端旧版本不覆盖缓存（版本不降级）', () => {
  const remote = { ok: true, config: Object.assign({}, BASE_CFG, { version: 1 }) };
  const cached = { ok: true, config: Object.assign({}, BASE_CFG, { version: 9 }) };
  const r = rc.chooseConfig(remote, cached, Date.parse('2026-12-12T00:00:00Z'));
  assert.strictEqual(r.source, 'cache');
  assert.strictEqual(r.config.version, 9);
});

test('chooseConfig：网络失败用缓存；都过期则回退 none', () => {
  const cached = { ok: true, config: BASE_CFG };
  let r = rc.chooseConfig({ ok: false, error: 'timeout' }, cached, Date.parse('2026-12-12T00:00:00Z'));
  assert.strictEqual(r.source, 'cache');
  const expired = Object.assign({}, BASE_CFG, { valid_until: '2026-12-01T00:00:00Z' });
  r = rc.chooseConfig({ ok: false, error: 'timeout' }, { ok: true, config: expired }, Date.parse('2026-12-12T00:00:00Z'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.source, 'none');
});

test('listEntries/openEntry：active 才可打开，其余给官方回退', () => {
  const list = rc.listEntries({ entries: BASE_CFG.entries }, Date.parse('2026-12-12T00:00:00Z'));
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].usable, true);
  assert.strictEqual(list[1].usable, false);
  const ok = rc.openEntry({ entries: BASE_CFG.entries }, 'silicon-model');
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.url, 'https://cloud.siliconflow.cn/i/RI0V2v5z');
  const no = rc.openEntry({ entries: BASE_CFG.entries }, 'xunfei-model');
  assert.strictEqual(no.ok, false);
  assert.strictEqual(no.official_fallback_url, 'https://maas.xfyun.cn/');
  assert.strictEqual(rc.openEntry({ entries: BASE_CFG.entries }, 'nope').ok, false);
});

test('模块不包含自动打开/静默访问逻辑（openEntry 只返回数据）', () => {
  const src = require('fs').readFileSync(require.resolve('../lib/referralconfig'), 'utf8');
  assert.ok(!/child_process/.test(src), 'referralconfig 不得 spawn 进程');
  assert.ok(!/https\.request/.test(src) || /function httpsGetJson/.test(src), '只有 load() 的网络读取');
  const r = rc.openEntry({ entries: BASE_CFG.entries }, 'silicon-model');
  assert.deepStrictEqual(Object.keys(r).sort(), ['id', 'invite_code', 'ok', 'url']);
});
