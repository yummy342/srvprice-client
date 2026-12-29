'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startFakeBackend } = require('./fake-backend');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jxz-feedupload-test-'));
process.env.JXZ_CLIENT_STATE_DIR = tmp;

const S = require('../../lib/jxz/state');
const R = require('../../lib/jxz/runner');
const A = require('../../lib/jxz/actrunner');
const BC = require('../../lib/jxz/bridgeclient');
const { createBridge } = require('../../lib/jxz/bridge');
const { makeApi } = require('../../lib/jxz/api');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function feedAction(id, items) {
  return { id, kind: 'sales_feed_submit', site_id: 'site_abc', run_id: 7,
    payload: { channel_id: 'google_free_listing', run_id: 7, site_id: 'site_abc', site_domain: 'shop.example.com',
      feed: { item_count: items.length, items, payload_hash: R.hashObj(items) } } };
}

const ITEMS = [{ id: 'SALES-BAG-1', title: 'Sales Bag', description: 'A bag', product_type: 'Home > Storage',
  price: '19.9 USD', availability: 'in_stock', image_link: 'https://example.com/bag.jpg',
  identifier_exists: 'yes', brand: 'TestBrand' }];

// 模拟扩展：长轮询 /ext/poll 取命令 → 按 responder 构造结果 → /ext/report
function startSimExtension(bridgePort, extToken, responder) {
  let stopped = false;
  const seen = [];
  const p = (async () => {
    while (!stopped) {
      let data;
      try {
        const r = await fetch(`http://127.0.0.1:${bridgePort}/ext/poll?token=${extToken}&wait=150`);
        data = await r.json();
      } catch (_) { await sleep(100); continue; }
      for (const cmd of (data.commands || [])) {
        seen.push(cmd);
        const body = await responder(cmd);
        await fetch(`http://127.0.0.1:${bridgePort}/ext/report`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.assign({ token: extToken, id: cmd.id }, body)),
        }).catch(() => {});
      }
    }
  })();
  return { seen, stop: async () => { stopped = true; await Promise.race([p, sleep(500)]); } };
}

// 注：google_feed_upload_v1 流程定义与扩展 manifest 的校验用例留在 jxz-client（扩展目录不在 srvprice-client 里）。

test('sales_feed_submit --upload：扩展流程成功 → 回报 action done（带 platform_ref / item_count / submitted_at）', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test', port: 0 });
  const bridge = createBridge({ port: 0, extToken: 'ext_tok', pollWaitMs: 300 });
  const bport = await bridge.listen();
  t.after(() => bridge.close());
  S.saveState({ port: bport });

  const sim = startSimExtension(bport, 'ext_tok', async (cmd) => ({
    type: 'run_flow', ok: true, status: 'done',
    result: { platform_ref: 'FEED-99887766', evidence_url: 'https://merchantcenter.google.com/feeds',
      evidence_title: 'Feeds - Merchant Center', finished_at: '2026-12-23T02:00:00Z',
      steps_done: [{ action: 'click_text', ok: true }, { action: 'set_file_input', ok: true }] },
  }));
  t.after(() => sim.stop());
  // 等扩展先连上桥（hello）
  await fetch(`http://127.0.0.1:${bport}/ext/hello`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'ext_tok', version: '0.1.0' }) });

  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const action = feedAction('act_feed_up_1', ITEMS);
  const out = await A.runAction({ action, api, upload: true, uploadWaitMs: 12000,
    deps: { runCommand: (port, cmd, o) => BC.runCommand(port, cmd, { timeoutMs: o.timeoutMs, pollMs: 80 }) } });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.auto_uploaded, true);
  assert.equal(out.manual_submit_required, false);
  assert.equal(out.platform_ref, 'FEED-99887766');
  assert.equal(out.item_count, 1);
  assert.ok(out.evidence_ref.startsWith('ext:feed:google:act_feed_up_1:cmd_'));
  assert.ok(fs.existsSync(out.file));

  // 扩展收到的命令：run_flow + 本地 TSV 路径 + 流程名
  assert.equal(sim.seen.length, 1);
  assert.equal(sim.seen[0].type, 'run_flow');
  assert.equal(sim.seen[0].flow, 'google_feed_upload_v1');
  assert.equal(sim.seen[0].file_path, out.file);
  assert.equal(sim.seen[0].action_id, 'act_feed_up_1');

  // 后端收到 report-action(done)：平台受理引用等
  const rep = be.calls.filter((c) => c.path.endsWith('/actions/act_feed_up_1/report')).pop();
  assert.equal(rep.body.status, 'done');
  assert.equal(rep.body.platform_ref, 'FEED-99887766');
  assert.equal(rep.body.item_count, 1);
  assert.equal(rep.body.submitted_at, '2026-12-23T02:00:00Z');
  assert.equal(rep.body.result.via, 'extension_flow');
  assert.equal(rep.body.result.platform_ref, 'FEED-99887766');
  assert.ok(rep.body.evidence_ref.startsWith('ext:feed:google:'));
  assert.ok(be.calls.some((c) => c.path.endsWith('/actions/act_feed_up_1/ack')));
});

