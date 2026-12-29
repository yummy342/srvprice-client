'use strict';

// 建小站本机 client（作为 srvprice-client 的 `jxz` 子命令）：配对 / 心跳 / 任务与动作拉取回报 / 本机桥（给浏览器扩展）/ 固定部署管路。
// 用法：srvc jxz <命令> [选项]；`srvc jxz help` 看全部。输出统一 JSON（ok:true/false）。
// 与独立 jxz-client 同契约、同 state 目录（%LOCALAPPDATA%\jxz-client）；本模块不 process.exit，退出码返回给 bin/srvprice-client.js。

const S = require('./jxz/state');
const C = require('./jxz/client');
const R = require('./jxz/runner');
const A = require('./jxz/actrunner');
const SO = require('./jxz/siteops');
const { ApiClientError } = require('./jxz/api');
const { createBridge } = require('./jxz/bridge');

const HELP = `srvc jxz ${S.PKG.version} — 建小站本机 client（CLI + 浏览器扩展桥）

配对与状态
  pair --code <6位> [--api URL] [--port N]   用网页控制台生成的配对码完成配对（token 只存本机）
  status                                     本机状态 + 心跳（连接状态、扩展是否连上）
  doctor                                     自检：配置、后端连通、配对、桥端口、扩展
  token                                      打印扩展要填的本机桥 token
  unpair-local                               删除本机 client_token（网页控制台仍可解除配对）

本机桥（extension ↔ client）
  daemon [--port N] [--once]                 启动本机桥 + 心跳/拉取循环（--once 只跑一轮心跳+拉取）
  open-login <platform> [--account-id X]     让扩展打开该平台原登录页（你本人登录）
  check-login <platform> [--account-id X] [--wait-ms N]  让扩展实查该平台登录态并汇报

任务与动作（client token 专属）
  tasks                                      拉取待办任务/固定动作（落盘到本机 pending.json）
  ack <task_id>                              确认收到任务
  run <task_id> [--dry-run] [--no-report] [--source DIR] [--domain D] [--from STEP] [--max-steps N]
                                             跑固定部署管路：当前 client 步骤（preflight → isolated_deploy → 后续 domain_ssl），
                                             每步带证据回报后端；停在网页/人工步骤并提示下一步
  rollback <task_id> [--to SNAPSHOT]          静态站快照回滚到上一版（runs/<task>/artifacts）
  progress <task_id> --step <key> --status <s> [--evidence JSON] [--message M] [--failure-class F]
  acceptance <task_id> --evidence JSON       能用验收（测试单/订单邮件证据）
  verify-public <task_id> --evidence JSON    上线公网复测
  ack-action <action_id>                     确认收到固定动作
  actions [--refresh]                        列待办固定动作（任务拉取里的 actions[]）
  action-do <action_id> [--dry-run] [--upload] [--wait-ms N]  执行固定动作：挂点注入/移除、静态站自动更新（noop）、feed 文件准备/自动上传
  report-action <action_id> --status done|failed --evidence-ref <ref> [--json JSON]
  hook-report <site_id> <hook> --applied true|false --evidence-ref <ref> [--at ISO]
  health-report <site_id> --reachable true|false [--cert-expires-at ISO] [--version V] [--high-risk true|false] [--backup-at ISO]
  update-report <site_id> --result ok|rolled_back|failed|unknown --from-version A --to-version B --backup-ref R --evidence-ref E
  restore-drill <site_id> --result ok|failed|unknown --backup-ref R --evidence-ref E
  site-update <site_id> [--dry-run]                 WordPress：SSH 备份快照 → core/插件更新 → verify-checksums → 回报 update-report
  site-drill <site_id> --backup-ref <snap> [--dry-run]  WordPress：把备份解到临时隔离目录校验能恢复 → 回报 restore-drill-report
  platform-status <run_id> --platform-status <status> --evidence-ref <ref> [--rejection-reason R]

红线：人工门（登录/验证码/实名/付款/备案）只由你本人过；client 不代过、不存密码/cookie。
`;

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const nx = argv[i + 1];
        if (nx !== undefined && !nx.startsWith('--')) { flags[k] = nx; i++; } else flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function need(v, msg) {
  if (v === undefined || v === null || v === true || v === '') {
    const e = new Error(msg); e.code = 'MISSING_ARG'; throw e;
  }
  return v;
}

