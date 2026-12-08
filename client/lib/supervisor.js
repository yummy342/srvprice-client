'use strict';

// 一键运行时：桥 + MCP 子进程 + 专用 Chrome + 进程内 worker。
//
//   up        派生一个后台 _supervise 子进程（默认），等到服务可用后返回状态
//   _supervise 常驻：负责启动顺序、扩展连上后自动下发 csdn-config、崩溃重启
//   down      停止 supervisor 及其拥有的子进程
//   status    汇总服务/平台/任务 + human_actions
//   doctor    可机器读的自检
//
// 用户只需要做：登录（平台）、验证码、授权（扩展 debugger / 发布白名单）。

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const cfg = require('./config');
const userconfig = require('./userconfig');
const secrets = require('./secrets');
const ports = require('./ports');
const chrome = require('./chrome');
const mcpspawn = require('./mcpspawn');
const setup = require('./setup');
const mcpworker = require('./mcpworker');
const humana = require('./humanactions');
const { createBridge } = require('./bridge');
const { createMcpBridge } = require('./mcpbridge');
const { createPublisherClient } = require('./publisher');
const publisher = require('./publisher');
const { runFlow } = require('./flows');

const BIN = path.join(__dirname, '..', 'bin', 'srvprice-client.js');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function nodeAlive(pid) {
  const n = Number(pid);
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch (_) { return false; }
}

// 人机门：在页面右下角弹卡片，用户完成后点「我已完成」；登录门支持 autoCheck 自动续跑。
function makeWaitHuman(exec) {
  return async function waitHuman(step, ctx) {
    const reason = (ctx && ctx.reason) || 'human_gate';
    const id = 'gate-' + (step.step_id || 'step') + '-' + reason;
    const message = (ctx && ctx.message) ||
      (step.login_wall && step.login_wall.message) ||
      '请在页面上完成操作，完成后点「我已完成」';
    const title = (ctx && ctx.title) || 'srvprice';
    const shown = await exec({
      step_id: 'gate', do: { action: 'prompt', id, title, message },
      verify: { text: '' }, fail_when: {},
    }, 15000);
    if (!shown || !shown.ok) return { ok: false, reason: 'prompt_failed', error: shown && shown.error };
    const timeoutMs = Math.max(5000, Number(
      (step.login_wall && step.login_wall.timeout_ms) ||
      (ctx && ctx.timeout_ms) || 600000));
    const dismiss = () => exec({
      step_id: 'gate-dismiss', do: { action: 'prompt', id, dismiss: true },
      verify: { text: '' }, fail_when: {},
    }, 8000).catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(1500);
      const ack = await exec({
        step_id: 'gate-ack', do: { action: 'ack_status', id },
        verify: { text: '' }, fail_when: {},
      }, 8000).catch(() => null);
      if (ack && ack.ok && ack.detail && ack.detail.acked) {
        await dismiss();
        return { ok: true, via: 'button' };
      }
      if (ctx && typeof ctx.autoCheck === 'function') {
        try {
          if (await ctx.autoCheck()) { await dismiss(); return { ok: true, via: 'auto_check' }; }
        } catch (_) { /* 继续等 */ }
      }
    }
    return { ok: false, reason: 'human_timeout' };
  };
}

function postJson(url, body, headers = {}, timeoutMs = 10000) {
  return fetch(url, {
    method: 'POST',
    headers: Object.assign({ 'content-type': 'application/json' }, headers),
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs),
  }).then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json().catch(() => null) }))
    .catch((e) => ({ ok: false, status: 0, error: e.message }));
}

// ── human actions 持久化（登录/验证码/授权）──────────────────────────────

function humanFile() { return path.join(userconfig.home(), 'human_actions.json'); }

