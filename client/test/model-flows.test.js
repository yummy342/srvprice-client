'use strict';

// extension 第一期（二转 P0）流程库回归：
// - 9 条 model.* flow 全部可加载、无校验错误
// - active/draft 状态与一期结论一致
// - 每条 flow 都有 entry / steps / verify，dry-run 不留未解析变量

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { loadFlows, planFlow, resolveFlowVars } = require('../lib/flows');

const FLOWS_DIR = path.join(__dirname, '..', 'flows');

const ACTIVE = new Set([
  'model.dashscope.key',
  'model.volcengine.key',
  'model.qiniu.key',
  'model.silicon.invite',
  'model.silicon.key',
  'model.dmx.key',
  'model.novita.key',
  'model.modelscope.key'
]);

const DRAFT = new Set([
  'model.poixe.invite',
  'model.poixe.key',
  'model.poixe.onboard',
  'model.silicon.onboard',
  'model.aihubmix.key',
  'model.modelverse.key'
]);

function modelFlows() {
  return loadFlows(FLOWS_DIR).filter((x) => x.flow && String(x.flow.id || '').startsWith('model.'));
}

test('extension 第一期：14 条 model flow 全部加载且校验通过', () => {
  const flows = modelFlows();
  assert.strictEqual(flows.length, 14);
  for (const x of flows) {
    assert.deepStrictEqual(x.errors, [], `${x.file} 校验失败：${x.errors.join('; ')}`);
    assert.ok(x.flow.entry, `${x.flow.id} 缺 entry`);
    assert.ok(Array.isArray(x.flow.steps) && x.flow.steps.length >= 2, `${x.flow.id} steps 不足`);
  }
});

test('extension 第一期：active / draft 集合与结论一致', () => {
  const flows = modelFlows();
  const active = new Set(flows.filter((x) => x.flow.status === 'active').map((x) => x.flow.id));
  const draft = new Set(flows.filter((x) => x.flow.status === 'draft').map((x) => x.flow.id));
  assert.deepStrictEqual([...active].sort(), [...ACTIVE].sort());
  assert.deepStrictEqual([...draft].sort(), [...DRAFT].sort());
});

test('extension 第一期：每条 step 有 verify / fail_when，dry-run 无未解析变量', () => {
  for (const x of modelFlows()) {
    const flow = x.flow;
    for (const s of flow.steps) {
      assert.ok(s.verify && Object.keys(s.verify).length > 0, `${flow.id}/${s.step_id} 缺 verify`);
      assert.ok(s.fail_when && typeof s.fail_when === 'object', `${flow.id}/${s.step_id} 缺 fail_when`);
    }
    const resolved = resolveFlowVars(flow, Object.assign({}, flow.variables || {}));
    assert.deepStrictEqual(resolved.unresolved, [], `${flow.id} 有未解析变量：${resolved.unresolved.join(', ')}`);
    const plan = planFlow(resolved.flow);
    assert.deepStrictEqual(plan.unresolved_placeholders, [], `${flow.id} 有未解析命令变量`);
  }
});

test('onboard flow：入口必须是运行时 invite_url，不含硬编码邀请链接', () => {
  for (const id of ['model.poixe.onboard', 'model.silicon.onboard']) {
    const hit = modelFlows().find((x) => x.flow.id === id);
    assert.ok(hit, `${id} 不存在`);
    assert.strictEqual(hit.flow.entry, '{{invite_url}}', `${id} entry 不是 invite_url`);
    assert.ok(hit.flow.variables && hit.flow.variables.invite_url, `${id} 未声明 invite_url 变量`);
    assert.ok(!/^https?:\/\//i.test(hit.flow.entry), `${id} 不应硬编码 URL`);
    const rf = resolveFlowVars(hit.flow, {});
    assert.ok(rf.missing.includes('invite_url'), `${id} 缺配置时应提示 invite_url`);
  }
});

test('extension 第一期：邀请类 flow 带 extract_invite，key 类 flow 不碰明文 key', () => {
  for (const x of modelFlows()) {
    const flow = x.flow;
    const raw = JSON.stringify(flow);
    assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(raw), `${flow.id} 疑似写入明文 key`);
    if (/\.invite$/.test(flow.id) && flow.id !== 'model.poixe.invite') {
      assert.ok(flow.steps.some((s) => s.do && s.do.action === 'extract_invite'),
        `${flow.id} 应包含 extract_invite`);
    }
  }
});
