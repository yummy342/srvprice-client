'use strict';

// 流程库：加载 / 校验 / 生成执行计划 / 骨架执行器。
// 规格：voice-webcontrol-client-spec-20261120.md §5.1。
// 第一阶段只做到「校验 + 计划 + 把人机门停下来」，真正执行由扩展 + 后续版本补齐。

const fs = require('fs');
const path = require('path');

const ACTIONS = new Set([
  'open', 'navigate', 'click', 'real_click', 'real_type', 'press_key', 'click_at', 'dom_click', 'dom_click_contains', 'click_selector', 'pointer_click', 'hover', 'fill_form', 'attach_policy',
  'read_fields', 'run_command', 'wait', 'scroll_container', 'check_row', 'check_by_label',
  'fill_by_placeholder', 'type_at', 'row_click', 'dom_type', 'probe_inputs', 'close',
  // 扩展已支持、供模型线邀请/诊断流程使用（只读，不回传 key 值）
  'extract_invite', 'list_links', 'page_diag', 'page_fetch', 'frames_text', 'frames_perf',
  'share_modal', 'local_storage',
  // 文件上传（封面/正文图）：扩展在页面内取 file_url → File/FormData，不落本地
  'set_file_input', 'drop_file', 'multipart_upload', 'multipart_upload_async', 'read_local',
  'upload_local', 'wait_selector', 'wait_selector_gone', 'wait_text', 'fill_title', 'fill_body', 'click_in', 'has_text', 'buttons', 'scroll', 'click_selector_at',
  'engage_like', 'engage_comment', 'engage_reply', 'engage_scrape_comments', 'engage_discover', 'fill_tags', 'fill_editor', 'wait_text_gone',
  'cookies_clear', 'open_urls'
]);

// 步骤文件里出现这些形状 = 大概率把真实密钥写进去了
const SECRET_PATTERNS = [
  /LTAI[0-9A-Za-z]{12,}/,
  /AKID[0-9A-Za-z]{10,}/,
  /ALTA[0-9A-Za-z]{10,}/,
  /AKLT[0-9A-Za-z]{10,}/,
  /"secret[_-]?(access[_-]?)?key"\s*:\s*"[^"{<]/i
];

