'use strict';

// client 业务动作（供 CLI / 测试共用）：配对、心跳、任务/动作拉取。
// 红线：只发非敏感引用；凭据只留本机；人工门永不代过。

const os = require('os');
const S = require('./state');
const { makeApi } = require('./api');

function platformName() {
  return `${process.platform}-${process.arch}`;
}

function compareVersion(a, b) {
  const pa = String(a || '0').split('.').slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').slice(0, 3).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

async function pair({ code, apiBase, port }) {
  if (!/^\d{6}$/.test(String(code || '').trim())) {
    const e = new Error('配对码是 6 位数字（在网页控制台「本机连接」生成）。');
    e.code = 'BAD_PAIR_CODE';
    throw e;
  }
  const st0 = S.loadState();
  const base = String(apiBase || st0.api_base || S.defaultApiBase()).replace(/\/+$/, '');
  const usePort = Number(port) || st0.port || S.defaultPort();
  const api = makeApi({ apiBase: base, clientToken: null });
  const out = await api.pairConfirm(String(code).trim(), {
    version: S.PKG.version, os: platformName(), port: usePort, extension_connected: false,
  });
  const st = S.saveState({
    api_base: base, client_id: out.client_id, client_token: out.client_token,
    min_version: out.min_version || null, port: usePort, paired_at: new Date().toISOString(),
  });
  S.ensureExtToken();
  const warnings = [];
  if (st.min_version && compareVersion(S.PKG.version, st.min_version) < 0) {
    warnings.push(`client 版本 ${S.PKG.version} 低于服务端要求 ${st.min_version}，先升级。`);
  }
  return { client_id: out.client_id, api_base: base, port: usePort, min_version: out.min_version || null, warnings };
}

function apiFor(opts = {}) {
  const st = S.loadState();
  if (!opts.allowUnpaired && !st.client_token) {
    const e = new Error('还没配对：先在网页控制台生成 6 位配对码，再跑 `srvc jxz pair --code <6位>`。');
    e.code = 'NOT_PAIRED';
    throw e;
  }
  return makeApi({ apiBase: opts.apiBase || st.api_base, clientToken: st.client_token, timeoutMs: opts.timeoutMs });
}

function heartbeatBody(state, bridge) {
  const st = state || S.loadState();
  const extras = bridge ? bridge.heartbeatExtras() : {
    extension_connected: false, browser_sessions: [], account_states: [],
  };
  return {
    version: S.PKG.version,
    os: platformName(),
    port: st.port,
    port_busy: false,
    extension_connected: !!extras.extension_connected,
    browser_sessions: extras.browser_sessions || [],
    account_states: extras.account_states || [],
  };
}

async function heartbeatOnce({ api, bridge, state } = {}) {
  if (bridge && typeof bridge.markTouchStale === 'function') bridge.markTouchStale();
  const a = api || apiFor();
  const out = await a.heartbeat(heartbeatBody(state, bridge));
  return out;
}

async function syncPending({ api } = {}) {
  const a = api || apiFor();
  const out = await a.pending();
  const tasks = out.tasks || [];
  const actions = out.actions || [];
  S.writeJson(S.pendingPath(), {
    fetched_at: new Date().toISOString(),
    count: tasks.length, actions_count: actions.length, tasks, actions,
  });
  return { tasks, actions, count: tasks.length, actions_count: actions.length,
    note: out.note || null };
}

module.exports = { platformName, compareVersion, pair, apiFor, heartbeatBody, heartbeatOnce, syncPending };
