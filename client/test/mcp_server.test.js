'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');

function runMcp(lines) {
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'srvprice-client.js'), 'mcp', 'serve'], {
    input: lines.map((x) => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 30000,
  });
}

test('MCP：initialize/工具列表/调用后 stdin 关闭能干净退出并返回响应', () => {
  const r = runMcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'srvprice_main_features', arguments: {} } },
  ]);
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const init = msgs.find((x) => x.id === 1);
  const list = msgs.find((x) => x.id === 2);
  const call = msgs.find((x) => x.id === 3);
  assert.ok(init.result.instructions.includes('7 个功能'));
  assert.ok(list.result.tools.some((t) => t.name === 'srvprice_main_features'));
  assert.ok(call.result.content[0].text.includes('营销发布新建'));
});

test('MCP：model.savings_plan 工具 schema 必须 model 必填（与特判 handler 一致）', () => {
  const r = runMcp([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const list = JSON.parse(String(r.stdout).trim().split(/\r?\n/).find(Boolean));
  const tool = list.result.tools.find((t) => t.name === 'srvprice_model_savings_plan');
  assert.ok(tool, 'srvprice_model_savings_plan missing');
  assert.deepStrictEqual(tool.inputSchema.required, ['model']);
  assert.ok(tool.inputSchema.properties.model);
});

test('MCP：workflow 工具注册，dry_run 一句话调用返回稳定信封', () => {
  const tmp = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'srvpc-mcpwf-'));
  const md = require('path').join(tmp, 'a.md');
  require('fs').writeFileSync(md, '# 测试文章\n正文');
  const r = runMcp([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'srvprice_workflow_run', arguments: { file: md, platforms: ['jianshu'], publish: true, dry_run: true } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'srvprice_marketing_workflow', arguments: {} } },
  ], { SRVPRICE_CLIENT_HOME: tmp });
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const list = msgs.find((x) => x.id === 1);
  assert.ok(list.result.tools.some((t) => t.name === 'srvprice_workflow_run'));
  assert.ok(list.result.tools.some((t) => t.name === 'srvprice_workflow_status'));
  assert.ok(list.result.tools.some((t) => t.name === 'srvprice_marketing_workflow'));
  const call = msgs.find((x) => x.id === 2);
  const env = JSON.parse(call.result.content[0].text);
  assert.equal(env.dry_run, true);
  assert.ok(env.run_id && env.platforms.jianshu);
  assert.equal(env.platforms.jianshu.state, 'needs_login', '未探测登录态时停 needs_login');
  const plan = JSON.parse(msgs.find((x) => x.id === 3).result.content[0].text);
  assert.equal(plan.capability.id, 'marketing.workflow');
  assert.match(plan.next_action.command, /workflow run --today/);
});

test('MCP：srvprice_model_support 工具存在且可调用（video profile）', () => {
  const r = runMcp([
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'srvprice_model_support', arguments: { profile: 'video' } } },
  ]);
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const list = msgs.find((x) => x.id === 1);
  assert.ok(list.result.tools.some((t) => t.name === 'srvprice_model_support'));
  const call = msgs.find((x) => x.id === 2);
  assert.match(call.result.content[0].text, /auto\/tts/);
});

