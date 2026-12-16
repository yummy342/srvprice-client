'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const fr = require('../lib/free_resources');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'srvprice-client.js');

function runCli(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'srvpc-fr-'));
  return spawnSync(process.execPath, [BIN, 'free', 'inventory', ...args], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { SRVPRICE_CLIENT_HOME: home }),
  });
}

function validItem(extra) {
  return Object.assign({
    id: 'x', label: 'X', category: 1, channel: 'api', counts_as_fuel: true,
    free_what: 'free', amount: { text: '1' }, source_url: 'https://example.com/',
    verified_at: '2026-12-16', review_by: '2027-01-15', data_policy: 'unknown',
    sensitive_safe: false, onboarding: { mode: 'auto' }, phone_required: false,
  }, extra || {});
}
const docOf = (items) => ({ version: 1, items });

test('free-resources: catalog validates clean', () => {
  const doc = fr.load();
  const errs = fr.validate(doc);
  assert.deepStrictEqual(errs, [], 'catalog validation errors: ' + errs.join('; '));
});

test('free-resources: report(3) order preserved (first 12)', () => {
  const ids = fr.items().map((x) => x.id);
  assert.deepStrictEqual(ids.slice(0, 12), [
    'nvidia-nim', 'cloudflare-workers-ai', 'vercel-ai-gateway', 'kilo', 'requesty',
    'siliconflow', 'modelscope', 'sensenova', 'tavily', 'jina', 'deepgram', 'assemblyai',
  ]);
  for (const id of ['longcat', 'ovhcloud-ai-endpoints', 'worldlabs-atlas']) {
    assert.ok(ids.includes(id), id + ' (观察项应在目录里)');
  }
});

test('free-resources: counts_as_fuel only for category 1-3 + api/cli/mcp', () => {
  for (const it of fr.items()) {
    if (it.counts_as_fuel) {
      assert.ok([1, 2, 3].includes(it.category), it.id + ' category');
      assert.ok(['api', 'cli', 'mcp'].includes(it.channel), it.id + ' channel');
    }
  }
  assert.strictEqual(fr.items().filter((x) => x.counts_as_fuel).length, 9, 'fuel 条目数');
  // 观察项与商用边界未清的 jina/deepgram/assemblyai 不计粮
  const byId = Object.fromEntries(fr.items().map((x) => [x.id, x]));
  assert.strictEqual(byId.longcat.counts_as_fuel, false);
  assert.strictEqual(byId['ovhcloud-ai-endpoints'].counts_as_fuel, false);
  assert.strictEqual(byId['worldlabs-atlas'].counts_as_fuel, false);
  assert.strictEqual(byId.jina.counts_as_fuel, false);
  assert.strictEqual(byId.deepgram.counts_as_fuel, false);
  assert.strictEqual(byId.assemblyai.counts_as_fuel, false);
});

test('free-resources: onboarding by phone_required (需手机号=extension；不需要=auto)', () => {
  const byId = Object.fromEntries(fr.items().map((x) => [x.id, x]));
  for (const id of ['cloudflare-workers-ai', 'kilo', 'requesty', 'tavily', 'jina', 'deepgram', 'assemblyai']) {
    assert.strictEqual(byId[id].phone_required, false, id + ' phone_required=false');
    assert.strictEqual(byId[id].onboarding.mode, 'auto', id + ' should be auto');
  }
  for (const id of ['nvidia-nim', 'vercel-ai-gateway', 'siliconflow', 'modelscope', 'sensenova']) {
    assert.strictEqual(byId[id].phone_required, true, id + ' phone_required=true');
    assert.strictEqual(byId[id].onboarding.mode, 'extension', id + ' should be extension');
  }
  for (const id of ['longcat', 'ovhcloud-ai-endpoints', 'worldlabs-atlas']) {
    assert.strictEqual(byId[id].onboarding.mode, 'none', id + ' should be observe only');
  }
});

test('free-resources: every item carries source/review/data_policy and no secret', () => {
  for (const it of fr.items()) {
    assert.match(it.source_url, /^https:\/\//, it.id + ' source_url');
    assert.ok(it.verified_at && it.review_by, it.id + ' dates');
    assert.ok(it.data_policy && it.data_policy.length > 4, it.id + ' data_policy');
    assert.strictEqual(typeof it.sensitive_safe, 'boolean', it.id + ' sensitive_safe');
  }
  assert.ok(!fr.SECRET_RE.test(JSON.stringify(fr.load())), 'catalog must not contain secret-like tokens');
});

test('free-resources: validate catches bad catalogs', () => {
  assert.deepStrictEqual(fr.validate(null), ['catalog: items missing']);
  assert.ok(fr.validate(docOf([validItem({ id: 'a' }), validItem({ id: 'a' })])).some((e) => /duplicate id/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ category: 9 })])).some((e) => /bad category/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ channel: 'nope' })])).some((e) => /bad channel/.test(e)));
  const fuelBad = fr.validate(docOf([validItem({ category: 4, channel: 'notice', counts_as_fuel: true })]));
  assert.strictEqual(fuelBad.filter((e) => /counts_as_fuel/.test(e)).length, 1, 'fuel 违规只报一条');
  assert.ok(fr.validate(docOf([validItem({ onboarding: { mode: 'auto' }, phone_required: true })])).some((e) => /auto requires/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ onboarding: { mode: 'extension' }, phone_required: false })])).some((e) => /extension requires/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ free_what: 'token sk-abcdef123456' })])).some((e) => /secret/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ review_by: 'TBD' })])).some((e) => /unparseable/.test(e)));
  assert.ok(fr.validate(docOf([validItem({ source_url: 'http://example.com/' })])).some((e) => /https/.test(e)));
});