function readHuman() {
  try {
    const j = JSON.parse(fs.readFileSync(humanFile(), 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch (_) { return []; }
}

function writeHuman(list) {
  const file = humanFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list.slice(-50), null, 2) + '\n');
}

function recordHuman(a) {
  if (!a) return;
  const list = readHuman().filter((x) => !(x.kind === a.kind && x.platform === a.platform));
  if (a.resolved) { writeHuman(list); return; }
  list.push(Object.assign({
    id: `ha_${a.kind}_${a.platform || 'local'}`,
    message: a.message || '需要人工处理',
    url: a.url || '',
    created_at: new Date().toISOString(),
  }, a));
  writeHuman(list);
}

// ── 端口 / MCP ──────────────────────────────────────────────────────────

async function mcpUsable(port, token) {
  const s = await ports.httpJson(`http://127.0.0.1:${port}/mcp-bridge/status`, { token, timeoutMs: 1200 });
  return !!(s && s.ok);
}

async function ensureMcp({ conf, token, logFile, log }) {
  const rt = userconfig.runtime();
  const candidates = (conf.mcp && conf.mcp.ports) || userconfig.DEFAULT_MCP_PORTS;
  if (rt.mcp_port && await mcpUsable(rt.mcp_port, token)) {
    return { port: rt.mcp_port, reused: true };
  }
  for (const p of candidates) {
    if (await ports.isFree(p)) {
      const server = mcpspawn.createMcpServer({ port: p, token, logFile });
      const r = server.start();
      log(`MCP 启动：port=${p} pid=${r.pid}`);
      return { port: p, server, reused: false };
    }
    // 端口被占：若是我们的 MCP（token 能过）就复用
    if (await mcpUsable(p, token)) return { port: p, reused: true };
  }
  const p = await ports.findFreePort(candidates, 0);
  const server = mcpspawn.createMcpServer({ port: p, token, logFile });
  const r = server.start();
  log(`MCP 启动（兜底端口）：port=${p} pid=${r.pid}`);
  return { port: p, server, reused: false };
}

// ── Chrome ──────────────────────────────────────────────────────────────

async function ensureChrome({ conf, log, logFile, bridgePort, bridgeToken }) {
  const rt = userconfig.runtime();
  const extDir = path.join(userconfig.home(), 'extension');
  const extensionDir = fs.existsSync(path.join(extDir, 'manifest.json'))
    ? extDir : path.join(setup.packageRoot(), 'extension');
  if (rt.debug_port) {
    const v = await chrome.verify(rt.debug_port, { waitMs: 1000, extensionDir });
    if (v.running) {
      // 已开着：只确认扩展已装（首次升级/上次装载失败时补装）
      const inst = await chrome.ensureUnpacked(rt.debug_port, extensionDir);
      if (inst.ok) {
        log(`复用已运行 Chrome：扩展 id=${inst.id}`);
        if (inst.id) userconfig.setRuntime({ extension_id: inst.id });
        recordHuman({ kind: 'authorization', platform: 'chrome', resolved: true });
        if (bridgePort && inst.id) {
          const pv = await chrome.provisionExtension(rt.debug_port, inst.id,
            { token: bridgeToken, port: bridgePort });
          log('扩展配对本节点：' + (pv.ok ? 'ok' : JSON.stringify(pv.detail)));
        }
      }
      return {
        debugPort: rt.debug_port, launched: false, pids: rt.chrome_pids || [],
        extensionLoaded: v.extension_loaded || inst.ok, extensionId: v.extension_id || inst.id || null,
      };
    }
  }
  const debugPort = await ports.findFreePort([9222, 9223, 9224, 9225], 0);
  const profileDir = conf.chrome && conf.chrome.profile_dir
    ? conf.chrome.profile_dir : path.join(userconfig.home(), 'chrome-profile');
  const exe = (conf.chrome && conf.chrome.exe) || 'auto';
  const r = chrome.launch({ exe, profileDir, debugPort, url: 'about:blank' });
  log(`Chrome 启动：pid=${r.pid} debug=${debugPort} profile=${profileDir}`);
  await chrome.waitDebug(debugPort, 20000);
  // Chrome 159 不再认 --load-extension；用 CDP 装进专用 profile（可持久化）
  const inst = await chrome.ensureUnpacked(debugPort, extensionDir);
  if (inst.ok) {
    log(`扩展已装载：id=${inst.id}${inst.reused ? '（复用）' : ''}`);
    recordHuman({ kind: 'authorization', platform: 'chrome', resolved: true });
    // 直接写入本节点的桥端口/ token，避免扩展自动扫描撞上同机其它节点
    if (bridgePort) {
      const pv = await chrome.provisionExtension(debugPort, inst.id,
        { token: bridgeToken, port: bridgePort });
      log('扩展配对本节点：' + (pv.ok ? 'ok' : JSON.stringify(pv.detail)));
    }
  } else {
    log('扩展装载失败：' + inst.error);
    recordHuman({
      kind: 'authorization', platform: 'chrome',
      message: '无法自动装载扩展：请打开 chrome://extensions 手动「加载已解压的扩展程序」，选择 ' + extensionDir,
      url: 'chrome://extensions',
    });
  }
  const v = await chrome.verify(debugPort, { waitMs: 20000, extensionDir });
  if (v.extension_id) userconfig.setRuntime({ extension_id: v.extension_id });
  if (!v.extension_loaded) {
    log('扩展未加载（Extensions.getExtensions 未找到）');
    recordHuman({
      kind: 'authorization', platform: 'chrome',
      message: 'Chrome 未加载扩展：请打开 chrome://extensions 手动「加载已解压的扩展程序」指向 ' + extensionDir,
      url: 'chrome://extensions',
    });
  }
  return {
    debugPort, launched: true, pids: r.pid ? [r.pid] : [],
    extensionLoaded: v.extension_loaded, extensionId: v.extension_id || (inst && inst.id) || null,
  };
}

// ── 后台进程 ────────────────────────────────────────────────────────────

function logPath(name) { return path.join(userconfig.logsDir(), name + '.log'); }

async function start(opts = {}) {
  const conf = userconfig.ensure();
  const rt = userconfig.runtime();
  if (rt.pid && nodeAlive(rt.pid)) {
    return { ok: true, already_running: true, status: await snapshot() };
  }
  const session = secrets.getPublisherSession();
  if (!session) {
    return {
      ok: false, error: 'login_required',
      human_actions: [{
        id: 'ha_login_publisher', kind: 'login', platform: 'publisher',
        message: '先运行 srvprice-client login（TokenExchage 账号密码）',
        url: conf.publisher.base_url + '/',
      }],
    };
  }
  const args = [BIN, '_supervise'];
  if (opts.autoPublish) args.push('--auto-publish');
  if (opts.draftOnly) args.push('--draft-only');
  if (opts.noChrome) args.push('--no-chrome');
  if (opts.platforms) args.push('--platforms', String(opts.platforms));
  if (opts.accountIds) args.push('--account-ids', String(opts.accountIds));
  if (opts.nodeId) args.push('--node-id', String(opts.nodeId));

  const logFile = logPath('supervisor');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: Object.assign({}, process.env, {
      SRVPRICE_CLIENT_PORT: String(conf.bridge.ports && conf.bridge.ports[0] || 8790),
    }),
  });
  child.unref();
  userconfig.setRuntime({ pid: child.pid, phase: 'starting', started_at: new Date().toISOString() });
  // 等桥和 MCP 起来（最多 60s）
  const deadline = Date.now() + 60000;
  let snap = null;
  while (Date.now() < deadline) {
    snap = await snapshot();
    if (snap.services.bridge.connected || snap.services.bridge.reachable) break;
    if (!nodeAlive(child.pid)) break;
    await sleep(800);
  }
  return {
    ok: !!(snap && snap.services.bridge.reachable),
    started: true,
    pid: child.pid,
    status: snap,
    log: logFile,
  };
}