function jsonFlag(v) {
  if (v === undefined) return undefined;
  if (v === true) throw Object.assign(new Error('这个选项要跟 JSON 字符串。'), { code: 'BAD_JSON' });
  try {
    const o = JSON.parse(v);
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('要是对象');
    return o;
  } catch (e) {
    throw Object.assign(new Error('JSON 解析失败：' + e.message), { code: 'BAD_JSON' });
  }
}

function boolFlag(v, dflt) {
  if (v === undefined) return dflt;
  if (v === true) return true;
  return ['true', '1', 'yes', 'on'].includes(String(v).toLowerCase());
}

async function bridgeCall(port, method, p, body) {
  const url = `http://127.0.0.1:${port}${p}`;
  let res;
  try {
    res = await fetch(url, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(35000),
    });
  } catch (e) {
    throw Object.assign(
      new Error(`本机桥没在跑（127.0.0.1:${port}）？先另开一个终端跑 \`srvc jxz daemon\`。（${e.message}）`),
      { code: 'BRIDGE_DOWN' });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw Object.assign(new Error(data.plain || data.error || ('桥返回 HTTP ' + res.status)), { code: 'BRIDGE_ERROR', data });
  }
  return data;
}

async function cmdStatus(flags) {
  const st = S.loadState();
  const out = {
    ok: true,
    version: S.PKG.version,
    api_base: st.api_base,
    port: st.port,
    paired: !!st.client_token,
    client_id: st.client_id,
    paired_at: st.paired_at,
    state_dir: S.stateDir(),
    extension: { connected: false, last_ext_seen_at: null, results: {} },
  };
  let bridgeStatus = null;
  try {
    bridgeStatus = await bridgeCall(st.port, 'GET', '/status');
    out.extension = { connected: !!bridgeStatus.extension_connected, last_ext_seen_at: bridgeStatus.last_ext_seen_at,
      ext_version: bridgeStatus.ext_version || null, results: bridgeStatus.results || {},
      pending_commands: bridgeStatus.pending_commands || 0 };
  } catch (e) {
    out.bridge_running = false;
    out.bridge_note = e.code === 'BRIDGE_DOWN' ? '本机桥没在跑（扩展要等 daemon 起来才连得上）。' : e.message;
  }
  if (st.client_token && !flags.offline) {
    try {
      // 桥在跑时用心跳里的扩展连接态（不然单跑 status 会把 daemon 报的 connected 覆盖成 false）
      const beatBridge = bridgeStatus ? {
        heartbeatExtras: () => ({ extension_connected: !!bridgeStatus.extension_connected,
          browser_sessions: [], account_states: [] }),
      } : null;
      const hb = await C.heartbeatOnce({ bridge: beatBridge });
      out.connection = hb.connection ? { state: hb.connection.state, state_label: hb.connection.state_label,
        plain: hb.connection.plain, online: hb.connection.online } : null;
      out.server_time = hb.server_time || null;
    } catch (e) {
      out.heartbeat_error = { code: e.code || null, error: e.message };
    }
  }
  const pend = S.readJson(S.pendingPath(), null);
  if (pend) out.last_sync = { fetched_at: pend.fetched_at, count: pend.count, actions_count: pend.actions_count };
  return out;
}

async function cmdDoctor(flags) {
  const st = S.loadState();
  const checks = {};
  checks.state_file = { ok: true, path: S.statePath(), dir: S.stateDir() };
  checks.paired = { ok: !!st.client_token, plain: st.client_token ? '已配对' : '还没配对（srvc jxz pair --code ...）' };
  checks.version = { ok: !(st.min_version && C.compareVersion(S.PKG.version, st.min_version) < 0),
    client_version: S.PKG.version, min_version: st.min_version };
  try {
    const h = await C.apiFor({ allowUnpaired: true }).health();
    checks.api = { ok: !!h.ok, url: st.api_base, health: h };
  } catch (e) {
    checks.api = { ok: false, url: st.api_base, error: e.message };
  }
  if (st.client_token) {
    try {
      const hb = await C.heartbeatOnce();
      checks.heartbeat = { ok: true, connection: hb.connection && hb.connection.state };
    } catch (e) {
      checks.heartbeat = { ok: false, error: e.message, code: e.code || null };
    }
  } else {
    checks.heartbeat = { ok: false, skipped: 'not_paired' };
  }
  try {
    const b = await bridgeCall(st.port, 'GET', '/status');
    checks.bridge = { ok: true, port: st.port, extension_connected: !!b.extension_connected };
  } catch (e) {
    checks.bridge = { ok: false, port: st.port, note: e.code === 'BRIDGE_DOWN' ? '本机桥没在跑（需要时跑 srvc jxz daemon）' : e.message };
  }
  checks.ext_token = { ok: !!st.ext_token, hint: '扩展弹窗里填 `srvc jxz token` 输出的值' };
  const hardFail = ['paired', 'api', 'heartbeat'].filter((k) => checks[k] && checks[k].ok === false);
  const warn = ['bridge'].filter((k) => checks[k] && checks[k].ok === false);
  return { ok: hardFail.length === 0, hard_fail: hardFail, warn, checks };
}

