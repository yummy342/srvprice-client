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