// _supervise：常驻主体
async function runForever(opts = {}) {
  const conf = userconfig.ensure();
  const session = secrets.getPublisherSession();
  if (!session) {
    return { ok: false, error: 'login_required' };
  }
  process.env.PUBLISHER_TOKEN = session.token;

  const mcpToken = secrets.ensureMcpToken();
  const bridgeToken = cfg.ensureToken();
  const logFile = logPath('supervisor');
  const log = (m) => {
    const line = `[${new Date().toISOString()}] ${m}\n`;
    try { fs.appendFileSync(logFile, line); } catch (_) {}
  };

  log('supervisor 启动');
  // 先起 MCP，再起桥：桥的 onClient 里要读 mcp.port（避免 TDZ）
  let mcp = { port: null, server: null, reused: false };
  try {
    mcp = await ensureMcp({ conf, token: mcpToken, logFile: logPath('mcp'), log });
    if (mcp.server) await mcp.server.waitUp({ timeoutMs: 20000 });
  } catch (e) {
    log('MCP 启动失败（桥/Chrome 继续，worker 暂不启动）：' + e.message);
    mcp = { port: null, server: null, reused: false };
  }
  const bridgePort = await ports.findFreePort(conf.bridge.ports || userconfig.DEFAULT_BRIDGE_PORTS,
    userconfig.runtime().bridge_port);
  const bridge = await createBridge({
    port: bridgePort, token: bridgeToken, log,
    onClient: () => { log('扩展已连接，准备下发 csdn-config'); pushCsdnConfig(); },
  });
  const mcpUrl = mcp.port ? `http://127.0.0.1:${mcp.port}` : '';

  let pushTimer = null;
  async function pushCsdnConfig() {
    if (!mcp.port) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      try {
        const r = await postJson(`http://127.0.0.1:${bridgePort}/csdn-config`, {
          enabled: true, token: mcpToken, serverUrl: `ws://127.0.0.1:${mcp.port}`,
        }, { 'x-srvprice-token': bridgeToken }, 15000);
        log('csdn-config 下发：' + (r.ok ? 'ok' : 'failed: ' + (r.error || r.status)));
      } catch (e) { log('csdn-config 失败：' + e.message); }
    }, 600);
  }
  pushCsdnConfig();

  let chromeInfo = { debugPort: 0, pids: [] };
  if (!opts.noChrome) {
    try { chromeInfo = await ensureChrome({ conf, log, logFile, bridgePort, bridgeToken }); }
    catch (e) { log('Chrome 启动失败：' + e.message); }
    // 扩展 SW 启动时可能还在连 8790（旧默认端口）；等它切到本节点，必要时重下发
    if (chromeInfo.extensionId && !bridge.connected()) {
      for (let i = 0; i < 4 && !bridge.connected(); i++) {
        await sleep(1500);
        if (bridge.connected()) break;
        const pv = await chrome.provisionExtension(chromeInfo.debugPort, chromeInfo.extensionId,
          { token: bridgeToken, port: bridgePort });
        log('重试扩展配对：' + (pv.ok ? 'ok' : JSON.stringify(pv.detail)));
      }
    }
  }

  const baseUrl = String(opts.baseUrl || conf.publisher.base_url || 'https://pub.xgeo.asia');
  const pub = createPublisherClient({ baseUrl, token: session.token });
  const mcpClient = createMcpBridge({ baseUrl: mcpUrl, token: mcpToken });
  const accountIds = opts.accountIds
    ? String(opts.accountIds).split(',').map((s) => s.trim()).filter(Boolean)
    : (conf.publisher.account_ids || ['default']);
  const nodeId = opts.nodeId || conf.publisher.node_id;
  const flowsDir = (conf.flows && conf.flows.dir) || path.join(userconfig.home(), 'flows');

  userconfig.setRuntime({
    phase: 'running',
    bridge_port: bridgePort,
    mcp_port: mcp.port,
    debug_port: chromeInfo.debugPort || 0,
    chrome_pids: chromeInfo.pids || [],
    extension_id: chromeInfo.extensionId || userconfig.runtime().extension_id || null,
    worker: mcp.port ? { node_id: nodeId, account_ids: accountIds } : null,
    started_at: userconfig.runtime().started_at || new Date().toISOString(),
  });

  // 进程内 worker
  let stopping = false;
  let workerDone = false;
  const workerOpts = {
    pub, mcp: mcpClient,
    workerId: nodeId + '-w',
    nodeId,
    version: 'srvprice-client',
    leaseSeconds: 600,
    intervalSec: Number(opts.interval || 15),
    maxAttempts: 3,
    draftOnly: opts.draftOnly === true || (conf.publisher && conf.publisher.draft_only === true),
    autoPublish: opts.autoPublish === true || (conf.publisher && conf.publisher.auto_publish !== false),
    openDrafts: false,
    accountIds,
    platforms: opts.platforms ? String(opts.platforms).split(',').map((s) => s.trim()).filter(Boolean) : (conf.publisher.platforms || null),
    trustAuth: [],
    flowsDir,
    mutableFlows: true,
    runFlow,
    bridge: {
      connected: () => bridge.connected(),
      exec: (step, timeoutMs) => bridge.exec ? bridge.exec(step, timeoutMs) : Promise.resolve({ ok: false, error: 'bridge exec 不可用' }),
      waitHuman: (step, ctx) => bridge.waitHuman ? bridge.waitHuman(step, ctx) : Promise.resolve({ ok: true }),
    },
    onHumanAction: (a) => recordHuman(a),
    log,
  };
  // bridge.exec 走内部 RPC；waitHuman 由 supervisor 提供（卡片 + autoCheck）
  workerOpts.bridge.exec = (step, timeoutMs) => bridge.exec(step, timeoutMs);
  workerOpts.bridge.waitHuman = makeWaitHuman((step, t) => bridge.exec(step, t));

  if (mcp.port) {
    mcpworker.loop(workerOpts).then((r) => { workerDone = true; log('worker 退出：' + JSON.stringify(r)); })
      .catch((e) => { workerDone = true; log('worker 异常退出：' + e.message); });
  } else {
    log('MCP 不可用，worker 未启动（修复 MCP 后重启 up）');
  }

  // Chrome 看门狗：掉线且没有扩展连接时，最多每 3 分钟重启一次
  let lastChromeRelaunch = 0;
  const watchdog = setInterval(async () => {
    if (stopping || !chromeInfo.launched) return;
    if (bridge.connected()) return;
    if (Date.now() - lastChromeRelaunch < 180000) return;
    const v = await chrome.verify(chromeInfo.debugPort, { waitMs: 1000 });
    if (!v.running) {
      lastChromeRelaunch = Date.now();
      log('Chrome 已退出，尝试重启');
      try {
        chromeInfo = await ensureChrome({ conf, log, logFile, bridgePort, bridgeToken });
        userconfig.setRuntime({ debug_port: chromeInfo.debugPort || 0, chrome_pids: chromeInfo.pids || [] });
      } catch (e) { log('Chrome 重启失败：' + e.message); }
    }
  }, 15000);
  if (watchdog.unref) watchdog.unref();

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log('supervisor 停止');
    clearInterval(watchdog);
    try { await bridge.close(); } catch (_) {}
    try { if (mcp.server) mcp.server.stop(); } catch (_) {}
    if (opts.all) {
      try { chrome.stop({ pids: chromeInfo.pids || [] }); } catch (_) {}
    }
    const rt = userconfig.runtime();
    delete rt.pid; delete rt.phase; delete rt.started_at;
    userconfig.setRuntime(rt);
  };
  process.once('SIGINT', () => { stop().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { stop().finally(() => process.exit(0)); });
  process.on('exit', () => { try { if (mcp.server) mcp.server.stop(); } catch (_) {} });

  // 常驻
  await new Promise(() => {});
  return { ok: true };
}