test('free-resources: query + find + summary helpers', () => {
  const fuel = fr.query({ fuelOnly: true });
  assert.strictEqual(fuel.length, 9, 'fuel count');
  assert.ok(fuel.every((x) => x.counts_as_fuel));
  const mcp = fr.query({ channel: 'mcp' });
  assert.deepStrictEqual(mcp.map((x) => x.id), ['tavily']);
  const auto = fr.query({ onboarding: 'auto' }).map((x) => x.id).sort();
  assert.deepStrictEqual(auto, ['assemblyai', 'cloudflare-workers-ai', 'deepgram', 'jina', 'kilo', 'requesty', 'tavily']);
  const c13 = fr.query({ category: [1, 3] });
  assert.ok(c13.length > 0 && c13.every((x) => [1, 3].includes(x.category)));
  assert.deepStrictEqual(fr.query({ category: '9' }), []);
  // 别名/id 查找
  assert.strictEqual(fr.find('硅基').id, 'siliconflow');
  assert.strictEqual(fr.find('kilo-gateway').id, 'kilo');
  assert.strictEqual(fr.find('nvidia-nim').id, 'nvidia-nim');
  assert.strictEqual(fr.find('no-such-thing'), null);
  // summary 支持注入列表（不依赖真实目录/当前日期）
  const s = fr.summary([
    validItem({ id: 'a', review_by: '2030-01-01' }),
    validItem({ id: 'b', counts_as_fuel: false, channel: 'mcp', onboarding: { mode: 'extension' }, phone_required: true, review_by: '2000-01-01' }),
  ]);
  assert.strictEqual(s.total, 2);
  assert.strictEqual(s.fuel, 1);
  assert.strictEqual(s.stale, 1);
  assert.deepStrictEqual(s.byChannel, { api: 1, mcp: 1 });
  assert.strictEqual(s.byOnboard.auto, 1);
  assert.strictEqual(s.byOnboard.extension, 1);
});

test('free-resources: isStale honors review_by (date-only 按当日结束；非法/缺失算过期)', () => {
  const it = { review_by: '2027-01-15' };
  assert.strictEqual(fr.isStale(it, Date.parse('2026-12-16T00:00:00Z')), false);
  assert.strictEqual(fr.isStale(it, Date.parse('2027-01-15T12:00:00Z')), false, '复核当天不算过期');
  assert.strictEqual(fr.isStale(it, Date.parse('2027-01-16T00:00:00Z')), true);
  assert.strictEqual(fr.isStale({ review_by: 'TBD' }, Date.parse('2026-12-16T00:00:00Z')), true);
  assert.strictEqual(fr.isStale({}, Date.parse('2026-12-16T00:00:00Z')), true);
});

test('free-resources: CLI free inventory --json 可跑、字段齐全', () => {
  const r = runCli(['--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.strictEqual(j.ok, true);
  assert.strictEqual(j.count, 15);
  assert.strictEqual(j.items[0].id, 'nvidia-nim');
  assert.strictEqual(typeof j.items[0].stale, 'boolean');
  assert.strictEqual(j.summary.total, 15);
  assert.strictEqual(j.summary.fuel, 9);
});

test('free-resources: CLI filters --fuel-only/--category 1,3/--channel/--onboarding', () => {
  const r1 = runCli(['--fuel-only', '--json']);
  assert.strictEqual(r1.status, 0, r1.stderr);
  assert.strictEqual(JSON.parse(r1.stdout).count, 9);
  const r2 = runCli(['--category', '1,3', '--json']);
  assert.strictEqual(r2.status, 0, r2.stderr);
  const j2 = JSON.parse(r2.stdout);
  assert.ok(j2.count > 0 && j2.items.every((x) => [1, 3].includes(x.category)));
  const r3 = runCli(['--channel', 'mcp', '--json']);
  assert.deepStrictEqual(JSON.parse(r3.stdout).items.map((x) => x.id), ['tavily']);
  const r4 = runCli(['--onboarding', 'none', '--json']);
  assert.strictEqual(JSON.parse(r4.stdout).count, 3);
});

test('free-resources: CLI 非法/缺值参数报错 exit 2（不静默空列表）', () => {
  for (const args of [['--category', '9'], ['--category'], ['--category', 'abc'], ['--channel', 'zzz'], ['--onboarding', 'x']]) {
    const r = runCli(args);
    assert.strictEqual(r.status, 2, args.join(' ') + ' -> ' + r.status);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.ok, false, args.join(' '));
    assert.ok(j.error);
  }
});

test('free-resources: CLI 文本模式打印行与合计', () => {
  const r = runCli(['--category', '3']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /tavily \[fuel\|c3\|mcp\|auto\|not_sensitive_safe\]/);
  assert.match(r.stdout, /合计 15 条/);
});
