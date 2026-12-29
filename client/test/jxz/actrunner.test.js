'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeBackend } = require('./fake-backend');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-actions-test-'));
process.env.JXZ_CLIENT_STATE_DIR = tmp;

const S = require('../../lib/jxz/state');
const R = require('../../lib/jxz/runner');
const A = require('../../lib/jxz/actrunner');
const { makeApi } = require('../../lib/jxz/api');

function mkd(p) { fs.mkdirSync(p, { recursive: true }); return p; }

function setupSite() {
  const taskId = 'task_site_1';
  const runDir = R.runDirFor(taskId);
  const artDir = path.join(runDir, 'artifacts');
  const snap = 'snap_20261223000000_abcd1234';
  const snapDir = path.join(artDir, snap);
  mkd(snapDir);
  fs.writeFileSync(path.join(snapDir, 'index.html'),
    '<!doctype html><html><head><title>Home</title></head><body><h1>Hi</h1></body></html>\n');
  fs.writeFileSync(path.join(snapDir, 'about.html'),
    '<!doctype html><html><head><title>About</title></head><body>about</body></html>\n');
  fs.writeFileSync(path.join(artDir, 'current.txt'), snap + '\n');
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify({ snapshot_id: snap, files: [] }));
  A.refreshSnapshotManifest(snapDir);
  R.saveRunState(taskId, { task_id: taskId, site_id: 'site_abc', template_id: 'astrowind',
    pipeline_ref: 'static_astro_v1', steps: {} });
  return { taskId, snapDir, snap };
}

test('hook apply（GA4）：注入 head + 标记可逆幂等 + 更新 manifest + 回报 done', async (t) => {
  const { snapDir, snap } = setupSite();
  const before = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8')).artifact_hash;
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const action = { id: 'act_hook_enable', kind: 'site_hook_apply', payload: {
    site_id: 'site_abc', hook: 'ga4', desired: 'enable', config: { measurement_id: 'G-ABC123' } } };

  const out = await A.runAction({ action, api });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.reported, true);
  assert.equal(out.files_modified, 2);
  assert.equal(out.snapshot, snap);
  assert.ok(out.evidence_ref.startsWith('local:hook:ga4:' + snap + ':on:'));

  const rep = be.calls.filter((c) => c.path.endsWith('/report'));
  assert.equal(rep.length, 1);
  assert.equal(rep[0].body.status, 'done');
  assert.equal(rep[0].body.result.applied, true);
  assert.equal(rep[0].body.result.hook, 'ga4');
  assert.equal(rep[0].body.result.snapshot_id, snap);
  assert.ok(rep[0].body.evidence_ref.startsWith('local:hook:ga4:'));
  assert.ok(be.calls.some((c) => c.path.endsWith('/ack')));

  const html = fs.readFileSync(path.join(snapDir, 'index.html'), 'utf8');
  assert.ok(html.includes('<!-- jxz-hook:ga4:start -->'));
  assert.ok(html.includes('googletagmanager.com/gtag/js?id=G-ABC123'));
  assert.ok(html.indexOf('jxz-hook:ga4:start') < html.indexOf('</head>'));
  assert.ok(html.includes('gtag(\'config\',\'G-ABC123\')'));
  const about = fs.readFileSync(path.join(snapDir, 'about.html'), 'utf8');
  assert.ok(about.includes('jxz-hook:ga4:start'));
  // manifest 重算（不含 manifest.json 自身）
  const mf = JSON.parse(fs.readFileSync(path.join(snapDir, 'manifest.json'), 'utf8'));
  assert.notEqual(mf.artifact_hash, before);
  assert.ok(!mf.files.some((f) => f.path === 'manifest.json'));
  assert.equal(R.hashObj(mf.files), mf.artifact_hash);

  // 再跑一次：不重复注入
  const out2 = await A.runAction({ action: { id: 'act_hook_enable', kind: 'site_hook_apply', payload: action.payload }, api });
  assert.equal(out2.ok, true);
  assert.equal(out2.files_modified, 0);
  const html2 = fs.readFileSync(path.join(snapDir, 'index.html'), 'utf8');
  assert.equal(html2.split('jxz-hook:ga4:start').length - 1, 1);

  // 关掉：片段与标记整块移除
  const off = await A.runAction({ action: { id: 'act_hook_disable', kind: 'site_hook_apply', payload: {
    site_id: 'site_abc', hook: 'ga4', desired: 'disable', config: {} } }, api });
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.equal(off.desired, 'disable');
  assert.equal(off.files_modified, 2);
  const html3 = fs.readFileSync(path.join(snapDir, 'index.html'), 'utf8');
  assert.ok(!html3.includes('jxz-hook:ga4'));
  assert.ok(!html3.includes('googletagmanager'));
  const lastRep = be.calls.filter((c) => c.path.endsWith('/report')).pop();
  assert.equal(lastRep.body.result.applied, false);
});