function stop({ all } = {}) {
  const rt = userconfig.runtime();
  const killed = [];
  if (rt.pid && nodeAlive(rt.pid)) {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(rt.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
      } else {
        process.kill(rt.pid, 'SIGTERM');
      }
      killed.push(rt.pid);
    } catch (_) {}
  }
  if (all && rt.chrome_pids && rt.chrome_pids.length) {
    try { chrome.stop({ pids: rt.chrome_pids }); killed.push(...rt.chrome_pids); } catch (_) {}
  }
  userconfig.setRuntime({ phase: 'stopped' });
  return { ok: true, killed };
}

// ── status / doctor ─────────────────────────────────────────────────────

function sameHome(a, b) {
  try {
    const norm = (p) => path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
    return !!a && !!b && norm(a) === norm(b);
  } catch (_) { return false; }
}

async function findBridge() {
  const rt = userconfig.runtime();
  const conf = userconfig.ensure();
  const home = userconfig.home();
  const order = [];
  if (rt.bridge_port) order.push(rt.bridge_port);
  for (const p of conf.bridge.ports || userconfig.DEFAULT_BRIDGE_PORTS) if (!order.includes(p)) order.push(p);
  for (const p of order) {
    const h = await ports.httpJson(`http://127.0.0.1:${p}/health`, { timeoutMs: 800 });
    if (!h || !h.ok) continue;
    const j = h.json || {};
    // 新版桥带 home：只认本客户端的桥。旧版桥没有 home，只接受 runtime 里记录的端口。
    if (j.home ? sameHome(j.home, home) : p === rt.bridge_port) return { port: p, health: j };
  }
  return { port: rt.bridge_port || 0, health: null };
}