function loadFlows(dir) {
  const out = [];
  if (!dir || !fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const raw = fs.readFileSync(file, 'utf8');
    let flow = null;
    let errors = [];
    try {
      flow = JSON.parse(raw);
      errors = validateFlow(flow, raw);
    } catch (e) {
      errors = [`JSON 解析失败：${e.message}`];
    }
    out.push({ file, flow, errors });
  }
  return out;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateFlow(flow, raw) {
  const errors = [];
  if (!flow || typeof flow !== 'object') return ['流程必须是 JSON 对象'];
  for (const k of ['id', 'vendor', 'title', 'entry']) {
    if (!isNonEmptyString(flow[k])) errors.push(`缺字段或为空：${k}`);
  }
  if (!Number.isInteger(flow.version) || flow.version < 1) errors.push('version 必须是 >=1 的整数');
  if (!['draft', 'active', 'deprecated'].includes(flow.status)) {
    errors.push('status 只能是 draft / active / deprecated');
  }
  if (!Array.isArray(flow.steps) || flow.steps.length === 0) {
    errors.push('steps 必须是非空数组');
    return errors;
  }
  const seen = new Set();
  flow.steps.forEach((s, i) => {
    const where = `steps[${i}]`;
    if (!s || typeof s !== 'object') { errors.push(`${where} 不是对象`); return; }
    if (!isNonEmptyString(s.step_id)) errors.push(`${where} 缺 step_id`);
    else if (seen.has(s.step_id)) errors.push(`${where} step_id 重复：${s.step_id}`);
    else seen.add(s.step_id);
    if (!s.do || typeof s.do !== 'object' || !ACTIONS.has(s.do.action)) {
      errors.push(`${where}.do.action 非法（允许：${[...ACTIONS].join(' / ')}）`);
    }
    if (!s.verify || typeof s.verify !== 'object' || Object.keys(s.verify).length === 0) {
      errors.push(`${where} 缺 verify（怎么算成功）`);
    }
    if (!s.fail_when || typeof s.fail_when !== 'object') {
      errors.push(`${where} 缺 fail_when（什么情况停）`);
    }
    if (typeof s.human !== 'boolean') errors.push(`${where}.human 必须是布尔`);
    if (typeof s.sensitive !== 'boolean') errors.push(`${where}.sensitive 必须是布尔`);
  });
  if (typeof raw === 'string') {
    for (const re of SECRET_PATTERNS) {
      if (re.test(raw)) {
        errors.push('步骤文件里出现了疑似真实密钥（应为 {{credential.*}} 占位符）');
        break;
      }
    }
  }
  return errors;
}

function planFlow(flow) {
  const steps = flow.steps || [];
  const gates = steps.filter((s) => s.human || s.sensitive).map((s) => s.step_id);
  const sensitive = steps.filter((s) => s.sensitive).map((s) => s.step_id);
  const unresolved = steps
    .filter((s) => s.do && s.do.action === 'run_command' && /\{\{/.test(String(s.do.command || '')))
    .map((s) => s.step_id);
  return {
    id: flow.id,
    version: flow.version,
    status: flow.status,
    steps: steps.length,
    gates,
    sensitive,
    destructive: !!flow.destructive,
    confirm_value: flow.confirm_value || null,
    commands: steps.filter((s) => s.do && s.do.action === 'run_command')
      .map((s) => ({ step_id: s.step_id, command: s.do.command })),
    unresolved_placeholders: unresolved
  };
}

// 执行器：浏览器动作 → 扩展；run_command → 受控 runner（默认拒绝）。
// 人机门：有 opts.waitHuman 时停下来等人（页面右下角「我已完成」+ 可选自动检测），
// 人在页面上做完后自动继续；没有 waitHuman 时保持旧行为——走到门就停。
async function runFlow(flow, opts = {}) {
  const bridge = opts.bridge || null;
  const emit = opts.onEvent || (() => {});
  const steps = flow.steps || [];
  const results = [];
  // 破坏性流程：必须由人在终端亲手输入确认值（二次人工确认的第一道）
  if (flow.destructive) {
    if (!opts.confirmValue) {
      return { ok: false, reason: 'confirm_required', expected: flow.confirm_value || null };
    }
    if (flow.confirm_value && String(opts.confirmValue) !== String(flow.confirm_value)) {
      return { ok: false, reason: 'confirm_mismatch', expected: flow.confirm_value };
    }
  }
  const stop = (s, i, reason, extra) => {
    const out = Object.assign({ ok: false, stoppedAt: s.step_id, index: i, reason, results }, extra || {});
    emit({ type: 'step_failed', step_id: s.step_id, index: i, reason });
    return out;
  };
  const loginWall = (s, res) => {
    if (!s.login_wall && !/登录|登入|sign\s*in|log\s*in/i.test(String((s.fail_when || {}).text || ''))) return false;
    return /登录|登入|sign\s*in|log\s*in/i.test(String((res && res.error) || ''));
  };
  const waitHuman = async (s, i, ctx) => {
    const w = await opts.waitHuman(s, Object.assign({ index: i }, ctx || {}));
    return w && w.ok ? w : null;
  };
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    // 超时/取消后不再执行后续步骤，避免「已回填 draft 又去点发布」的重复发布
    if (opts.signal && opts.signal.aborted) {
      return stop(s, i, 'aborted');
    }
    if (s.human || s.sensitive) {
      // 敏感步不允许自动放行（必须人点按钮）；普通门可用 s.auto 的页面条件自动继续
      emit({ type: 'needs_human', step_id: s.step_id, index: i });
      if (!opts.waitHuman) {
        return { ok: false, stoppedAt: s.step_id, index: i, reason: 'human_gate', results };
      }
      const w = await waitHuman(s, i, { reason: 'human_gate', sensitive: !!s.sensitive });
      if (!w) return { ok: false, stoppedAt: s.step_id, index: i, reason: 'human_gate', results };
      emit({ type: 'human_done', step_id: s.step_id, index: i, via: w.via || 'button' });
      results.push({ step_id: s.step_id, index: i, ok: true, human: true, via: w.via || 'button' });
      continue; // 人已经做过这一步，不再替人执行 do
    }
    const action = s.do && s.do.action;
    if (action === 'run_command') {
      const cmd = String(s.do.command || '');
      if (/\{\{/.test(cmd)) return stop(s, i, 'unresolved_credentials');
      if (!opts.runCommand) return stop(s, i, 'command_runner_not_implemented');
      emit({ type: 'exec', step_id: s.step_id, index: i });
      let r;
      try {
        r = await opts.runCommand(cmd, { allowDestructive: !!opts.allowDestructive });
      } catch (e) {
        return stop(s, i, 'command_rejected', { detail: { error: String((e && e.message) || e) } });
      }
      if (!r || !r.ok) return stop(s, i, 'command_failed', { detail: r });
      results.push({ step_id: s.step_id, index: i, ok: true, command: true });
      continue;
    }
    if (!bridge || !bridge.connected()) {
      return stop(s, i, 'bridge_not_connected');
    }
    emit({ type: 'exec', step_id: s.step_id, index: i });
    let res = await bridge.exec(s);
    // 登录墙：页面被踢到登录页（fail_when 命中「登录」）时，不是失败，是等人。
    // 等人完成后刷新页面状态并重试本步一次（比如登录后重新进编辑器）。
    if ((!res || !res.ok) && opts.waitHuman && loginWall(s, res)) {
      emit({ type: 'needs_human', step_id: s.step_id, index: i, login_wall: true });
      const w = await waitHuman(s, i, { reason: 'login_wall', error: (res && res.error) || '' });
      if (!w) return { ok: false, stoppedAt: s.step_id, index: i, reason: 'human_gate', results };
      emit({ type: 'human_done', step_id: s.step_id, index: i, via: w.via || 'button', login_wall: true });
      emit({ type: 'exec', step_id: s.step_id, index: i, retry: true });
      // 登录后重试时复用原来那个标签页（不再开第二个），否则登录页会残留
      const retryStep = s.do && s.do.action === 'open' && s.do.new_tab
        ? Object.assign({}, s, { do: Object.assign({}, s.do, { new_tab: false }) })
        : s;
      res = await bridge.exec(retryStep);
    }
    if (!res || !res.ok) {
      // optional：平台版本差异导致的可缺省步骤（如“文集名输入框”在已存在文集时不出现）。
      if (s.optional) {
        emit({ type: 'step_skipped', step_id: s.step_id, index: i, detail: (res && res.error) || null });
        results.push({ step_id: s.step_id, index: i, ok: true, optional: true, skipped: true });
        continue;
      }
      return stop(s, i, 'step_failed', { detail: res });
    }
    results.push({ step_id: s.step_id, index: i, ok: true, detail: res.detail || null });
  }
  return { ok: true, completed: steps.length, results };
}

// ---------------------------------------------------------------------------
// 流程变量：{{name}} 替换
//   flow.variables = { name: {default?, description?} } 或 { name: '默认值' }
// ---------------------------------------------------------------------------
const VAR_RE = /{{\s*([A-Za-z0-9_.-]+)\s*}}/g;

function collectVarNames(node, out) {
  if (typeof node === 'string') {
    let m;
    VAR_RE.lastIndex = 0;
    while ((m = VAR_RE.exec(node))) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
  } else if (Array.isArray(node)) {
    node.forEach((n) => collectVarNames(n, out));
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach((n) => collectVarNames(n, out));
  }
  return out;
}

function substitute(node, vars) {
  if (typeof node === 'string') {
    return node.replace(VAR_RE, (whole, name) =>
      vars[name] !== undefined ? String(vars[name]) : whole);
  }
  if (Array.isArray(node)) return node.map((n) => substitute(n, vars));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = substitute(v, vars);
    return out;
  }
  return node;
}

// 返回 {flow(替换后), vars, missing(必填缺参), unresolved(替换后仍存在的变量)}
function resolveFlowVars(flow, provided = {}) {
  const decl = flow.variables && typeof flow.variables === 'object' && !Array.isArray(flow.variables)
    ? flow.variables : {};
  const vars = {};
  const missing = [];
  for (const [name, spec] of Object.entries(decl)) {
    if (provided[name] !== undefined) vars[name] = provided[name];
    else if (spec && typeof spec === 'object' && spec.default !== undefined) vars[name] = spec.default;
    else if (spec !== null && typeof spec !== 'object') vars[name] = spec; // 简写：name: '默认值'
    else missing.push(name);
  }
  for (const [name, v] of Object.entries(provided)) {
    if (vars[name] === undefined) vars[name] = v;
  }
  const resolved = substitute(flow, vars);
  return { flow: resolved, vars, missing, unresolved: collectVarNames(resolved, []) };
}

// 记录值参数化（P2）：明显是用户特定的值 → 变量，原值不写进流程
function useVar(vars, name, description) {
  if (!vars[name]) vars[name] = { description };
  return `{{${name}}}`;
}

function paramValue(hint, raw, vars) {
  const h = String(hint || '').toLowerCase();
  const v = String(raw == null ? '' : raw);
  if (/^srvprice-/i.test(v)) {
    return useVar(vars, 'group_name', '新建资源名称（原值已剥离）');
  }
  if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(v)) {
    const isSource = /source|来源|cidr|ip/.test(h);
    return isSource
      ? useVar(vars, 'source_cidr', '允许访问的来源 CIDR，例如 1.2.3.4/32')
      : useVar(vars, 'ip', '目标 IP');
  }
  if (/^\d{1,5}$/.test(v) && /port|端口/.test(h)) {
    return useVar(vars, 'port', '目标端口');
  }
  return v;
}

// 记录事件 → 流程草稿（P1/P2）。只保留可重放的语义动作；verify 用页面标题占位。
function eventsToFlow(events, meta = {}) {
  const steps = [];
  const vars = {};
  let lastKey = null;
  let n = 0;
  for (const ev of events || []) {
    if (!ev || !ev.action) continue;
    let doObj = null;
    if (ev.action === 'click' && ev.match) {
      const text = String(ev.match.text || ev.match.label || '').slice(0, 40);
      if (text) doObj = { action: 'click', match: { text } };
    } else if (ev.action === 'fill_form' && ev.match) {
      const hint = String(ev.match.text || '');
      doObj = {
        action: 'fill_form',
        fields: [{ match: { text: hint }, value: paramValue(hint, ev.value, vars) }]
      };
    }
    if (!doObj) continue;
    const key = JSON.stringify(doObj);
    if (key === lastKey) continue; // 连点 / 重复输入合并
    lastKey = key;
    n += 1;
    steps.push({
      step_id: 'r' + n,
      do: doObj,
      verify: { text: String(ev.page_title || 'srvprice').slice(0, 40), timeout_ms: 8000 },
      fail_when: {},
      human: false,
      sensitive: false,
      note: '自动记录：verify 用页面标题占位，执行前需人工校准'
    });
  }
  const flow = {
    id: String(meta.id || 'recorded.flow'),
    version: 1,
    status: 'draft',
    vendor: String(meta.vendor || ''),
    title: String(meta.title || '自动记录流程'),
    variables: vars,
    entry: (events && events[0] && events[0].url) || '',
    preconditions: ['由记录模式生成；执行前需人工校准 verify 与参数'],
    steps,
    notes: `2026-11-21 记录生成：事件 ${(events || []).length} 条，去重后 ${steps.length} 步；` +
      `自动参数化 ${Object.keys(vars).length} 个变量。`
  };
  if (meta.success) {
    flow.meta = { recorded_success: true, recorded_at: new Date().toISOString() };
  }
  return flow;
}

module.exports = {
  ACTIONS, loadFlows, validateFlow, planFlow, runFlow, resolveFlowVars, eventsToFlow
};