test('MCP：srvprice_best_plan 工具存在且能算最优组合（离线快照）', () => {
  const { spawnSync: sp } = require('child_process');
  const r = sp(process.execPath, [path.join(__dirname, '..', 'bin', 'srvprice-client.js'), 'mcp', 'serve'], {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'srvprice_best_plan', arguments: { model: 'qwen-plus', tokens: 30000000 } } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8', timeout: 30000,
    env: Object.assign({}, process.env, { SRVPRICE_PLANS_OFFLINE: '1' }),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const list = msgs.find((x) => x.id === 1);
  const tool = list.result.tools.find((t) => t.name === 'srvprice_best_plan');
  assert.ok(tool, 'srvprice_best_plan missing');
  assert.deepStrictEqual(tool.inputSchema.required, ['model', 'tokens']);
  const call = msgs.find((x) => x.id === 2);
  assert.match(call.result.content[0].text, /最优选择：/);
  const env = JSON.parse(call.result.content[1].text);
  assert.strictEqual(env.ok, true);
  assert.strictEqual(env.pick.kind, 'resource_pack');
  assert.strictEqual(env.pick.cost_cny, 34.98);
});

test('MCP：srvprice_tokenexchage_market 工具注册（action 必填 + 枚举）', () => {
  const r = runMcp([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const list = JSON.parse(String(r.stdout).trim().split(/\r?\n/).find(Boolean));
  const tool = list.result.tools.find((t) => t.name === 'srvprice_tokenexchage_market');
  assert.ok(tool, 'srvprice_tokenexchage_market missing');
  assert.deepStrictEqual(tool.inputSchema.required, ['action']);
  assert.ok(tool.inputSchema.properties.action.enum.includes('buy'));
  assert.ok(tool.inputSchema.properties.action.enum.includes('sell'));
  assert.match(tool.description, /直接使用|三条|并列/);
});

test('MCP：srvprice_site_guide schema 带 subject/goal/country/subject_type，且无影子工具', () => {
  const r = runMcp([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  const list = JSON.parse(String(r.stdout).trim().split(/\r?\n/).find(Boolean));
  const names = list.result.tools.map((t) => t.name);
  const tool = list.result.tools.find((t) => t.name === 'srvprice_site_guide');
  assert.ok(tool, 'srvprice_site_guide missing');
  for (const k of ['subject', 'goal', 'subject_type', 'country']) {
    assert.ok(tool.inputSchema.properties[k], `site_guide schema missing ${k}`);
  }
  for (const shadow of ['srvprice_model_best_plan', 'srvprice_model_tokenexchage_market', 'srvprice_model_find_plan', 'srvprice_model_token_plans']) {
    assert.ok(!names.includes(shadow), `shadow tool present: ${shadow}`);
  }
});

test('MCP：srvprice_find_plan / srvprice_token_plans 调用有真实 handler（离线快照）', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'srvprice-client.js'), 'mcp', 'serve'], {
    input: [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'srvprice_find_plan', arguments: { model: 'qwen-plus' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'srvprice_token_plans', arguments: {} } },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    encoding: 'utf8', timeout: 30000,
    env: Object.assign({}, process.env, { SRVPRICE_PLANS_OFFLINE: '1' }),
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const msgs = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x));
  const a = msgs.find((x) => x.id === 1);
  const b = msgs.find((x) => x.id === 2);
  assert.match(a.result.content[0].text, /省钱方案/);
  assert.ok(Array.isArray(JSON.parse(a.result.content[1].text).matches));
  assert.match(b.result.content[0].text, /Token Plan/);
  assert.ok(JSON.parse(b.result.content[1].text).count > 0);
});

test('MCP：srvprice_site_guide 调用走 siteguide（本地 mock 建小站接口）', async (t) => {
  const http = require('http');
  const { spawn } = require('child_process');
  const json = (res, obj) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); };
  const srv = http.createServer((req, res) => {
    const u = req.url;
    if (u === '/jxz/api/intent/options') return json(res, {
      subjects: [{ code: 'hk', label: '香港主体', aliases: ['香港'] }],
      goals: [{ code: 'store', aliases: ['独立站'] }],
      subject_types: [{ code: 'company', aliases: ['企业'] }],
    });
    if (u === '/jxz/api/catalog/pipeline') return json(res, { version: 'pipe-v1', steps: [] });
    if (u === '/jxz/api/catalog/compliance-pages?subject=hk') return json(res, { data_date: '2026-12-14', disclaimer: '', pages: [], content_items: [{ key: 'img', label: '商品图权利来源', gate: '上线前必须确认' }] });
    if (u === '/jxz/api/catalog/specials') return json(res, { data_date: '2026-12-14', checked_range: '', items: [] });
    if (u === '/jxz/api/catalog/infra') return json(res, { permanent_free: [] });
    if (u.startsWith('/jxz/api/recommendations')) return json(res, { branch: 'ok', payments: [{ id: 'stripe', name: 'Stripe', desc: 'ok' }], recommended: [], fallback: [], fallback_note: '', recommendable_count: 0, message: '' });
    if (u === '/jxz/api/meta') return json(res, { data_dates: { templates: '2026-12-14' } });
    res.statusCode = 404; res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const baseUrl = 'http://127.0.0.1:' + srv.address().port;
  // 必须异步 spawn：mock server 在本进程里，spawnSync 会阻塞事件循环导致服务不应答
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'srvprice-client.js'), 'mcp', 'serve'], {
    env: Object.assign({}, process.env, { SRVPRICE_SITE: baseUrl }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'srvprice_site_guide', arguments: { subject: '香港', goal: 'store' } } }) + '\n');
  const r = await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    setTimeout(() => { try { child.kill(); } catch (_) {} resolve({ code: -1, stdout, stderr }); }, 15000);
  });
  assert.strictEqual(r.code, 0, r.stderr);
  const msg = JSON.parse(String(r.stdout).trim().split(/\r?\n/).find(Boolean));
  assert.ok(msg.result, JSON.stringify(msg.error || {}));
  assert.match(msg.result.content[0].text, /香港主体/);
  assert.match(msg.result.content[0].text, /Stripe/);
  const payload = JSON.parse(msg.result.content[1].text);
  assert.strictEqual(payload.intent.subject, 'hk');
  assert.strictEqual(payload.intent.subject_type, null);
});