test('hook 配置不合法 / 不支持的挂点 → 不写文件，回报 failed', async (t) => {
  const { snapDir } = setupSite();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });

  let out = await A.runAction({ action: { id: 'act_bad_cfg', kind: 'site_hook_apply', payload: {
    site_id: 'site_abc', hook: 'ga4', desired: 'enable', config: { measurement_id: 'bad id"' } } }, api });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'hook_config_invalid');
  assert.equal(out.reported, true);
  assert.ok(!fs.readFileSync(path.join(snapDir, 'index.html'), 'utf8').includes('jxz-hook'));

  out = await A.runAction({ action: { id: 'act_email', kind: 'site_hook_apply', payload: {
    site_id: 'site_abc', hook: 'email', desired: 'enable', config: {} } }, api });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'hook_not_supported');
  const rep = be.calls.filter((c) => c.path.includes('act_email') && c.path.endsWith('/report')).pop();
  assert.equal(rep.body.status, 'failed');
  assert.equal(rep.body.failure_class, 'hook_not_supported');
  assert.ok(rep.body.evidence_ref);

  // 没有本地快照的站点 → failed 并说明原因
  out = await A.runAction({ action: { id: 'act_nosite', kind: 'site_hook_apply', payload: {
    site_id: 'site_unknown', hook: 'ga4', desired: 'enable', config: { measurement_id: 'G-ABC123' } } }, api });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'local_snapshot_not_found');
});

test('site_auto_update_apply：静态站如实报 noop，不假装修了插件', async (t) => {
  const { snapDir } = setupSite();
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test' });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await A.runAction({ action: { id: 'act_auto', kind: 'site_auto_update_apply', payload: {
    site_id: 'site_abc', desired: 'enable' } }, api });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.noop, true);
  assert.equal(out.reason, 'static_site_has_no_packages');
  const rep = be.calls.filter((c) => c.path.endsWith('/report')).pop();
  assert.equal(rep.body.status, 'done');
  assert.equal(rep.body.result.noop, true);
  assert.ok(fs.existsSync(path.join(snapDir, 'index.html')));

  // 没有本地快照 → 不回报、不假装完成
  const be2 = await startFakeBackend();
  t.after(() => be2.close());
  S.saveState({ api_base: be2.base, client_token: 'tok_test' });
  const api2 = makeApi({ apiBase: be2.base, clientToken: 'tok_test' });
  const out2 = await A.runAction({ action: { id: 'act_auto2', kind: 'site_auto_update_apply', payload: {
    site_id: 'site_unknown', desired: 'enable' } }, api: api2 });
  assert.equal(out2.ok, false);
  assert.equal(out2.reported, false);
  assert.equal(be2.calls.length, 0);
});

test('sales_feed_submit：校验 payload_hash → 生成 Google feed TSV；不代交、不自动回报', async () => {
  const items = [{
    id: 'SALES-BAG-1', title: 'Sales Bag', description: 'A bag', product_type: 'Home > Storage',
    price: '19.9 USD', availability: 'in_stock', image_link: 'https://example.com/bag.jpg',
    identifier_exists: 'yes', brand: 'TestBrand',
  }];
  const payloadHash = R.hashObj(items);
  const action = { id: 'act_feed_1', kind: 'sales_feed_submit', site_id: 'site_abc', run_id: 7,
    payload: { channel_id: 'google_free_listing', run_id: 7, site_id: 'site_abc', site_domain: 'shop.example.com',
      feed: { item_count: 1, items, payload_hash: payloadHash } } };
  const out = await A.runAction({ action });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.manual_submit_required, true);
  assert.equal(out.reported, false);
  assert.equal(out.item_count, 1);
  assert.equal(out.payload_hash, payloadHash);
  assert.ok(out.file.endsWith('google-feed.tsv'));
  const lines = fs.readFileSync(out.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], A.FEED_COLUMNS.join('\t'));
  const cells = lines[1].split('\t');
  assert.equal(cells.length, A.FEED_COLUMNS.length);
  assert.equal(cells[A.FEED_COLUMNS.indexOf('id')], 'SALES-BAG-1');
  assert.equal(cells[A.FEED_COLUMNS.indexOf('price')], '19.9 USD');
  assert.equal(cells[A.FEED_COLUMNS.indexOf('availability')], 'in_stock');
  assert.ok(out.next_command.includes('report-action act_feed_1'));
  assert.ok(fs.existsSync(out.meta_file));

  // 被改过的 feed（哈希不一致）→ 不生成文件，直接拒绝
  const bad = Object.assign({}, action, { id: 'act_feed_2',
    payload: Object.assign({}, action.payload, { feed: { item_count: 1, items: [Object.assign({}, items[0], { price: '0.1 USD' })], payload_hash: payloadHash } }) });
  const outBad = await A.runAction({ action: bad });
  assert.equal(outBad.ok, false);
  assert.equal(outBad.failure_class, 'feed_hash_mismatch');
});