async function cmdDaemon(flags) {
  const st = S.loadState();
  if (!st.client_token) throw Object.assign(new Error('还没配对：先 srvc jxz pair --code <6位>。'), { code: 'NOT_PAIRED' });
  const port = Number(flags.port) || st.port;
  const extToken = S.ensureExtToken();
  const bridge = createBridge({ port, extToken });
  const hbMs = Number(flags['heartbeat-ms']) || 30000;
  const pollMs = Number(flags['poll-ms']) || 30000;

  if (flags.once) {
    const hb = await C.heartbeatOnce({ api: C.apiFor({ apiBase: flags.api }), bridge: null });
    const p = await C.syncPending({ api: C.apiFor({ apiBase: flags.api }) });
    return { ok: true, mode: 'once', connection: hb.connection && hb.connection.state, tasks: p.count, actions: p.actions_count };
  }

  const actualPort = await bridge.listen();
  const api = C.apiFor({ apiBase: flags.api });
  let lastConn = null;
  let stopping = false;
  const cycle = async () => {
    try {
      const hb = await C.heartbeatOnce({ api, bridge });
      lastConn = hb.connection || lastConn;
      const p = await C.syncPending({ api });
      if (p.count || p.actions_count) {
        process.stderr.write(`[jxz] 待办：任务 ${p.count} · 动作 ${p.actions_count}\n`);
      }
    } catch (e) {
      process.stderr.write(`[jxz] ${e.message}\n`);
    }
  };
  await cycle();
  const hbTimer = setInterval(cycle, Math.max(2000, hbMs));
  const pollTimer = setInterval(() => { bridge.markTouchStale(); }, Math.min(Math.max(2000, hbMs), 15000));
  process.stdout.write(JSON.stringify({
    ok: true, mode: 'daemon', bridge: `http://127.0.0.1:${actualPort}`,
    api_base: api.base, client_id: st.client_id, version: S.PKG.version,
    connection: lastConn && lastConn.state, hint: '把 `srvc jxz token` 的值填到浏览器扩展弹窗里连接；Ctrl+C 退出',
  }, null, 2) + '\n');
  await new Promise((resolve) => {
    const stop = () => { if (stopping) return; stopping = true; clearInterval(hbTimer); clearInterval(pollTimer); resolve(); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  await bridge.close();
  return { ok: true, mode: 'daemon', stopped: true };
}

function requirePos(pos, i, name) {
  const v = pos[i];
  if (!v) throw Object.assign(new Error('缺少参数：' + name), { code: 'MISSING_ARG' });
  return v;
}

async function dispatch(argv) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos[0] || 'help';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return 0; }
  const st = S.loadState();

  switch (cmd) {
    case 'pair': {
      const code = need(flags.code, '用法：srvc jxz pair --code <6位> [--api URL] [--port N]');
      const out = await C.pair({ code, apiBase: flags.api, port: flags.port });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'status':
      process.stdout.write(JSON.stringify(await cmdStatus(flags), null, 2) + '\n');
      return 0;
    case 'doctor': {
      const out = await cmdDoctor(flags);
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    case 'token': {
      const tok = S.ensureExtToken();
      process.stdout.write(JSON.stringify({ ok: true, port: st.port, ext_token: tok,
        hint: '在浏览器扩展弹窗里填：端口 + 这个 token（只留在本机）' }, null, 2) + '\n');
      return 0;
    }
    case 'unpair-local': {
      S.saveState({ client_id: null, client_token: null, paired_at: null });
      process.stdout.write(JSON.stringify({ ok: true, unpair_local: true,
        note: '已删本机 token；服务端配对记录可在网页控制台「本机连接」解除。' }, null, 2) + '\n');
      return 0;
    }
    case 'daemon': {
      const r = await cmdDaemon(flags);
      if (r.mode === 'once') process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      return 0;
    }
    case 'open-login': {
      const platform = requirePos(pos, 1, '<platform>');
      const out = await bridgeCall(st.port, 'POST', '/cmd', { type: 'open_login_page', platform,
        account_id: flags['account-id'] || null, url: flags.url || null });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out, { note: '已请扩展打开原登录页；请本人登录，client 不碰 cookie。' }), null, 2) + '\n');
      return 0;
    }
    case 'check-login': {
      const platform = requirePos(pos, 1, '<platform>');
      const cmdOut = await bridgeCall(st.port, 'POST', '/cmd', { type: 'check_login_state', platform,
        account_id: flags['account-id'] || null });
      const waitMs = Number(flags['wait-ms']) || 30000;
      const t0 = Date.now();
      let done = null;
      while (Date.now() - t0 < waitMs) {
        const r = await bridgeCall(st.port, 'GET', `/cmd-result?id=${encodeURIComponent(cmdOut.id)}`);
        if (r.done) { done = r.command; break; }
        await new Promise((res) => setTimeout(res, 400));
      }
      const status = await bridgeCall(st.port, 'GET', '/status');
      process.stdout.write(JSON.stringify({ ok: !!(done && done.result && done.result.ok), command_id: cmdOut.id,
        done: !!done, result: done && done.result, platform_result: status.results[platform] || null }, null, 2) + '\n');
      return done ? 0 : 7;
    }
    case 'tasks': {
      const out = await C.syncPending({ api: C.apiFor({ apiBase: flags.api }) });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'ack': {
      const id = requirePos(pos, 1, '<task_id>');
      const out = await C.apiFor({ apiBase: flags.api }).ackTask(id);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'run': {
      const taskId = requirePos(pos, 1, '<task_id>');
      const report = !flags['dry-run'] && !flags['no-report'];
      const deps = {};
      if (flags['node-version']) deps.nodeVersion = String(flags['node-version']);
      if (flags['hugo-version']) deps.hugoVersion = String(flags['hugo-version']);
      const out = await R.runTask({
        taskId,
        api: report ? C.apiFor({ apiBase: flags.api }) : null,
        dryRun: !!flags['dry-run'],
        report,
        sourceDir: flags.source || null,
        domain: flags.domain || null,
        fromStep: flags.from || null,
        maxSteps: flags['max-steps'] ? Number(flags['max-steps']) : undefined,
        deps,
      });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    case 'rollback': {
      const taskId = requirePos(pos, 1, '<task_id>');
      const out = R.rollbackTask({ taskId, to: flags.to || null });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'progress': {
      const id = requirePos(pos, 1, '<task_id>');
      const body = { step_key: need(flags.step, '--step <step_key>'), status: need(flags.status, '--status <status>') };
      if (flags.evidence !== undefined) body.evidence = jsonFlag(flags.evidence);
      if (flags.message) body.message = String(flags.message);
      if (flags['failure-class']) body.failure_class = String(flags['failure-class']);
      const out = await C.apiFor({ apiBase: flags.api }).progress(id, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'acceptance': {
      const id = requirePos(pos, 1, '<task_id>');
      const out = await C.apiFor({ apiBase: flags.api }).verifyAcceptance(id, { evidence: jsonFlag(need(flags.evidence, '--evidence JSON')) });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'verify-public': {
      const id = requirePos(pos, 1, '<task_id>');
      const out = await C.apiFor({ apiBase: flags.api }).verifyPublic(id, { evidence: jsonFlag(need(flags.evidence, '--evidence JSON')) });
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'ack-action': {
      const id = requirePos(pos, 1, '<action_id>');
      const out = await C.apiFor({ apiBase: flags.api }).ackAction(id);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'actions': {
      let pend = S.readJson(S.pendingPath(), null);
      if (flags.refresh || !pend) {
        await C.syncPending({ api: C.apiFor({ apiBase: flags.api }) });
        pend = S.readJson(S.pendingPath(), { actions: [] });
      }
      const acts = (pend && pend.actions) || [];
      process.stdout.write(JSON.stringify({ ok: true, count: acts.length, fetched_at: pend && pend.fetched_at,
        actions: acts }, null, 2) + '\n');
      return 0;
    }
    case 'action-do': {
      const id = requirePos(pos, 1, '<action_id>');
      const findAct = () => {
        const p = S.readJson(S.pendingPath(), null);
        return p && (p.actions || []).find((a) => a.id === id);
      };
      let action = findAct();
      if (!action && !flags['dry-run']) {
        await C.syncPending({ api: C.apiFor({ apiBase: flags.api }) });
        action = findAct();
      }
      if (!action) throw Object.assign(new Error('没找到固定动作 ' + id + '：先 `srvc jxz tasks` 拉一次。'), { code: 'ACTION_NOT_FOUND' });
      const api = flags['dry-run'] ? null : C.apiFor({ apiBase: flags.api });
      const out = await A.runAction({ action, api, dryRun: !!flags['dry-run'],
        upload: !!flags.upload, uploadWaitMs: Number(flags['wait-ms']) || 180000 });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    case 'report-action': {
      const id = requirePos(pos, 1, '<action_id>');
      const body = Object.assign({}, jsonFlag(flags.json) || {}, {
        status: need(flags.status, '--status done|failed'),
      });
      if (flags['evidence-ref'] !== undefined) body.evidence_ref = String(flags['evidence-ref']);
      if (flags['failure-class']) body.failure_class = String(flags['failure-class']);
      const out = await C.apiFor({ apiBase: flags.api }).reportAction(id, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'hook-report': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const hook = requirePos(pos, 2, '<hook>');
      const body = { applied: boolFlag(flags.applied, false), evidence_ref: need(flags['evidence-ref'], '--evidence-ref <ref>') };
      if (flags.at) body.at = String(flags.at);
      const out = await C.apiFor({ apiBase: flags.api }).hookReport(siteId, hook, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'health-report': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const reach = flags.reachable;
      const body = { source: 'client', reachable: reach === undefined ? null : boolFlag(reach, false) };
      for (const [f, k] of [['cert-expires-at', 'cert_expires_at'], ['version', 'version'], ['backup-at', 'backup_at']]) {
        if (flags[f] !== undefined) body[k] = String(flags[f]);
      }
      if (flags['high-risk'] !== undefined) body.high_risk = boolFlag(flags['high-risk'], false);
      const out = await C.apiFor({ apiBase: flags.api }).siteHealthReport(siteId, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'update-report': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const body = {
        result: need(flags.result, '--result ok|rolled_back|failed|unknown'),
        from_version: need(flags['from-version'], '--from-version'), to_version: need(flags['to-version'], '--to-version'),
        evidence_ref: need(flags['evidence-ref'], '--evidence-ref'),
      };
      if (flags['backup-ref']) body.backup_ref = String(flags['backup-ref']);
      const out = await C.apiFor({ apiBase: flags.api }).updateReport(siteId, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'restore-drill': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const body = { result: need(flags.result, '--result ok|failed|unknown'),
        backup_ref: need(flags['backup-ref'], '--backup-ref'), evidence_ref: need(flags['evidence-ref'], '--evidence-ref') };
      const out = await C.apiFor({ apiBase: flags.api }).restoreDrillReport(siteId, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    case 'site-update': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const api = flags['dry-run'] ? null : C.apiFor({ apiBase: flags.api });
      const out = await SO.runWpUpdate({ siteId, api, config: R.loadConfig(), dryRun: !!flags['dry-run'] });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    case 'site-drill': {
      const siteId = requirePos(pos, 1, '<site_id>');
      const backupRef = need(flags['backup-ref'], '--backup-ref <snap>');
      const api = flags['dry-run'] ? null : C.apiFor({ apiBase: flags.api });
      const out = await SO.runWpRestoreDrill({ siteId, backupRef: String(backupRef),
        api, config: R.loadConfig(), dryRun: !!flags['dry-run'] });
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      return out.ok ? 0 : 1;
    }
    case 'platform-status': {
      const runId = requirePos(pos, 1, '<run_id>');
      const body = { platform_status: need(flags['platform-status'], '--platform-status'),
        evidence_ref: need(flags['evidence-ref'], '--evidence-ref') };
      if (flags['rejection-reason']) body.rejection_reason = String(flags['rejection-reason']);
      const out = await C.apiFor({ apiBase: flags.api }).salesPlatformStatus(runId, body);
      process.stdout.write(JSON.stringify(Object.assign({ ok: true }, out), null, 2) + '\n');
      return 0;
    }
    default:
      throw Object.assign(new Error('未知命令：' + cmd + '（srvc jxz help 看用法）'), { code: 'UNKNOWN_CMD' });
  }
}

// 由 bin/srvprice-client.js 以 `srvc jxz ...` 调用：argv = 'jxz' 之后的参数；返回退出码。
async function main(argv) {
  try {
    const code = await dispatch(argv || []);
    return code || 0;
  } catch (e) {
    const obj = { ok: false, error: e.message };
    if (e.code) obj.code = e.code;
    if (e instanceof ApiClientError) { obj.status = e.status; obj.plain = e.plain; }
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
    return e.code === 'NOT_PAIRED' || e.code === 'MISSING_ARG' || e.code === 'BAD_JSON' ? 2 : 1;
  }
}

module.exports = { main, HELP };
