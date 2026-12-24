'use strict';

const test = require('node:test');
const assert = require('node:assert');
const caps = require('../lib/capabilities');

test('registry loads with version and hash', () => {
  assert.ok(caps.version());
  assert.match(caps.hash(), /^[0-9a-f]{16}$/);
  assert.ok(caps.list().length >= 5);
});

test('every capability has honest status, triggers and command', () => {
  const allowed = ['available', 'beta', 'needs_login', 'coming_soon'];
  for (const cap of caps.list()) {
    assert.ok(cap.id && cap.name && cap.one_liner, cap.id);
    assert.ok(allowed.includes(cap.status), `${cap.id} status=${cap.status}`);
    assert.ok(Array.isArray(cap.triggers) && cap.triggers.length > 0, cap.id);
    if (cap.status !== 'coming_soon') assert.ok(cap.command, `${cap.id} missing command`);
  }
});

test('capability pipelines point at real files and steps are single-sourced', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const pipeline = require('../lib/pipeline');
  const pipe = pipeline.loadMarketing();
  const ids = (pipe.steps || []).map((s) => s.id);
  assert.ok(ids.includes('facts') && ids.includes('report'), ids.join(','));
  for (const cap of caps.list()) {
    if (!cap.pipeline) continue;
    const file = path.join(__dirname, '..', cap.pipeline);
    assert.ok(fs.existsSync(file), `${cap.id} -> ${cap.pipeline} missing`);
  }
  const mcp = require('../lib/mcp_server');
  const names = mcp.toolList().map((t) => t.name);
  assert.strictEqual(new Set(names).size, names.length, 'MCP tool names must be unique');
  for (const cap of caps.list()) {
    assert.ok(names.includes(mcp.capToolName(cap)), `missing tool for ${cap.id}`);
    // 有显式实现（tool 字段）的能力，不能再多出一个按 id 推导的影子工具
    if (cap.tool && cap.tool !== mcp.toolName(cap.id)) {
      assert.ok(!names.includes(mcp.toolName(cap.id)), `shadow tool generated for ${cap.id}: ${mcp.toolName(cap.id)}`);
    }
  }
});

test('every capability belongs to a known section', () => {
  const ids = new Set(caps.sections().map((s) => s.id));
  for (const cap of caps.list()) assert.ok(ids.has(cap.section), `${cap.id} -> ${cap.section}`);
});

test('capability map lists the five sections', () => {
  const text = caps.mapText();
  for (const name of ['服务器', '大模型', '域名', '建站', '营销发布']) {
    assert.ok(text.includes(name), name);
  }
});
