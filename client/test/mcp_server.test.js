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
