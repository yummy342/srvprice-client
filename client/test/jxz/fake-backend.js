'use strict';

// 假 jxz-backend：只实现 client API 需要的路由，记录收到的请求，供测试断言。
const http = require('http');
const { URL } = require('url');

function startFakeBackend(opts = {}) {
  const calls = [];
  const pairCode = opts.pairCode || '123456';
  const clientToken = opts.clientToken || 'tok_test';
  const state = { heartbeatCount: 0 };
  // 可选：有状态的任务流（run 测试用）。flow = { id, steps: ['preflight','isolated_deploy','content_edit'] }
  const flow = opts.flow ? {
    id: opts.flow.id, steps: opts.flow.steps.slice(), idx: 0, done: {}, state: 'running',
  } : null;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { body = { __bad: raw }; }
      calls.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body });
      const send = (status, obj) => {
        const b = Buffer.from(JSON.stringify(obj), 'utf8');
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length });
        res.end(b);
      };
      const p = u.pathname;
      if (req.method === 'GET' && p === '/api/health') return send(200, { ok: true, product: '建小站', version: '0.1.0', db: 'ok' });
      if (req.method === 'POST' && p === '/api/client/pair/confirm') {
        if (body.pair_code !== pairCode) return send(404, { error: { code: 'PAIR_CODE_INVALID', plain: '配对码不对。' } });
        return send(200, { client_id: 'cli_fake', client_token: clientToken, user_id: 1, min_version: '0.1.0', note: 'ok' });
      }
      // 其余 /api/client/* 都需要 X-Client-Token
      if (p.startsWith('/api/client/')) {
        if (req.headers['x-client-token'] !== clientToken) {
          return send(401, { error: { code: 'CLIENT_UNAUTHENTICATED', plain: 'client 未配对或已解除，请重新配对。' } });
        }
      }
      if (req.method === 'POST' && p === '/api/client/heartbeat') {
        state.heartbeatCount += 1;
        return send(200, { ok: true, client_id: 'cli_fake', server_time: '2026-12-23T00:00:00Z',
          connection: { state: 'paired', state_label: '已配对', plain: '已配对，可以干活。', online: true } });
      }
      if (req.method === 'GET' && p === '/api/client/tasks/pending') {
        const tasks = opts.pendingPayload ? [opts.pendingPayload] : [{ task_id: 'task_1', title: '建站任务', template: { id: 'astra' }, done_steps: {} }];
        return send(200, {
          tasks,
          count: tasks.length,
          actions: [{ id: 'act_1', kind: 'site_hook_apply', state: 'queued', payload: { desired: 'enable' } }],
          actions_count: 1, note: 'ok',
        });
      }
      let m = p.match(/^\/api\/client\/tasks\/([^/]+)\/ack$/);
      if (req.method === 'POST' && m) return send(200, { acked: true, task_id: m[1], idempotency_key: 'k1' });
      m = p.match(/^\/api\/client\/tasks\/([^/]+)\/progress$/);
      if (req.method === 'POST' && m) {
        if (!flow || m[1] !== flow.id) return send(200, { task: { id: m[1], current_step: 'isolated_deploy' } });
        const key = body.step_key;
        const cur = flow.steps[flow.idx];
        if (key !== cur) return send(409, { error: { code: 'STEP_MISMATCH', plain: `当前步骤是 ${cur}，不是 ${key}。` } });
        const mkView = () => ({
          id: flow.id, state: flow.state, current_step: flow.steps[flow.idx] || 'after_sales',
          steps: flow.steps.map((k) => ({ key: k, status: flow.done[k] ? 'done' : 'pending' })),
        });
        if (body.status === 'done') {
          if (flow.done[key]) {
            const prev = calls.filter((c) => c.path.endsWith('/progress') && c.body && c.body.step_key === key).pop();
            return send(200, { task: mkView(), idempotent_replay: true, _last: prev && prev.body });
          }
          flow.done[key] = true;
          flow.idx += 1;
          return send(200, { task: mkView() });
        }
        if (body.status === 'failed') { flow.state = body.retriable === false ? 'fail_fix' : 'fail_resume'; return send(200, { task: mkView() }); }
        if (body.status === 'waiting_ext') { flow.state = 'waiting_ext'; return send(200, { task: mkView() }); }
        return send(200, { task: mkView() });
      }
      m = p.match(/^\/api\/client\/actions\/([^/]+)\/ack$/);
      if (req.method === 'POST' && m) return send(200, { acked: true, action_id: m[1], state: 'acked' });
      m = p.match(/^\/api\/client\/actions\/([^/]+)\/report$/);
      if (req.method === 'POST' && m) {
        if (!body.evidence_ref) return send(422, { error: { code: 'EVIDENCE_REQUIRED', plain: '回报必须带 evidence_ref。' } });
        return send(200, { action: { id: m[1], state: body.status || 'done' }, note: 'ok' });
      }
      m = p.match(/^\/api\/client\/sites\/([^/]+)\/update-report$/);
      if (req.method === 'POST' && m) {
        if (!body.evidence_ref) return send(422, { error: { code: 'EVIDENCE_REQUIRED', plain: 'update-report 需要 evidence_ref。' } });
        if (!body.from_version || !body.to_version) return send(422, { error: { code: 'UPDATE_REPORT_INCOMPLETE', plain: '需要 from_version 和 to_version。' } });
        if (body.result === 'ok' && !body.backup_ref) return send(422, { error: { code: 'BACKUP_REQUIRED', plain: '先备份再更新：result=ok 必须带 backup_ref。' } });
        return send(200, { site_id: m[1], result: body.result, from_version: body.from_version, to_version: body.to_version,
          at: '2026-12-23T00:00:00Z', source: 'client', reports: [body], ok: true });
      }
      m = p.match(/^\/api\/client\/sites\/([^/]+)\/restore-drill-report$/);
      if (req.method === 'POST' && m) {
        if (!body.evidence_ref || !body.backup_ref) return send(422, { error: { code: 'RESTORE_DRILL_INCOMPLETE', plain: '恢复演练要带 backup_ref 与 evidence_ref。' } });
        return send(200, { site: { id: m[1], restore_drill_source: 'client', restore_drill_result: body.result }, ok: true });
      }
      return send(404, { error: { code: 'NO_ROUTE', plain: '没有这个接口：' + req.method + ' ' + p } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        base: `http://127.0.0.1:${port}`, port, calls, state,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { startFakeBackend };