async function snapshot() {
  const conf = userconfig.ensure();
  const rt = userconfig.runtime();
  const bridge = await findBridge();
  const mcpToken = secrets.getMcpToken();
  let mcp = { url: '', connected: false, up: false };
  const mcpPort = rt.mcp_port || (conf.mcp.ports && conf.mcp.ports[0]) || 3721;
  if (mcpToken) {
    const s = await ports.httpJson(`http://127.0.0.1:${mcpPort}/mcp-bridge/status`, { token: mcpToken, timeoutMs: 1200 });
    mcp = { url: `http://127.0.0.1:${mcpPort}`, up: !!(s && s.ok), connected: !!(s && s.json && s.json.connected) };
  }
  const extDirForCheck = fs.existsSync(path.join(userconfig.home(), 'extension', 'manifest.json'))
    ? path.join(userconfig.home(), 'extension') : path.join(setup.packageRoot(), 'extension');
  const chromeV = await chrome.verify(rt.debug_port || conf.chrome.debug_port || 9222,
    { waitMs: 700, extensionDir: extDirForCheck });
  const session = secrets.getPublisherSession();
  const baseUrl = conf.publisher.base_url;
  let pubAuth = { base_url: baseUrl, authenticated: false };
  let jobs = [];
  let plats = {};
  if (session) {
    try { const me = await publisher.me(baseUrl, session.token); pubAuth = { base_url: baseUrl, authenticated: true, user_name: me.user_name }; }
    catch (e) { pubAuth = { base_url: baseUrl, authenticated: false, error: e.message, status: e.status }; }
    try { const r = await publisher.listJobs(baseUrl, session.token, { limit: 100 }); jobs = Array.isArray(r) ? r : (r.jobs || []); } catch (_) {}
  }
  if (mcp.connected && mcpToken) {
    try {
      const lp = await createMcpBridge({ baseUrl: mcp.url, token: mcpToken }).listPlatforms(false);
      const arr = Array.isArray(lp) ? lp : (lp.platforms || []);
      for (const p of arr) plats[p.id || p.platform || p.name] = { authenticated: !!p.authenticated };
    } catch (_) {}
  }
  const counts = {};
  for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
  const platformConfs = {};
  const matrix = require('./formats').matrix().platforms || {};
  for (const [id, v] of Object.entries(matrix)) platformConfs[id] = { name: v.name, login_url: v.login_url };
  const jobActions = humana.fromJobs(jobs.filter((j) => j.status === 'needs_human'), platformConfs);
  const stored = readHuman().filter((a) => !a.resolved);
  const seen = new Set();
  const humanActions = [];
  for (const a of [...stored, ...jobActions]) {
    const k = (a.kind || '') + '|' + (a.platform || '');
    if (seen.has(k)) continue;
    seen.add(k);
    humanActions.push(a);
  }
  const supervisorAlive = rt.pid ? nodeAlive(rt.pid) : false;
  const next = [];
  if (!session) next.push('srvprice-client login');
  else if (!bridge.health) next.push('srvprice-client up');
  else if (humanActions.length) next.push('处理 human_actions（登录/验证码/授权）');
  else next.push('srvprice-client publish --file <article.md>');
  return {
    ok: !!(bridge.health && (!session || pubAuth.authenticated)),
    phase: supervisorAlive ? (rt.phase || 'running') : (rt.phase === 'stopped' ? 'stopped' : 'not_running'),
    home: userconfig.home(),
    services: {
      bridge: { port: bridge.port, reachable: !!bridge.health, connected: !!(bridge.health && bridge.health.connected), supervisor: supervisorAlive, pid: rt.pid || null },
      mcp,
      chrome: { running: chromeV.running, extension_loaded: chromeV.extension_loaded, debug_port: rt.debug_port || null },
      publisher: pubAuth,
      worker: { running: supervisorAlive && !!rt.worker, node_id: (rt.worker && rt.worker.node_id) || null, account_ids: (rt.worker && rt.worker.account_ids) || null },
    },
    platforms: plats,
    jobs: { counts, recent: jobs.slice(0, 20).map((j) => ({ id: j.id, platform: j.platform, status: j.status, attempts: j.attempts, note: j.note || null })) },
    human_actions: humanActions,
    next,
  };
}