test('sales_feed_submit --upload：扩展流程失败 → 回报 failed(upload_flow_failed)，给出手动兜底', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  const bridge = createBridge({ port: 0, extToken: 'ext_tok', pollWaitMs: 300 });
  const bport = await bridge.listen();
  t.after(() => bridge.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test', port: bport });

  const sim = startSimExtension(bport, 'ext_tok', async () => ({
    type: 'run_flow', ok: false, status: 'failed', error: 'step_failed:click_text:Feeds',
    result: { steps_done: [{ action: 'click_text', ok: false }], kept_tab_open: true },
  }));
  t.after(() => sim.stop());
  await fetch(`http://127.0.0.1:${bport}/ext/hello`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'ext_tok' }) });

  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  const out = await A.runAction({ action: feedAction('act_feed_up_2', ITEMS), api, upload: true, uploadWaitMs: 12000,
    deps: { runCommand: (port, cmd, o) => BC.runCommand(port, cmd, { timeoutMs: o.timeoutMs, pollMs: 80 }) } });
  assert.equal(out.ok, false);
  assert.equal(out.failure_class, 'upload_flow_failed');
  assert.equal(out.reported, true);
  assert.equal(out.manual_submit_required, true);
  assert.ok(out.instructions);
  const rep = be.calls.filter((c) => c.path.endsWith('/actions/act_feed_up_2/report')).pop();
  assert.equal(rep.body.status, 'failed');
  assert.equal(rep.body.failure_class, 'upload_flow_failed');
  assert.ok(rep.body.evidence_ref.startsWith('ext:feed_failed:act_feed_up_2:'));
});

test('sales_feed_submit --upload：扩展没连上 / 桥没跑 → 不回报，动作留队列，给手动上传命令', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  const bridge = createBridge({ port: 0, extToken: 'ext_tok', pollWaitMs: 200 });
  const bport = await bridge.listen();
  t.after(() => bridge.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test', port: bport });
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });

  // 桥在，但扩展没连
  const out1 = await A.runAction({ action: feedAction('act_feed_up_3', ITEMS), api, upload: true, uploadWaitMs: 5000,
    deps: { runCommand: (port, cmd, o) => BC.runCommand(port, cmd, { timeoutMs: o.timeoutMs, pollMs: 80 }) } });
  assert.equal(out1.ok, false);
  assert.equal(out1.upload_blocked, 'EXTENSION_NOT_CONNECTED');
  assert.equal(out1.reported, false);
  assert.equal(out1.manual_submit_required, true);
  assert.ok(out1.next_command.includes('report-action act_feed_up_3'));
  assert.equal(be.calls.filter((c) => c.path.endsWith('/report')).length, 0);

  // 桥没跑（端口指向没人听的地址）
  S.saveState({ port: 1 });
  const out2 = await A.runAction({ action: feedAction('act_feed_up_4', ITEMS), api, upload: true, uploadWaitMs: 5000 });
  assert.equal(out2.ok, false);
  assert.equal(out2.upload_blocked, 'BRIDGE_DOWN');
  assert.equal(out2.reported, false);
  assert.ok(out2.manual_submit_required);
});

test('config.sales_feed.auto_upload=true 时 action-do 默认自动上传；不开则保持人工兜底', async (t) => {
  const be = await startFakeBackend();
  t.after(() => be.close());
  S.saveState({ api_base: be.base, client_token: 'tok_test', port: 1 }); // 桥不在 → 快速拿到 BRIDGE_DOWN
  const api = makeApi({ apiBase: be.base, clientToken: 'tok_test' });
  // 默认（配置关闭，无 --upload）：保持原行为，只生成 TSV，不试图上传
  const off = await A.runAction({ action: feedAction('act_feed_cfg_off', ITEMS), api });
  assert.equal(off.ok, true);
  assert.equal(off.manual_submit_required, true);
  assert.equal(off.reported, false);
  assert.equal(be.calls.length, 0);
  // 配置打开：自动尝试上传（这里桥不在，应返回 upload_blocked 且不回报）
  S.writeJson(path.join(tmp, 'config.json'), { sales_feed: { auto_upload: true } });
  const on = await A.runAction({ action: feedAction('act_feed_cfg_on', ITEMS), api,
    uploadWaitMs: 2000,
    deps: { runCommand: async () => { throw Object.assign(new Error('bridge down'), { code: 'BRIDGE_DOWN' }); } } });
  assert.equal(on.ok, false);
  assert.equal(on.upload_blocked, 'BRIDGE_DOWN');
  assert.equal(on.reported, false);
  assert.equal(be.calls.length, 0);
});
