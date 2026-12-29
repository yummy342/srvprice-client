'use strict';

// 本机桥（127.0.0.1:8790）：extension ↔ client 的唯一通道。
// - extension 用 ext_token 调 /ext/hello、/ext/poll（长轮询）、/ext/report；
// - 本机 CLI 用 /cmd 下发 open_login_page / check_login_state；
// - 桥只转发「要开哪个登录页 / 查哪家登录态」，**不碰也不外传 cookie**。
// 心跳的数据（extension_connected / browser_sessions / account_states）从桥里取。

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { PKG, safeEqual } = require('./state');

function nowIso() { return new Date().toISOString(); }

function createBridge(opts = {}) {
  const extToken = opts.extToken;
  let port = opts.port;
  const cmdTimeoutMs = Number(opts.cmdTimeoutMs) || 60000;
  const pollWaitMs = Number(opts.pollWaitMs) || 25000;

  const state = {
    extensionConnected: false,
    lastExtSeenAt: null,
    extVersion: null,
    commands: [],       // {id,type,platform,account_id,url,created_at,delivered_at,done_at,result}
    results: {},        // platform -> {status, login_name, checked_at, url, command_id}
    accountStates: new Map(),   // account_id -> {account_id,status}
    browserSessions: new Map(), // platform -> {platform, account_id}
  };
  const waiters = new Set(); // {res, timer}
  let server = null;

  function json(res, status, obj, extra) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Jxz-Ext-Token',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    }, extra || {}));
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let raw = '';
      req.on('data', (c) => { raw += c; if (raw.length > 200000) req.destroy(); });
      req.on('end', () => {
        try { resolve(raw ? JSON.parse(raw) : {}); } catch (_) { resolve({}); }
      });
      req.on('error', () => resolve({}));
    });
  }

  function tokenOk(reqUrl, req) {
    const tok = req.headers['x-jxz-ext-token'] || reqUrl.searchParams.get('token') || '';
    return safeEqual(String(tok), String(extToken || ''));
  }

  function undelivered() {
    return state.commands.filter((c) => !c.delivered_at);
  }

  function flushWaiters() {
    const todo = undelivered();
    if (!todo.length) return;
    for (const w of Array.from(waiters)) {
      waiters.delete(w);
      clearTimeout(w.timer);
      const batch = undelivered();
      for (const c of batch) c.delivered_at = nowIso();
      json(w.res, 200, { ok: true, commands: batch, server_time: nowIso() });
    }
  }

  function touchExt(version) {
    state.extensionConnected = true;
    state.lastExtSeenAt = nowIso();
    if (version) state.extVersion = String(version).slice(0, 40);
  }

  function queueCommand(cmd) {
    const c = {
      id: 'cmd_' + crypto.randomBytes(6).toString('hex'),
      type: String(cmd.type || ''),
      platform: cmd.platform ? String(cmd.platform) : null,
      account_id: cmd.account_id ? String(cmd.account_id) : null,
      url: cmd.url ? String(cmd.url) : null,
      flow: cmd.flow ? String(cmd.flow) : null,
      file_path: cmd.file_path ? String(cmd.file_path) : null,
      action_id: cmd.action_id ? String(cmd.action_id) : null,
      params: (cmd.params && typeof cmd.params === 'object') ? cmd.params : null,
      created_at: nowIso(), delivered_at: null, done_at: null, result: null,
    };
    state.commands.push(c);
    if (state.commands.length > 200) state.commands.splice(0, state.commands.length - 200);
    flushWaiters();
    return c;
  }

  function applyReport(report) {
    const t = String(report.type || '');
    let cmd = report.id ? state.commands.find((c) => c.id === report.id) : null;
    const platform = report.platform || (cmd && cmd.platform) || null;
    const ts = nowIso();
    if (t === 'check_login_state' || t === 'state') {
      const status = ['logged_in', 'not_logged_in', 'unknown'].includes(report.status) ? report.status : 'unknown';
      if (platform) {
        state.results[platform] = {
          platform, status,
          login_name: report.login_name ? String(report.login_name).slice(0, 120) : null,
          url: report.url ? String(report.url).slice(0, 300) : null,
          checked_at: ts,
          command_id: cmd ? cmd.id : null,
        };
      }
      if (cmd && cmd.account_id) {
        state.accountStates.set(cmd.account_id, {
          account_id: cmd.account_id,
          status: status === 'logged_in' ? 'ok' : 'gone',
        });
        if (platform && status === 'logged_in') {
          state.browserSessions.set(platform, { platform, account_id: cmd.account_id });
        }
      }
    }
    if (cmd) {
      cmd.done_at = ts;
      cmd.result = { ok: report.ok !== false, type: t, status: report.status || null,
        error: report.error || null, result: report.result || null };
    }
    return { command: cmd ? { id: cmd.id, done_at: cmd.done_at, result: cmd.result } : null };
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'OPTIONS') return json(res, 204, {});
    const p = u.pathname;

    if (req.method === 'GET' && p === '/') {
      return json(res, 200, { ok: true, name: 'jxz-client-bridge', version: PKG.version, port });
    }
    if (req.method === 'GET' && p === '/status') {
      return json(res, 200, Object.assign({ ok: true }, status()));
    }
    if (req.method === 'POST' && p === '/ext/hello') {
      const body = await readBody(req);
      if (!tokenOk(u, req) && !safeEqual(String(body.token || ''), String(extToken || ''))) {
        return json(res, 401, { ok: false, error: 'BAD_EXT_TOKEN', plain: '扩展 token 不对；在扩展弹窗里填 `srvc jxz token` 输出的值。' });
      }
      touchExt(body.version);
      return json(res, 200, { ok: true, port, server_time: nowIso(),
        client_version: require('./state').loadState().client_id ? PKG.version : PKG.version });
    }
    if (req.method === 'GET' && p === '/ext/poll') {
      if (!tokenOk(u, req)) return json(res, 401, { ok: false, error: 'BAD_EXT_TOKEN' });
      touchExt(u.searchParams.get('version'));
      const todo = undelivered();
      if (todo.length) {
        for (const c of todo) c.delivered_at = nowIso();
        return json(res, 200, { ok: true, commands: todo, server_time: nowIso() });
      }
      const wRaw = u.searchParams.get('wait');
      const waitMs = wRaw === null ? pollWaitMs : Math.min(Math.max(Number(wRaw) || 0, 0), pollWaitMs);
      const w = { res };
      w.timer = setTimeout(() => {
        waiters.delete(w);
        json(res, 200, { ok: true, commands: [], server_time: nowIso() });
      }, waitMs);
      waiters.add(w);
      // 用 res 的 close 判断客户端断开；Node 16+ 里 req 'close' 在请求体读完就触发，不能用来判断断开
      res.on('close', () => { waiters.delete(w); clearTimeout(w.timer); });
      return;
    }
    if (req.method === 'POST' && p === '/ext/report') {
      const body = await readBody(req);
      if (!tokenOk(u, req) && !safeEqual(String(body.token || ''), String(extToken || ''))) {
        return json(res, 401, { ok: false, error: 'BAD_EXT_TOKEN' });
      }
      touchExt(body.version);
      const out = applyReport(body);
      return json(res, 200, Object.assign({ ok: true, server_time: nowIso() }, out));
    }
    if (req.method === 'POST' && p === '/cmd') {
      const body = await readBody(req);
      if (!['open_login_page', 'check_login_state', 'run_flow'].includes(body.type)) {
        return json(res, 400, { ok: false, error: 'BAD_CMD', plain: '只支持 open_login_page / check_login_state / run_flow。' });
      }
      if (body.type === 'run_flow') {
        if (!body.flow || !body.file_path) {
          return json(res, 400, { ok: false, error: 'FLOW_ARGS_REQUIRED', plain: 'run_flow 需要 flow 与 file_path。' });
        }
      } else if (!body.platform) {
        return json(res, 400, { ok: false, error: 'PLATFORM_REQUIRED', plain: '需要 platform。' });
      }
      if (!state.extensionConnected) {
        return json(res, 409, { ok: false, error: 'EXTENSION_NOT_CONNECTED', plain: '浏览器扩展还没连上本机桥（装扩展并在弹窗里连一次）。' });
      }
      const c = queueCommand(body);
      return json(res, 200, { ok: true, id: c.id, command: c });
    }
    if (req.method === 'GET' && p === '/cmd-result') {
      const id = u.searchParams.get('id') || '';
      const c = state.commands.find((x) => x.id === id);
      if (!c) return json(res, 404, { ok: false, error: 'NO_CMD' });
      return json(res, 200, { ok: true, id: c.id, done: !!c.done_at, command: c });
    }
    return json(res, 404, { ok: false, error: 'NO_ROUTE' });
  }

  function status() {
    return {
      name: 'jxz-client-bridge',
      version: PKG.version,
      port,
      extension_connected: state.extensionConnected,
      last_ext_seen_at: state.lastExtSeenAt,
      ext_version: state.extVersion,
      results: state.results,
      pending_commands: state.commands.filter((c) => !c.done_at).length,
    };
  }

  function heartbeatExtras() {
    return {
      extension_connected: state.extensionConnected,
      browser_sessions: Array.from(state.browserSessions.values()),
      account_states: Array.from(state.accountStates.values()),
    };
  }

  function markTouchStale() {
    if (!state.lastExtSeenAt) return;
    // 扩展长轮询最多 25s 一次；超过 75s 没动静算掉线
    if (Date.now() - Date.parse(state.lastExtSeenAt) > 75000) state.extensionConnected = false;
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        handle(req, res).catch((e) => {
          try { json(res, 500, { ok: false, error: 'INTERNAL', plain: String(e && e.message || e) }); } catch (_) {}
        });
      });
      server.on('error', reject);
      server.listen(port, '127.0.0.1', () => {
        const actual = server.address().port;
        if (!port) port = actual;
        resolve(actual);
      });
    });
  }

  function close() {
    for (const w of waiters) { clearTimeout(w.timer); try { json(w.res, 200, { ok: true, commands: [] }); } catch (_) {} }
    waiters.clear();
    return new Promise((resolve) => server ? server.close(() => resolve()) : resolve());
  }

  function waitForCommand(id, timeoutMs = cmdTimeoutMs) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const tick = () => {
        const c = state.commands.find((x) => x.id === id);
        if (c && c.done_at) return resolve(c);
        if (Date.now() - t0 > timeoutMs) return resolve(c || null);
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  return { listen, close, status, queueCommand, waitForCommand, heartbeatExtras, markTouchStale, state };
}

module.exports = { createBridge };