async function doctor({ fixSafe = false } = {}) {
  const checks = [];
  const add = (id, ok, level, detail, fix) => checks.push({ id, ok: !!ok, level, detail, fix });
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  add('node_version', nodeMajor >= 20, 'critical', `Node ${process.version}（需要 >=20）`, '安装 Node 20+');
  const conf = userconfig.ensure();
  const home = userconfig.home();
  let homeWritable = false;
  try { fs.accessSync(home, fs.constants.W_OK); homeWritable = true; } catch (_) {}
  add('home_writable', homeWritable, 'critical', home, '检查目录权限');
  add('config', fs.existsSync(userconfig.configFile()), 'critical', userconfig.configFile(), '运行 setup');
  add('bridge_token', !!cfg.readToken(), 'critical', cfg.tokenFile(), '运行 setup');
  add('mcp_token', !!secrets.getMcpToken(), 'warn', '', '运行 setup');
  const extDir = path.join(home, 'extension');
  const ext = setup.verifyExtension(extDir);
  add('extension', ext.ok && ext.patched, 'critical', ext.ok ? `v${ext.version} patched=${ext.patched}` : ext.error,
    '运行 srvprice-client setup --force');
  const cr = chrome.findChrome(conf.chrome && conf.chrome.exe);
  add('chrome', !!cr, 'critical', cr || '未找到 chrome.exe', '安装 Chrome 或设置 SRVPRICE_CHROME');
  const bridge = await findBridge();
  add('bridge', !!bridge.health, 'critical', bridge.health ? `port ${bridge.port}` : '未运行', 'srvprice-client up');
  add('extension_connected', !!(bridge.health && bridge.health.connected), 'critical', '', '打开 Chrome；仍失败则看配对页');
  const mcpToken = secrets.getMcpToken();
  let mcpOk = false;
  let mcpConn = false;
  if (mcpToken) {
    const p = userconfig.runtime().mcp_port || (conf.mcp.ports && conf.mcp.ports[0]) || 3721;
    const s = await ports.httpJson(`http://127.0.0.1:${p}/mcp-bridge/status`, { token: mcpToken, timeoutMs: 1200 });
    mcpOk = !!(s && s.ok);
    mcpConn = !!(s && s.json && s.json.connected);
  }
  add('mcp', mcpOk, 'critical', mcpOk ? (mcpConn ? 'connected' : 'server up / extension not connected') : '不可达', 'up 会自动拉起');
  add('mcp_extension', mcpConn, 'critical', '', '扩展未连 MCP：检查 csdn-config / 保持 Chrome 打开');
  const session = secrets.getPublisherSession();
  add('publisher_login', !!session, 'critical', session ? session.user_name : '未登录', 'srvprice-client login');
  let pubOk = false;
  let pubErr = '';
  if (session) {
    try { await publisher.me(conf.publisher.base_url, session.token); pubOk = true; }
    catch (e) { pubErr = `${e.status || ''} ${e.message}`.trim(); }
  }
  add('publisher_auth', pubOk, 'critical', pubOk ? 'ok' : pubErr, '重新 login；403 需要管理员放行');
  const flowsDir = conf.flows.dir;
  const flows = fs.existsSync(flowsDir) ? fs.readdirSync(flowsDir).filter((f) => f.endsWith('.publish.json')) : [];
  add('flows', flows.length >= 8, 'warn', `${flows.length} 个 publish flow`, 'srvprice-client flow sync');
  const skillStatus = require('./skill').status({});
  add('skill', skillStatus.installed, 'warn', skillStatus.dest, 'srvprice-client skill install');

  let fixed = [];
  if (fixSafe) {
    try { setup.run({ noSkill: false, projectSkill: false }); fixed.push('setup'); } catch (_) {}
    const sk = require('./skill').install({ force: false });
    if (sk.ok) fixed.push('skill');
    const fl = setup.syncFlows({ force: false });
    fixed.push(`flows:${fl.copied}`);
  }
  const criticalOk = checks.filter((c) => c.level === 'critical').every((c) => c.ok);
  return { ok: criticalOk, checks, fixed, human_actions: readHuman().filter((a) => !a.resolved) };
}

module.exports = {
  start, runForever, stop, snapshot, doctor,
  recordHuman, readHuman, writeHuman,
  logPath, nodeAlive,
};
