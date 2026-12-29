'use strict';

// 固定部署管路执行器（srvc jxz run <task_id>）：
// - 只做 client 固定步骤：preflight → isolated_deploy →（后续）domain_ssl；其它步骤停在网页/人工门。
// - 固定步骤来自 pipelines/<deploy_pipeline_ref>.json（锁版本 / 基线），不在运行时自编步骤。
// - 证据落盘 runs/<task_id>/steps/<step>.json + run.json；每次 progress 带证据哈希；
//   已完成步骤按 payload.done_steps 跳过（断点续跑 / 重复点击不重复执行）。
// - 静态站：隔离构建（复制到 runs/<task>/build）→ 产物哈希清单 → 快照 + 回滚点。
// - WordPress：SSH 基线预检（2核4G / PHP 8.4 / MariaDB 10.11 / wp-cli）+ 服务器端快照 + 固定部署脚本。
// - 红线：不把密码/密钥写进证据；人工门（登录/实名/付款/备案）不在执行器里过。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const tls = require('tls');
const http = require('http');
const net = require('net');
const { spawnSync, spawn } = require('child_process');
const S = require('./state');
const templatePkg = require('./templatepkg');

// 管路定义 / 模板包 / 部署脚本独立于 srvprice-client 自己的 pipelines/ 与 npm 发布内容（包根 jxz-pipelines/，不在 package.json files 里）。
const PIPELINE_DIR = path.join(__dirname, '..', '..', 'jxz-pipelines');
// 走 npm 构建的静态栈（同一个列表同时给 preflight 的 package.json 检查和 isolated_deploy 的构建分支用）
const NODE_STACKS = ['astro', 'nuxt', 'next'];
const STEP_ORDER = ['subject_screening', 'template_select', 'preflight', 'isolated_deploy',
  'content_edit', 'acceptance', 'domain_ssl', 'marketing_setup', 'go_live', 'after_sales'];
const CLIENT_STEPS = new Set(['preflight', 'isolated_deploy', 'domain_ssl']);
const STEP_ACTOR = {
  subject_screening: 'web', template_select: 'web', preflight: 'client', isolated_deploy: 'client',
  content_edit: 'web', acceptance: 'verify', domain_ssl: 'client', marketing_setup: 'web',
  go_live: 'human', after_sales: 'system',
};

function nowIso() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}
function canonJson(obj) { return JSON.stringify(sortKeys(obj)); }
function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function hashObj(obj) { return sha256(Buffer.from(canonJson(obj), 'utf8')); }

function configPath() { return path.join(S.stateDir(), 'config.json'); }
function loadConfig() { return S.readJson(configPath(), {}) || {}; }

function pipelineDirs(config) {
  const dirs = [];
  if (config.pipelines_dir) dirs.push(path.resolve(String(config.pipelines_dir)));
  if (process.env.JXZ_PIPELINES_DIR) dirs.push(path.resolve(process.env.JXZ_PIPELINES_DIR));
  dirs.push(PIPELINE_DIR);
  return dirs;
}

function loadPipeline(ref, config) {
  if (!ref) return null;
  for (const dir of pipelineDirs(config || {})) {
    const file = path.join(dir, `${ref}.json`);
    if (fs.existsSync(file)) {
      try {
        return { def: JSON.parse(fs.readFileSync(file, 'utf8')), dir };
      } catch (e) {
        throw new Error(`部署管路定义 ${file} 解析失败：${e.message}`);
      }
    }
  }
  return null;
}

function safeTaskId(taskId) { return String(taskId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80); }
function runDirFor(taskId) { return path.join(S.stateDir(), 'runs', safeTaskId(taskId)); }
function loadRunState(taskId) {
  return S.readJson(path.join(runDirFor(taskId), 'run.json'), { steps: {} }) || { steps: {} };
}
function saveRunState(taskId, st) {
  const dir = runDirFor(taskId);
  fs.mkdirSync(path.join(dir, 'steps'), { recursive: true });
  S.writeJson(path.join(dir, 'run.json'), st);
}

function stepData(ctx, stepKey) { return ctx.data[stepKey] || {}; }

function doneStepsFromPayload(payload) {
  return new Set(Object.keys((payload && payload.done_steps) || {}));
}
function firstPendingStep(doneSet) {
  return STEP_ORDER.find((k) => !doneSet.has(k)) || null;
}

function resolveSourceDir(ctx) {
  const cfg = ctx.config || {};
  const src = (cfg.sources || {});
  const candidates = [
    ctx.sourceDir,
    src[ctx.templateId],
    src[ctx.pipeline.def.ref],
    ctx.pipeline.def.kind === 'static' ? src.default_static : null,
  ].filter(Boolean);
  for (const c of candidates) {
    const p = path.resolve(String(c));
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
  }
  return null;
}

function resolveServer(ctx) {
  const cfg = ctx.config || {};
  const servers = cfg.servers || {};
  const ref = (ctx.payload.target_ref && ctx.payload.target_ref.server_ref) || 'default';
  const s = servers[ref] || servers.default || null;
  if (!s) return null;
  return Object.assign({ ref }, s);
}

function nodeMajor(v) { return parseInt(String(v || '0').split('.')[0], 10) || 0; }
function parseVer(s) {
  const m = String(s || '').match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}
function verGte(a, b) {
  const pa = parseVer(a), pb = parseVer(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  }
  return true;
}

// Windows 下 shell:true 会把 argv 用空格拼成命令行：空串参数会消失、带空格的参数会被拆开
// （如 jekyll 的 `--baseurl ""`、bundle 的 `without "development test"`）。走 shell 时按 cmd 规则补引号。
function winShellArg(a) {
  const s = String(a);
  if (s === '') return '""';
  return /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
}

function defaultExec(cmd, args, opts = {}) {
  const o = Object.assign({
    encoding: 'utf8', timeout: opts.timeoutMs || 600000, shell: process.platform === 'win32',
    cwd: opts.cwd, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  }, opts);
  delete o.timeoutMs; // 不是 spawnSync 的键（超时键叫 timeout）
  // 调用方的 opts.stdin 表示「要喂给子进程的 stdin 文本」；spawnSync 认的键叫 input
  if (opts.stdin !== undefined) { o.input = String(opts.stdin); }
  delete o.stdin;
  const finalArgs = o.shell ? (args || []).map(winShellArg) : args;
  return spawnSync(cmd, finalArgs, o);
}

function sshArgs(server, remoteCmd) {
  const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=8'];
  if (server.port) args.push('-p', String(server.port));
  if (server.key_path) args.push('-i', String(server.key_path));
  args.push(`${server.user || 'root'}@${server.host}`);
  args.push(remoteCmd);
  return args;
}

function defaultSshExec(server, remoteCmd, opts = {}) {
  // ssh 是真实可执行文件，不能走 shell：Windows 下 shell:true 会把带空格/引号的远端命令拼断
  return defaultExec('ssh', sshArgs(server, remoteCmd), Object.assign({ timeoutMs: 120000, shell: false }, opts));
}

function runRemoteBaseline(server, pipeline, ctx) {
  const cmds = {
    cores: 'nproc',
    mem_mb: "awk '/MemTotal/{printf \"%d\", $2/1024}' /proc/meminfo",
    disk_free_mb: "df -Pm / | awk 'NR==2{print $4}'",
    php: 'php -r "echo PHP_VERSION;" 2>/dev/null || true',
    db: '(mariadb --version 2>/dev/null || mysql --version 2>/dev/null || true)',
    wpcli: 'wp --version --allow-root 2>/dev/null || true',
  };
  const sshExec = (ctx.deps && ctx.deps.sshExec) || (ctx.deps && ctx.deps.sshExec === null ? null : defaultSshExec);
  if (!sshExec) return { reachable: false, error: 'ssh_unavailable' };
  const raw = {};
  for (const [k, cmd] of Object.entries(cmds)) {
    let r;
    try { r = sshExec(server, cmd, { timeoutMs: 30000 }); } catch (e) { return { reachable: false, error: String(e.message || e) }; }
    if (r.error) return { reachable: false, error: String(r.error.message || r.error) };
    if (r.status !== 0 && k !== 'php' && k !== 'db' && k !== 'wpcli') {
      return { reachable: false, error: (r.stderr || '').trim().slice(0, 160) || ('exit ' + r.status) };
    }
    raw[k] = String(r.stdout || '').trim();
  }
  return Object.assign({ reachable: true }, raw);
}

// 预检探本机工具版本/输出：测试可注入 deps.<depKey>，没注入就真跑命令（re 用于从输出里摘版本号）
function probeTool(ctx, depKey, cmd, args, re) {
  let v = ctx.deps && ctx.deps[depKey];
  if (v === undefined) {
    const r = defaultExec(cmd, args, { timeoutMs: 15000 });
    v = r.status === 0 ? String(r.stdout || '').trim() : '';
    if (re && v) { const m = v.match(re); v = m ? (m[1] || m[0]) : ''; }
  }
  return v;
}

async function stepPreflight(ctx) {
  const def = ctx.pipeline.def;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: String(detail == null ? '' : detail) });

  if (def.kind === 'static') {
    const b = def.build || {};
    const dockerCmd = isDockerRunCmd(b.build);
    // halo 跑官方镜像、nextchat 等价验收跑官方镜像 → 不需要本机模板源目录
    const needsSource = def.source_required !== false && def.stack !== 'halo' && !dockerCmd;
    const src = needsSource ? resolveSourceDir(ctx) : null;
    if (needsSource) add('source_dir', !!src, src || '缺本机模板源目录：config.json 的 sources 配模板 id→路径，或加 --source <dir>');
    if (src && NODE_STACKS.includes(def.stack)) {
      const pkg = S.readJson(path.join(src, 'package.json'), null);
      const hasBuild = !!(pkg && pkg.scripts && pkg.scripts.build);
      add('package_json_build', hasBuild, hasBuild ? 'package.json scripts.build 存在' : '源目录缺 package.json 或 scripts.build');
    }
    if (src && def.stack === 'hugo') {
      const cfgFile = ['hugo.toml', 'config.toml', 'hugo.yaml', 'config.yaml', 'hugo.json', 'config.json']
        .find((f) => fs.existsSync(path.join(src, f)));
      add('hugo_config', !!cfgFile, cfgFile ? ('找到 ' + cfgFile) : '源目录没有 hugo 配置文件（hugo.toml/config.toml…）');
    }
    if (src && def.stack === 'jekyll') {
      const gemfile = ['Gemfile', 'gems.rb'].find((f) => fs.existsSync(path.join(src, f)));
      add('gemfile', !!gemfile, gemfile ? ('找到 ' + gemfile) : '源目录没有 Gemfile 依赖清单');
    }
    if (def.pins && def.pins.node) {
      const cur = (ctx.deps && ctx.deps.nodeVersion) || process.versions.node;
      const ok = nodeMajor(cur) >= nodeMajor(def.pins.node);
      add('node_version', ok, `当前 Node v${cur}；锁定要求 >= ${def.pins.node}` + (ok ? '' : '（升级 Node 或修改本机 config 的 pipelines_dir 覆盖定义）'));
    }
    if (def.pins && def.pins.hugo) {
      let cur = ctx.deps && ctx.deps.hugoVersion;
      if (!cur) {
        const bin = (def.build && def.build.bin_env && process.env[def.build.bin_env]) || (def.build && def.build.bin_default) || 'hugo';
        const r = defaultExec(bin, ['version'], { timeoutMs: 15000 });
        cur = r.status === 0 ? String(r.stdout || '').trim().split(/\s+/).slice(1).join(' ') : '';
      }
      const ok = !!cur && verGte(cur, def.pins.hugo);
      add('hugo_version', ok, cur ? `Hugo ${cur}；锁定要求 >= ${def.pins.hugo}` : '本机没装 hugo（或 JXZ_HUGO_BIN 指不到）');
    }
    // Jekyll：本机预装 Ruby >= 3.3 + bundler（不预装就明确失败，不编造通过）
    if (def.stack === 'jekyll') {
      const ruby = probeTool(ctx, 'rubyVersion', 'ruby', ['--version']);
      const rubyOk = !!ruby && verGte(ruby, (def.pins || {}).ruby || '0');
      add('ruby_version', rubyOk, ruby ? `${ruby}；锁定要求 >= ${(def.pins || {}).ruby}` : '本机没有 ruby（Jekyll 管路要求预装 Ruby >= 3.3 + bundler；没装就明确失败）');
      const bundler = probeTool(ctx, 'bundleVersion', 'bundle', ['--version']);
      add('bundler', !!bundler, bundler || '本机没有 bundler（gem install bundler）');
    }
    // PHP + SQLite：本机 php >= 8.4 且带 pdo_sqlite / mbstring / gd
    if (def.stack === 'php_sqlite') {
      // php -v 输出是 "PHP 8.4.29 (cli) …"（单参数命令，Windows shell 下也不会被拆），摘出版本号
      const php = probeTool(ctx, 'phpVersion', 'php', ['-v'], /(\d+\.\d+(?:\.\d+)?)/);
      const phpOk = !!php && verGte(php, (def.pins || {}).php || '0');
      add('php_version', phpOk, php ? `PHP ${php}` : '本机没有 php（php_sqlite 管路要求本机 PHP >= 8.4）');
      const mods = probeTool(ctx, 'phpModules', 'php', ['-m']);
      const extsRaw = (def.pins || {}).extensions;
      const exts = (Array.isArray(extsRaw) ? extsRaw : String(extsRaw || 'pdo_sqlite').split(/[,\s]+/)).filter(Boolean);
      const missing = exts.filter((e) => !new RegExp('^' + e + '$', 'im').test(String(mods || '')));
      add('php_extensions', missing.length === 0, missing.length ? ('PHP 缺扩展：' + missing.join(', ')) : ('扩展齐全：' + exts.join(', ')));
    }
    // Docker 冒烟（Halo 官方镜像 / NextChat 官方镜像等价验收）
    if (def.stack === 'halo' || dockerCmd) {
      const dv = probeTool(ctx, 'dockerVersion', 'docker', ['--version']);
      let daemonOk = ctx.deps && ctx.deps.dockerDaemon;
      if (dv && daemonOk === undefined) {
        const ri = defaultExec('docker', ['info'], { timeoutMs: 20000 });
        daemonOk = ri.status === 0;
      }
      add('docker', !!dv && daemonOk !== false, !dv ? '本机没有 docker（官方镜像冒烟需要 docker CLI）'
        : (daemonOk === false ? 'docker 装了但 daemon 连不上（docker info 失败）' : dv));
    }
  }

  if ((def.needs || []).includes('ssh')) {
    const server = resolveServer(ctx);
    add('server_config', !!server, server ? `目标服务器 ${server.ref} → ${server.host}` :
      '目标服务器没配置：在 config.json 的 servers.<server_ref> 里填 host/user/key_path（密码不进 client）');
    if (server) {
      const base = runRemoteBaseline(server, def, ctx);
      add('ssh', base.reachable, base.reachable ? 'SSH 可连（BatchMode）' : ('SSH 连不上：' + (base.error || 'unknown')));
      if (base.reachable) {
        const bl = def.baseline || {};
        add('cores', Number(base.cores) >= (bl.min_cores || 0), `CPU ${base.cores} 核（要求 >= ${bl.min_cores || 0}）`);
        add('mem_mb', Number(base.mem_mb) >= (bl.min_mem_mb || 0), `内存 ${base.mem_mb} MB（要求 >= ${bl.min_mem_mb || 0}）`);
        add('disk_free_mb', Number(base.disk_free_mb) >= (bl.min_disk_free_mb || 0),
          `根分区可用 ${base.disk_free_mb} MB（要求 >= ${bl.min_disk_free_mb || 0}）`);
        const phpOk = verGte(base.php, (def.pins || {}).php || '0');
        add('php', phpOk, `PHP ${base.php || '未安装'}（锁定要求 >= ${(def.pins || {}).php || '?'}）`);
        const mariOk = /mariadb/i.test(base.db) && verGte(base.db, (def.pins || {}).mariadb || '0');
        const mysqlOk = /mysql/i.test(base.db) && !/mariadb/i.test(base.db) && verGte(base.db, (def.pins || {}).mysql || '999');
        add('db', mariOk || mysqlOk, `数据库：${base.db || '未安装'}（锁定要求 MariaDB >= ${(def.pins || {}).mariadb} 或 MySQL >= ${(def.pins || {}).mysql}）`);
        const wpOk = !!base.wpcli && verGte(base.wpcli, (def.pins || {}).wp_cli || '0');
        add('wp_cli', wpOk, `WP-CLI：${base.wpcli || '未安装'}（锁定要求 >= ${(def.pins || {}).wp_cli}）`);
      }
    }
  }

  const failed = checks.filter((c) => !c.ok);
  const evidence = {
    ok: failed.length === 0, pipeline_ref: def.ref, template_id: ctx.templateId,
    checks, checked_at: nowIso(),
  };
  if (failed.length) {
    return { ok: false, status: 'failed', failure_class: 'preflight_failed', retriable: true,
      message: '预检没过：' + failed.map((c) => `${c.name}（${c.detail}）`).join('；'), evidence };
  }
  return { ok: true, status: 'done', evidence, message: '预检通过（' + checks.length + ' 项）' };
}

function walkFiles(root, base = '', out = []) {
  const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const rel = base ? `${base}/${ent.name}` : ent.name;
    const abs = path.join(root, ent.name);
    if (ent.isDirectory()) walkFiles(abs, rel, out);
    else if (ent.isFile()) out.push({ rel, abs });
  }
  return out;
}

function buildManifest(outDir) {
  const files = walkFiles(outDir).map((f) => {
    const buf = fs.readFileSync(f.abs);
    return { path: f.rel, sha256: sha256(buf), bytes: buf.length };
  });
  return files;
}

function copySourceIsolated(srcDir, buildDir, exclude) {
  const skip = new Set(exclude || []);
  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(buildDir), { recursive: true });
  fs.cpSync(srcDir, buildDir, {
    recursive: true,
    filter: (p) => {
      const rel = path.relative(srcDir, p);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return !skip.has(top);
    },
  });
}

// ---------- 服务冒烟（php_sqlite / docker 官方镜像）：不构建产物，拉起隔离服务 → HTTP 探活 → 收尾 ----------
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function httpProbe(port, reqPath, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.get({ host: '127.0.0.1', port, path: reqPath || '/', timeout: timeoutMs }, (res) => {
      res.resume();
      finish({ ok: true, status: res.statusCode });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} finish({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => finish({ ok: false, error: String((e && e.message) || e) }));
  });
}

function isDockerRunCmd(cmd) {
  return Array.isArray(cmd) && cmd[0] === 'docker' && cmd[1] === 'run';
}

// 找一个空闲的本地端口（冒烟用）：不写死固定端口，免得上次中断留下的孤儿服务占着端口被误判为探活成功
function freeLocalPort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitForHttp(probe, port, healthPath, timeoutMs, pollMs, maxStatus, stop) {
  let last = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (stop && stop()) break;
    last = await probe(port, healthPath);
    if (last && last.ok && last.status < maxStatus) break;
    await sleep(pollMs);
  }
  return last;
}

function parseDockerRunCommand(cmd) {
  if (!isDockerRunCmd(cmd)) return null;
  let hostPort = null, containerPort = null, image = null;
  for (let i = 2; i < cmd.length; i++) {
    const a = String(cmd[i]);
    if (a === '-p' || a === '--publish') {
      const m = String(cmd[++i] || '').match(/(?:[\d.]+:)?(\d+):(\d+)/);
      if (m) { hostPort = Number(m[1]); containerPort = Number(m[2]); }
    } else if (a === '--name' || a === '-e' || a === '--env' || a === '-v' || a === '--volume') {
      i++;
    } else if (a === '-d' || a === '--detach' || a === '--rm') {
      // 冒烟统一加 -d --rm --name
    } else if (a.startsWith('-')) {
      // 其他旗标忽略
    } else if (!image) {
      image = a;
    }
  }
  return image ? { image, hostPort, containerPort } : null;
}

async function runDockerServiceSmoke(ctx, def, dockerCmd, opts) {
  const exec = opts.exec || defaultExec;
  const svc = def.service || {};
  const healthPath = svc.health_path || '/';
  const timeoutMs = Number(svc.startup_timeout_s || 120) * 1000;
  const probe = (ctx.deps && ctx.deps.probe) || ((p, rp) => httpProbe(p, rp));
  const pollMs = Number((ctx.deps && ctx.deps.servicePollMs) || 1000);
  const t0 = opts.t0 || Date.now();
  const parsed = parseDockerRunCommand(dockerCmd);
  if (!parsed) {
    return { ok: false, status: 'failed', failure_class: 'bad_docker_command', retriable: false,
      message: 'docker 冒烟命令不是 docker run -d -p host:container image 形式：' + JSON.stringify(dockerCmd) };
  }
  const hostPort = parsed.hostPort || svc.host_port;
  const containerPort = parsed.containerPort || svc.container_port;
  if (!hostPort || !containerPort) {
    return { ok: false, status: 'failed', failure_class: 'docker_command_missing_port', retriable: false,
      message: 'docker 冒烟命令缺 -p host:container 端口映射：' + JSON.stringify(dockerCmd) };
  }
  const name = 'jxz-' + String(ctx.taskId || 'task').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) + '-' + (def.stack || 'svc');
  const runArgs = ['run', '-d', '--rm', '--name', name, '-p', `127.0.0.1:${hostPort}:${containerPort}`, parsed.image];
  const r = exec('docker', runArgs, { timeoutMs: 180000 });
  try {
    fs.writeFileSync(path.join(opts.logsDir, 'docker_run.log'),
      `$ docker ${runArgs.join(' ')}\n[exit ${r.status}]\n${String(r.stdout || '').slice(-2000)}\n${String(r.stderr || '').slice(-2000)}\n`, 'utf8');
  } catch (_) {}
  if (r.error || r.status !== 0) {
    return { ok: false, status: 'failed', failure_class: 'docker_run_failed', retriable: true,
      message: 'docker run 失败：' + String((r.stderr || (r.error && r.error.message) || '')).trim().slice(-300),
      evidence: { stage: 'docker_run', image: parsed.image, exit_code: r.status, pipeline_ref: def.ref } };
  }
  let last = null;
  let removed = false;
  try {
    last = await waitForHttp(probe, hostPort, healthPath, timeoutMs, pollMs, 500);
  } finally {
    const rm = exec('docker', ['rm', '-f', name], { timeoutMs: 30000 });
    removed = !!(rm && rm.status === 0);
  }
  const ok = !!(last && last.ok && last.status < 500);
  const evidence = {
    service: 'docker',
    pipeline_ref: def.ref,
    template_id: ctx.templateId,
    image: parsed.image,
    container_name: name,
    host_port: hostPort,
    container_port: containerPort,
    health_path: healthPath,
    health_status: ok ? last.status : (last && (last.error || (last.status || null))) || 'no_response',
    container_removed: removed,
    duration_ms: Date.now() - t0,
    template_package: def.template_package || null,
    smoke_at: nowIso(),
  };
  if (!ok) {
    return { ok: false, status: 'failed', failure_class: 'service_smoke_failed', retriable: true,
      message: `docker 冒烟失败：${parsed.image} 在 ${Math.round(timeoutMs / 1000)}s 内没在 127.0.0.1:${hostPort}${healthPath} 回应（${evidence.health_status}）`,
      evidence };
  }
  return { ok: true, status: 'done', evidence, message: `docker 冒烟通过：${parsed.image} 起器 → GET ${healthPath} = ${last.status} → 已删容器` };
}

async function runPhpSqliteSmoke(ctx, def, opts) {
  const svc = def.service || {};
  // 端口不写死：每次冒烟现找空闲端口（上次中断留下的孤儿 php -S 占着固定端口时不会被误探活）
  let port = Number(ctx.deps && ctx.deps.servicePort) || 0;
  if (!port) port = (await freeLocalPort()) || Number(svc.host_port) || 18080;
  const healthPath = svc.health_path || '/';
  const timeoutMs = Number(svc.startup_timeout_s || 20) * 1000;
  const phpBin = (def.build && def.build.php_bin) || process.env.JXZ_PHP_BIN || 'php';
  const probe = (ctx.deps && ctx.deps.probe) || ((p, rp) => httpProbe(p, rp));
  const pollMs = Number((ctx.deps && ctx.deps.servicePollMs) || 300);
  const t0 = opts.t0 || Date.now();
  let serverLog = null;
  const defaultSpawn = (cmd, args) => {
    let out = 'ignore';
    try {
      serverLog = path.join(opts.logsDir, 'php_server.log');
      out = fs.openSync(serverLog, 'w');
    } catch (_) { out = 'ignore'; }
    return spawn(cmd, args, { stdio: ['ignore', out, out], cwd: opts.buildDir });
  };
  const spawnFn = (ctx.deps && ctx.deps.spawnServer) || defaultSpawn;
  let child = null;
  let spawnError = null;
  let last = null;
  let stopped = false;
  try {
    child = spawnFn(phpBin, ['-S', `127.0.0.1:${port}`, '-t', opts.buildDir]);
    if (child && typeof child.on === 'function') child.on('error', (e) => { spawnError = e; });
    last = await waitForHttp(probe, port, healthPath, timeoutMs, pollMs, 400, () => !!spawnError);
  } finally {
    if (child && typeof child.kill === 'function') {
      try { stopped = child.kill() !== false; } catch (_) { stopped = false; }
    }
  }
  const ok = !spawnError && !!(last && last.ok && last.status < 400);
  const healthStatus = ok ? last.status
    : (spawnError ? 'spawn_error:' + String(spawnError.message || spawnError).slice(0, 80)
      : ((last && (last.error || (last.status || null))) || 'no_response'));
  const evidence = {
    service: 'php_sqlite',
    pipeline_ref: def.ref,
    template_id: ctx.templateId,
    host_port: port,
    health_path: healthPath,
    health_status: healthStatus,
    server_stopped: stopped,
    server_log: serverLog ? 'logs/php_server.log' : null,
    duration_ms: Date.now() - t0,
    template_package: def.template_package || null,
    smoke_at: nowIso(),
  };
  if (!ok) {
    return { ok: false, status: 'failed', failure_class: spawnError ? 'php_server_spawn_failed' : 'service_smoke_failed', retriable: true,
      message: spawnError ? ('php -S 起不来：' + String(spawnError.message || spawnError).slice(0, 200))
        : `PHP 内置服务器冒烟失败：127.0.0.1:${port}${healthPath} 在 ${Math.round(timeoutMs / 1000)}s 内没有 200（${healthStatus}）`,
      evidence };
  }
  return { ok: true, status: 'done', evidence, message: `PHP+SQLite 冒烟通过：php -S 起器 → GET ${healthPath} = ${last.status} → 已停` };
}

async function stepIsolatedDeployStatic(ctx) {
  const def = ctx.pipeline.def;
  const b = def.build || {};
  const dockerRun = isDockerRunCmd(b.build) ? b.build : null;
  // 官方镜像冒烟（Halo / NextChat 等价验收）：不走源目录复制，直接起 docker 容器探活
  if (def.stack === 'halo' || dockerRun) {
    const exec0 = (ctx.deps && ctx.deps.exec) || defaultExec;
    const logsDir0 = path.join(ctx.runDir, 'logs');
    fs.mkdirSync(logsDir0, { recursive: true });
    return runDockerServiceSmoke(ctx, def, dockerRun || b.build, { exec: exec0, logsDir: logsDir0, t0: Date.now() });
  }
  const src = resolveSourceDir(ctx);
  if (!src) {
    return { ok: false, status: 'failed', failure_class: 'source_missing', retriable: true,
      message: '没有模板源目录（preflight 应已拦住）。' };
  }
  const exec = (ctx.deps && ctx.deps.exec) || defaultExec;
  const buildDir = path.join(ctx.runDir, 'build', 'src');
  const logsDir = path.join(ctx.runDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const t0 = Date.now();
  try {
    copySourceIsolated(src, buildDir, b.exclude_on_copy || []);
  } catch (e) {
    return { ok: false, status: 'failed', failure_class: 'copy_failed', retriable: true,
      message: '复制模板源目录失败：' + e.message };
  }
  // 模板包 pre_build_remove：删掉依赖外网的构建路由（如 AstroPaper 的 Google Fonts og 图）
  for (const rel of (b.pre_build_remove || [])) {
    const rp = path.resolve(buildDir, String(rel));
    if (rp.startsWith(path.resolve(buildDir) + path.sep) && fs.existsSync(rp)) {
      try { fs.unlinkSync(rp); } catch (_) { /* 删不掉就让构建自己报错 */ }
    }
  }
  // 模板包 patch_ops / init_ops（2026-12-29）：在隔离构建副本上可复现地打补丁（字体本地化/占位图/跳过远程 OG）
  // 并写初始化（用户域名/站名/语言）；不改用户源目录。
  let pkgOps = null;
  if (def.template_package_full) {
    const tr = (ctx.payload && ctx.payload.target_ref) || {};
    // payload 里的域名/站点名会写进模板源文件（YAML/TS 的引号里）：按白名单收窄，不把任意字符原样带进构建
    const rawDom = String(tr.domain_ref || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
    const siteUrl = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(rawDom) ? 'https://' + rawDom : 'https://example.com';
    const rawTitle = String((ctx.payload && ctx.payload.title) || '建小站').slice(0, 80).replace(/[^\w一-龥 ._-]/g, '').trim();
    const vars = { site_url: siteUrl, site_title: rawTitle || '建小站', language: 'zh-cn' };
    const pr = templatePkg.applyPatches(buildDir, def.template_package_full, vars);
    const ir = templatePkg.applyInit(buildDir, def.template_package_full, vars);
    // 没显式标 optional 的锚点没命中 = 补丁没打上 → 不当成功往下走（optional 的 missing 带 'optional:' 前缀）
    const requiredMissing = pr.missing.concat(ir.missing).filter((m) => !String(m).startsWith('optional:'));
    pkgOps = {
      patches_applied: pr.applied.length, patches_missing: pr.missing.slice(0, 20),
      init_applied: ir.applied.length, init_missing: ir.missing.slice(0, 20),
      errors: pr.errors.concat(ir.errors),
      site_url: vars.site_url,
    };
    if (pkgOps.errors.length || requiredMissing.length) {
      const why = pkgOps.errors.length ? pkgOps.errors.join('；')
        : ('必需锚点没命中：' + requiredMissing.slice(0, 5).join('，'));
      return { ok: false, status: 'failed', failure_class: 'template_patch_failed', retriable: true,
        message: '模板包补丁/初始化失败：' + why, evidence: { stage: 'patch', template_package: def.template_package, template_package_ops: pkgOps } };
    }
  }

  const runCmd = (label, cmd, args) => {
    const r = exec(cmd, args, { cwd: buildDir, timeoutMs: 600000 });
    const log = `$ ${cmd} ${args.join(' ')}\n[exit ${r.status}]\n${String(r.stdout || '').slice(-4000)}\n${String(r.stderr || '').slice(-4000)}\n`;
    fs.writeFileSync(path.join(logsDir, label + '.log'), log, 'utf8');
    return r;
  };

  let install;
  if (NODE_STACKS.includes(def.stack)) {
    const hasLock = fs.existsSync(path.join(buildDir, 'package-lock.json'));
    const cmds = hasLock ? (b.install || ['npm', 'ci']) : (b.install_fallback || ['npm', 'install', '--no-audit', '--no-fund']);
    install = runCmd('install', cmds[0], cmds.slice(1));
    if (install.error || install.status !== 0) {
      return { ok: false, status: 'failed', failure_class: 'build_install_failed', retriable: true,
        message: `安装依赖失败（${cmds.join(' ')}）：${String(install.stderr || install.error || '').trim().slice(-300)}`,
        evidence: { stage: 'install', cmd: cmds.join(' '), exit_code: install.status, pipeline_ref: def.ref } };
    }
    const bc = b.build || ['npm', 'run', 'build'];
    const build = runCmd('build', bc[0], bc.slice(1));
    if (build.error || build.status !== 0) {
      return { ok: false, status: 'failed', failure_class: 'build_failed', retriable: true,
        message: `构建失败（${bc.join(' ')}）：${String(build.stderr || build.error || '').trim().slice(-300)}`,
        evidence: { stage: 'build', cmd: bc.join(' '), exit_code: build.status, pipeline_ref: def.ref } };
    }
    // 模板包 post_build（如 ScrewFast 的 node process-html.mjs）
    if (Array.isArray(b.post_build) && b.post_build.length) {
      const pr = runCmd('post_build', b.post_build[0], b.post_build.slice(1));
      if (pr.error || pr.status !== 0) {
        return { ok: false, status: 'failed', failure_class: 'build_failed', retriable: true,
          message: `构建后处理失败（${b.post_build.join(' ')}）：${String(pr.stderr || pr.error || '').trim().slice(-300)}`,
          evidence: { stage: 'post_build', cmd: b.post_build.join(' '), exit_code: pr.status, pipeline_ref: def.ref } };
      }
    }
  } else if (def.stack === 'hugo') {
    const bin = (b.bin_env && process.env[b.bin_env]) || b.bin_default || 'hugo';
    const outAbs = path.join(buildDir, '_out');
    const args = (b.build_args || ['--minify']).concat(['--destination', '_out']);
    const build = runCmd('build', bin, args);
    if (build.error || build.status !== 0) {
      return { ok: false, status: 'failed', failure_class: 'build_failed', retriable: true,
        message: `Hugo 构建失败：${String(build.stderr || build.error || '').trim().slice(-300)}`,
        evidence: { stage: 'build', cmd: bin + ' ' + args.join(' '), exit_code: build.status, pipeline_ref: def.ref } };
    }
    // 归一：把 hugo 输出挪到 pipeline.build.out_dir 约定位置
    if (fs.existsSync(outAbs)) fs.renameSync(outAbs, path.join(buildDir, b.out_dir || 'public'));
  } else if (def.stack === 'jekyll') {
    // 本机预装 Ruby 3.3 + bundler：bundle config（模板包 install_pre，命令数组的数组，可多条）→ bundle install → jekyll build
    const preList = Array.isArray(b.install_pre) ? b.install_pre : [];
    for (let pi = 0; pi < preList.length; pi++) {
      const pc = preList[pi];
      if (!Array.isArray(pc) || !pc.length) continue;
      const pre = runCmd('install_pre' + (pi ? String(pi) : ''), pc[0], pc.slice(1));
      if (pre.error || pre.status !== 0) {
        return { ok: false, status: 'failed', failure_class: 'build_install_failed', retriable: true,
          message: `bundle 配置失败（${pc.join(' ')}）：${String(pre.stderr || pre.error || '').trim().slice(-300)}`,
          evidence: { stage: 'install_pre', cmd: pc.join(' '), exit_code: pre.status, pipeline_ref: def.ref } };
      }
    }
    const ic = b.install || ['bundle', 'install'];
    install = runCmd('install', ic[0], ic.slice(1));
    if (install.error || install.status !== 0) {
      return { ok: false, status: 'failed', failure_class: 'build_install_failed', retriable: true,
        message: `bundle install 失败（${ic.join(' ')}）：${String(install.stderr || install.error || '').trim().slice(-300)}`,
        evidence: { stage: 'install', cmd: ic.join(' '), exit_code: install.status, pipeline_ref: def.ref } };
    }
    const bc = b.build || ['bundle', 'exec', 'jekyll', 'build'];
    const build = runCmd('build', bc[0], bc.slice(1));
    if (build.error || build.status !== 0) {
      return { ok: false, status: 'failed', failure_class: 'build_failed', retriable: true,
        message: `Jekyll 构建失败（${bc.join(' ')}）：${String(build.stderr || build.error || '').trim().slice(-300)}`,
        evidence: { stage: 'build', cmd: bc.join(' '), exit_code: build.status, pipeline_ref: def.ref } };
    }
  } else if (def.stack === 'php_sqlite') {
    // 不构建：隔离副本上起 php -S，探活 /install.php 等入口 → 停服务器（安装向导留人工/网页步骤）
    return runPhpSqliteSmoke(ctx, def, { buildDir, logsDir, t0 });
  } else {
    return { ok: false, status: 'failed', failure_class: 'unsupported_stack', retriable: false,
      message: '这套静态模板栈（' + def.stack + '）还没接固定构建步骤。' };
  }

  const outDir = path.join(buildDir, b.out_dir || 'dist');
  if (!fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) {
    return { ok: false, status: 'failed', failure_class: 'build_output_missing', retriable: true,
      message: `构建完成但没找到产物目录 ${b.out_dir || 'dist'}` };
  }
  const manifest = buildManifest(outDir);
  if (!manifest.length) {
    return { ok: false, status: 'failed', failure_class: 'build_output_empty', retriable: true,
      message: '构建产物是空的，不交付。' };
  }
  const artifactHash = hashObj(manifest);
  const snapshotId = 'snap_' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) + '_' + artifactHash.slice(0, 8);
  const artRoot = path.join(ctx.runDir, 'artifacts');
  fs.mkdirSync(artRoot, { recursive: true });
  const curPtr = path.join(artRoot, 'current.txt');
  const prevSnapshot = fs.existsSync(curPtr) ? String(fs.readFileSync(curPtr, 'utf8')).trim() || null : null;
  const snapDir = path.join(artRoot, snapshotId);
  fs.cpSync(outDir, snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify({ snapshot_id: snapshotId, artifact_hash: artifactHash,
    files: manifest, created_at: nowIso() }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(curPtr, snapshotId + '\n', 'utf8');

  const evidence = {
    snapshot_id: snapshotId,
    artifact_hash: artifactHash,
    file_count: manifest.length,
    total_bytes: manifest.reduce((a, f) => a + f.bytes, 0),
    out_dir: b.out_dir || 'dist',
    pipeline_ref: def.ref,
    template_id: ctx.templateId,
    stack: def.stack,
    pins: def.pins || {},
    build: { install: instCmdText(b, def), build: (def.stack === 'hugo' ? 'hugo' : (b.build || []).join(' ')), duration_ms: Date.now() - t0 },
    template_package: def.template_package || null,
    template_package_ops: pkgOps || null,
    rollback_point: prevSnapshot,
    built_at: nowIso(),
  };
  return { ok: true, status: 'done', evidence, message: `隔离构建完成：${manifest.length} 个文件，snapshot ${snapshotId}` };
}

function instCmdText(b, def) {
  if (def.stack === 'hugo') return '(none)';
  return (b.install || ['npm', 'ci']).join(' ');
}

function safeEnvVal(v, label) {
  const s = String(v == null ? '' : v);
  // 允许空格与中文（外层单引号包裹；中文站点标题很常见）；单引号/反引号/$/反斜杠/换行等一律拒绝
  if (!/^[A-Za-z0-9._:\/ @\-一-龥]{1,200}$/.test(s)) {
    throw new Error(`${label} 含不安全字符，拒绝拼进远端命令：${JSON.stringify(s.slice(0, 40))}`);
  }
  return s;
}

function stepIsolatedDeployWp(ctx) {
  const def = ctx.pipeline.def;
  const server = resolveServer(ctx);
  if (!server) {
    return { ok: false, status: 'failed', failure_class: 'server_not_configured', retriable: true,
      message: '没配置目标服务器（config.json 的 servers.<server_ref>）；WordPress 部署要在你自己的服务器上跑。' };
  }
  const sshExec = (ctx.deps && ctx.deps.sshExec !== undefined) ? ctx.deps.sshExec : defaultSshExec;
  if (!sshExec) {
    return { ok: false, status: 'failed', failure_class: 'ssh_unavailable', retriable: true, message: '本机没有 ssh 可执行。' };
  }
  const rawScript = def.deploy_script || 'scripts/wp_woocommerce_v1_deploy.sh';
  // 自定义 pipelines_dir 里只放了管路 JSON 时，脚本回落到内置 jxz-pipelines/scripts
  const scriptCandidates = path.isAbsolute(rawScript)
    ? [rawScript]
    : [path.join(ctx.pipeline.dir, rawScript), path.join(PIPELINE_DIR, rawScript)];
  const scriptPath = scriptCandidates.find((p) => fs.existsSync(p));
  if (!scriptPath) {
    return { ok: false, status: 'failed', failure_class: 'script_missing', retriable: false,
      message: '找不到固定部署脚本：' + scriptCandidates.join(' / ') };
  }
  const script = fs.readFileSync(scriptPath, 'utf8');
  const pins = def.pins || {};
  // 模板包 init 字段（语言 / 国家 / 省份 / 币种 / 时区 / cron / astra 同步开关）：
  // 只传模板包明确声明的值，没声明就交给部署脚本内置默认（默认值只维护在脚本那一处）
  const initCfg = (def.template_package_full && def.template_package_full.init) || {};
  const domain = (ctx.payload.target_ref && ctx.payload.target_ref.domain_ref) || ctx.opts.domain || '';
  let siteUrl = `https://${domain}`;
  if (!domain) siteUrl = 'http://localhost';
  const env = {
    JXZ_WEB_ROOT: safeEnvVal(server.web_root || def.default_web_root || '/var/www/jxz-site', 'web_root'),
    JXZ_SNAPSHOT_DIR: safeEnvVal(server.snapshot_dir || '/var/backups/jxz', 'snapshot_dir'),
    JXZ_SITE_URL: safeEnvVal(siteUrl, 'site_url'),
    JXZ_SITE_TITLE: safeEnvVal(String(ctx.payload.title || ctx.templateId || 'site').slice(0, 80).replace(/[^\w一-龥 .-]/g, '').trim() || 'site', 'title'),
    JXZ_DB_NAME: safeEnvVal(server.db_name || 'jxz_wp', 'db_name'),
    JXZ_DB_USER: safeEnvVal(server.db_user || 'jxz_wp', 'db_user'),
    JXZ_WP_VERSION: safeEnvVal(pins.wordpress || '7.2', 'wp_version'),
    JXZ_WOO_VERSION: safeEnvVal(pins.woocommerce || '11.4.1', 'woo_version'),
    JXZ_THEME: safeEnvVal(server.theme || ctx.templateId || 'astra', 'theme'),
  };
  if (initCfg.wp_lang) env.JXZ_SITE_LANG = safeEnvVal(initCfg.wp_lang, 'site_lang');
  if (initCfg.wc_country) env.JXZ_WC_COUNTRY = safeEnvVal(initCfg.wc_country, 'wc_country');
  if (initCfg.wc_state) env.JXZ_WC_STATE = safeEnvVal(initCfg.wc_state, 'wc_state');
  if (initCfg.wc_currency) env.JXZ_WC_CURRENCY = safeEnvVal(initCfg.wc_currency, 'wc_currency');
  if (initCfg.timezone) env.JXZ_TIMEZONE = safeEnvVal(initCfg.timezone, 'timezone');
  if (initCfg.wp_cron === false) env.JXZ_WP_CRON = '0';
  if (initCfg.astra_remote_sync === true) env.JXZ_ASTRA_REMOTE_SYNC = '1';
  const prefix = Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(' ');
  const remoteCmd = `${prefix} bash -s`;
  // 固定脚本从 stdin 送过去；这里 sshExec 若被注入（测试）也能拿到 script
  if (typeof sshExec !== 'function') {
    return { ok: false, status: 'failed', failure_class: 'ssh_unavailable', retriable: true, message: 'SSH 执行器不可用。' };
  }
  const r = sshExec(server, remoteCmd, { timeoutMs: 900000, stdin: script });
  if (!r || r.error || r.status !== 0) {
    const tail = String((r && (r.stderr || r.stdout)) || (r && r.error && r.error.message) || '').trim().slice(-400);
    return { ok: false, status: 'failed', failure_class: 'wp_deploy_failed', retriable: true,
      message: 'WordPress 部署脚本失败：' + tail,
      evidence: { stage: 'wp_deploy', exit_code: r && r.status, pipeline_ref: def.ref, template_id: ctx.templateId } };
  }
  const outLine = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  let parsed = null;
  try { parsed = outLine ? JSON.parse(outLine) : null; } catch (_) { parsed = null; }
  if (!parsed || typeof parsed !== 'object') {
    // 回执解析不出来不能当成功：部署脚本最后一行必须是 JSON（截断/乱码别冒充 done）
    return { ok: false, status: 'failed', failure_class: 'wp_deploy_receipt_invalid', retriable: true,
      message: 'WordPress 部署脚本没输出可解析的回执（最后一行不是 JSON）：' + (outLine.slice(0, 160) || '(空)'),
      evidence: { stage: 'wp_deploy', pipeline_ref: def.ref, template_id: ctx.templateId, receipt_tail: outLine.slice(0, 200) } };
  }
  const evidence = Object.assign({
    pipeline_ref: def.ref, template_id: ctx.templateId, pins,
    rollback_point: parsed.snapshot_id || null, web_root: env.JXZ_WEB_ROOT,
  }, parsed);
  return { ok: true, status: 'done', evidence, message: `WordPress 部署完成（WP ${parsed.wp_version || '?'} / Woo ${parsed.woocommerce_version || '?'}）` };
}

async function stepIsolatedDeploy(ctx) {
  const def = ctx.pipeline.def;
  if (def.kind === 'static') return stepIsolatedDeployStatic(ctx);
  if ((def.needs || []).includes('ssh') || def.stack === 'wordpress') return stepIsolatedDeployWp(ctx);
  return { ok: false, status: 'failed', failure_class: 'unsupported_pipeline', retriable: false,
    message: '这个部署管路（' + def.ref + '）在本机还没有固定执行步骤。' };
}

function defaultLookup(domain) {
  return dns.promises.lookup(domain, { all: true }).then((rows) => rows.map((r) => r.address));
}

function defaultTlsProbe(domain) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let sock;
    try {
      sock = tls.connect({ host: domain, port: 443, servername: domain, timeout: 10000 }, () => {
        try {
          const cert = sock.getPeerCertificate();
          finish({ ok: true, authorized: !!sock.authorized, valid_to: cert && cert.valid_to,
            issuer: cert && cert.issuer && (cert.issuer.O || cert.issuer.CN || null),
            subject: cert && cert.subject && (cert.subject.CN || null) });
        } catch (e) { finish({ ok: false, error: String(e.message || e) }); }
        try { sock.end(); } catch (_) {}
      });
      sock.on('timeout', () => { try { sock.destroy(); } catch (_) {} finish({ ok: false, error: 'tls_timeout' }); });
      sock.on('error', (e) => finish({ ok: false, error: String(e.message || e) }));
    } catch (e) { finish({ ok: false, error: String(e.message || e) }); }
  });
}

async function stepDomainSsl(ctx) {
  const domain = String(ctx.opts.domain || (ctx.payload.target_ref && ctx.payload.target_ref.domain_ref) || '')
    .trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    return { ok: false, status: 'failed', failure_class: 'domain_missing', retriable: true,
      message: '任务没有域名（target_ref.domain_ref）；先在网页或 --domain 指定域名。' };
  }
  const lookup = (ctx.deps && ctx.deps.lookup) || defaultLookup;
  let addrs = [];
  try { addrs = await lookup(domain); } catch (e) { addrs = []; }
  if (!addrs || !addrs.length) {
    return { ok: false, status: 'waiting_ext', retriable: true,
      message: `域名 ${domain} 的 DNS 还没生效（没解析到地址）；生效后再跑一次。`,
      evidence: { domain, resolved: false, checked_at: nowIso() } };
  }
  const probe = (ctx.deps && ctx.deps.tlsProbe) || defaultTlsProbe;
  const r = await probe(domain);
  if (!r || !r.ok) {
    return { ok: false, status: 'failed', failure_class: 'tls_failed', retriable: true,
      message: `HTTPS 证书没拿到（${domain}）：${(r && r.error) || 'unknown'}`,
      evidence: { domain, resolves_to: addrs, checked_at: nowIso() } };
  }
  const expires = r.valid_to ? new Date(r.valid_to).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
  const evidence = {
    domain, resolves_to: addrs, cert_expires_at: expires, issuer: r.issuer || null,
    subject: r.subject || null, tls_authorized: !!r.authorized, checked_at: nowIso(),
  };
  return { ok: true, status: 'done', evidence, message: `域名 ${domain} 解析正常，证书到 ${expires || '?'}` };
}

const STEP_HANDLERS = {
  preflight: stepPreflight,
  isolated_deploy: stepIsolatedDeploy,
  domain_ssl: stepDomainSsl,
};

function findTaskPayload(taskId) {
  const pend = S.readJson(S.pendingPath(), null);
  if (pend && Array.isArray(pend.tasks)) {
    const p = pend.tasks.find((t) => t.task_id === taskId);
    if (p) return p;
  }
  return null;
}

async function runTask(opts = {}) {
  const taskId = String(opts.taskId || '').trim();
  if (!taskId) throw Object.assign(new Error('缺少 task_id'), { code: 'MISSING_ARG' });
  const api = opts.api || null;
  let payload = opts.payload || findTaskPayload(taskId);
  if (!payload && opts.api) {
    const out = await opts.api.pending();
    payload = (out.tasks || []).find((t) => t.task_id === taskId) || null;
    if (payload) {
      S.writeJson(S.pendingPath(), { fetched_at: nowIso(), count: (out.tasks || []).length,
        actions_count: (out.actions || []).length, tasks: out.tasks || [], actions: out.actions || [] });
    }
  }
  if (!payload) {
    throw Object.assign(new Error('没找到任务 ' + taskId + ' 的下发内容：先跑 `srvc jxz tasks`（任务要在 queued/running 且未被 ack）。'), { code: 'TASK_NOT_FOUND' });
  }
  const config = opts.config || loadConfig();
  const templateId = (payload.template && payload.template.id) || 'unknown';
  const ref = (payload.template && payload.template.deploy_pipeline_ref) || null;
  const pipeline = loadPipeline(ref, config);
  if (!pipeline) {
    throw Object.assign(new Error(`模板 ${templateId} 的部署管路（${ref || '未指定'}）在本机没有固定步骤定义（jxz-pipelines/<ref>.json）。npm 版 srvprice-client 不带 jxz-pipelines/：把管路目录放到包根 jxz-pipelines/，或在 config.json 的 pipelines_dir / 环境变量 JXZ_PIPELINES_DIR 指过去。`),
      { code: 'PIPELINE_NOT_FOUND' });
  }
  // 模板包（pipelines/templates/<id>.json）：锁版本/锁命令/构建前删外网依赖路由等按模板覆盖管线默认
  const tplpkg = templatePkg.load(templateId, config);
  // 只在模板包声明的 pipeline_ref 与任务实际管路一致时合并（避免把模板 pin 套到别的管路/测试 fixture 上）
  if (tplpkg.pkg && !tplpkg.errors.length && tplpkg.pkg.pipeline_ref === ref) {
    pipeline.def = templatePkg.apply(pipeline.def, tplpkg.pkg);
  }
  const runDir = runDirFor(taskId);
  fs.mkdirSync(path.join(runDir, 'steps'), { recursive: true });
  const rs = loadRunState(taskId);
  rs.task_id = taskId; rs.template_id = templateId; rs.pipeline_ref = ref;
  rs.started_at = rs.started_at || nowIso();
  saveRunState(taskId, rs);

  const ctxBase = {
    taskId, templateId, payload, pipeline, config, runDir, opts,
    sourceDir: opts.sourceDir || null,
    data: { preflight: (rs.steps && rs.steps.preflight && rs.steps.preflight.data) || {} },
    deps: opts.deps || {},
  };

  const done = doneStepsFromPayload(payload);
  let current = opts.fromStep || firstPendingStep(done);
  if (!opts.fromStep) {
    // 建任务时网页已完成的步骤（定主体 / 选模板）不归 client 跑，直接跳过
    while (current && (current === 'subject_screening' || current === 'template_select')) {
      current = STEP_ORDER[STEP_ORDER.indexOf(current) + 1] || null;
    }
  }
  const steps = [];
  const maxSteps = Number(opts.maxSteps) || 5;
  let stopReason = null;
  let ok = true;

  for (let i = 0; i < maxSteps; i++) {
    if (!current) { stopReason = 'done_all'; break; }
    if (!CLIENT_STEPS.has(current)) {
      stopReason = `next:${current}`;
      break;
    }
    if (done.has(current)) {
      steps.push({ step_key: current, status: 'skipped_done', reported: false });
      current = STEP_ORDER[STEP_ORDER.indexOf(current) + 1] || null;
      continue;
    }
    const handler = STEP_HANDLERS[current];
    if (!handler) {
      return { ok: false, task_id: taskId, pipeline_ref: ref, error: '没有这个步骤的处理器：' + current,
        run_dir: runDir, steps };
    }
    let res;
    if (opts.dryRun) {
      res = await previewStep(current, ctxBase);
    } else {
      try {
        res = await handler(ctxBase);
      } catch (e) {
        res = { ok: false, status: 'failed', failure_class: 'executor_error', retriable: true,
          message: '执行器异常：' + (e && e.message || e) };
      }
    }
    if (res.evidence && res.ok) ctxBase.data[current] = res.evidence;

    const stepFile = path.join(runDir, 'steps', current + '.json');
    fs.writeFileSync(stepFile, JSON.stringify({
      step_key: current, at: nowIso(), dry_run: !!opts.dryRun,
      status: res.status || (res.ok ? 'done' : 'failed'),
      evidence: res.evidence || null, message: res.message || null,
      failure_class: res.failure_class || null,
      evidence_hash: res.evidence ? hashObj(res.evidence) : null,
    }, null, 2) + '\n', 'utf8');

    const rec = { step_key: current, status: res.status || (res.ok ? 'done' : 'failed'),
      reported: false, message: res.message || null, failure_class: res.failure_class || null,
      evidence_hash: res.evidence ? hashObj(res.evidence) : null };
    rs.steps = rs.steps || {};
    rs.steps[current] = { status: rec.status, at: nowIso(), message: rec.message,
      evidence_hash: rec.evidence_hash, evidence_file: path.relative(runDir, stepFile).replace(/\\/g, '/') };

    if (opts.dryRun || opts.report === false) {
      steps.push(rec);
      if (!res.ok) { ok = false; stopReason = 'failed:' + current; break; }
      if (res.status === 'waiting_ext') { ok = false; stopReason = 'waiting_ext:' + current; break; }
      current = STEP_ORDER[STEP_ORDER.indexOf(current) + 1] || null;
      continue;
    }

    if (!api) {
      throw Object.assign(new Error('要回报到后端但没有可用的 client API（先配对 / 传 api）。'), { code: 'NOT_PAIRED' });
    }
    const body = { step_key: current, status: res.status || (res.ok ? 'done' : 'failed') };
    if (res.evidence) body.evidence = res.evidence;
    if (res.message) body.message = res.message;
    if (res.failure_class) body.failure_class = res.failure_class;
    if (res.retriable !== undefined) body.retriable = !!res.retriable;
    let progressOut;
    try {
      progressOut = await api.progress(taskId, body);
      rec.reported = true;
    } catch (e) {
      rec.report_error = { code: e.code || null, status: e.status || null, error: e.message };
      steps.push(rec);
      ok = false;
      stopReason = 'report_failed:' + current;
      break;
    }
    const taskView = progressOut && progressOut.task;
    if (taskView && taskView.site_id && rs.site_id !== taskView.site_id) {
      rs.site_id = taskView.site_id; // 记住 site_id ↔ 本机 run 目录的对应关系（站点挂点/运维动作用）
      saveRunState(taskId, rs);
    }
    if (taskView && taskView.steps) {
      // 以服务端状态为准更新已完成集合
      for (const st of taskView.steps) if (st.status === 'done') done.add(st.key || st.step_key);
    }
    steps.push(rec);
    if (!res.ok) { ok = false; stopReason = res.status === 'waiting_ext' ? ('waiting_ext:' + current) : ('failed:' + current); break; }
    if (taskView && taskView.state && taskView.state !== 'running') {
      // 后端没继续跑（例如 needs_input / human_gate / verifying）→ 停
      if (!(current === 'preflight' && taskView.state === 'running')) {
        ok = taskView.state !== 'fail_fix' && taskView.state !== 'cancelled';
        stopReason = 'state:' + taskView.state;
        current = taskView.current_step || null;
        break;
      }
    }
    current = (taskView && taskView.current_step) || STEP_ORDER[STEP_ORDER.indexOf(current) + 1] || null;
  }

  rs.updated_at = nowIso();
  rs.last_summary = { ok, stop_reason: stopReason, next_step: current };
  saveRunState(taskId, rs);

  const next = stopReason && stopReason.startsWith('next:') ? stopReason.slice(5) : current;
  return {
    ok, task_id: taskId, template_id: templateId, pipeline_ref: ref,
    dry_run: !!opts.dryRun, steps, stop_reason: stopReason,
    next_step: next || null,
    next_hint: next && !CLIENT_STEPS.has(next)
      ? `下一步 ${next}（${STEP_ACTOR[next] || 'web'}）在网页/人工完成；之后可再跑 srvc jxz run ${taskId}`
      : null,
    run_dir: runDir,
  };
}

async function previewStep(stepKey, ctx) {
  const def = ctx.pipeline.def;
  if (stepKey === 'preflight') {
    // 预检是只读检查，dry-run 也真跑
    return stepPreflight(ctx);
  }
  if (stepKey === 'isolated_deploy') {
    const plan = def.kind === 'static'
      ? { kind: 'static', stack: def.stack, source_dir: resolveSourceDir(ctx), build: def.build, pins: def.pins }
      : { kind: 'checkout', stack: def.stack, ssh_server: (resolveServer(ctx) || {}).host || null,
          deploy_script: def.deploy_script, pins: def.pins };
    return { ok: true, status: 'done', evidence: { dry_run: true, step: stepKey, pipeline_ref: def.ref,
      template_id: ctx.templateId, plan },
      message: 'dry-run：只输出计划，不执行构建/部署、不回报后端。' };
  }
  if (stepKey === 'domain_ssl') {
    return { ok: true, status: 'done', evidence: { dry_run: true, step: stepKey,
      domain: ctx.opts.domain || (ctx.payload.target_ref && ctx.payload.target_ref.domain_ref) || null },
      message: 'dry-run：只输出计划，不做 DNS/TLS 探测。' };
  }
  return { ok: false, status: 'failed', failure_class: 'unknown_step', message: '没有这个步骤：' + stepKey };
}

function rollbackTask(opts = {}) {
  const taskId = String(opts.taskId || '').trim();
  if (!taskId) throw Object.assign(new Error('缺少 task_id'), { code: 'MISSING_ARG' });
  const runDir = runDirFor(taskId);
  const rs = loadRunState(taskId);
  const curPtr = path.join(runDir, 'artifacts', 'current.txt');
  if (!fs.existsSync(curPtr)) {
    throw Object.assign(new Error('这个任务没有本地静态快照可回滚（只回滚通过 srvc jxz 构建出来的快照）。'), { code: 'NO_SNAPSHOT' });
  }
  const current = String(fs.readFileSync(curPtr, 'utf8')).trim();
  const snap = (rs.steps && rs.steps.isolated_deploy) || {};
  // 从最近一次 isolated_deploy 证据里取 rollback_point（上一版快照）
  const evFile = path.join(runDir, 'steps', 'isolated_deploy.json');
  let prev = null;
  try {
    const j = JSON.parse(fs.readFileSync(evFile, 'utf8'));
    prev = j && j.evidence && j.evidence.rollback_point; // 最近一次构建的上一版
  } catch (_) {}
  if (!prev) prev = opts.to || null;
  const prevDir = prev ? path.join(runDir, 'artifacts', prev) : null;
  if (!prev || prev === current || !prevDir || !fs.existsSync(prevDir)) {
    throw Object.assign(new Error('没有可回滚的上一版快照（第一次构建，或上一版已被清理）。'), { code: 'NO_ROLLBACK_POINT',
      current_snapshot: current });
  }
  fs.writeFileSync(curPtr, prev + '\n', 'utf8');
  rs.rollback = { at: nowIso(), from: current, to: prev };
  rs.updated_at = nowIso();
  saveRunState(taskId, rs);
  return { ok: true, task_id: taskId, rolled_back: { from: current, to: prev }, artifacts_dir: path.join(runDir, 'artifacts') };
}

module.exports = {
  STEP_ORDER, CLIENT_STEPS, STEP_ACTOR, PIPELINE_DIR,
  configPath, loadConfig, loadPipeline, runDirFor, loadRunState, saveRunState,
  hashObj, canonJson, sha256, runTask, rollbackTask, previewStep,
  safeEnvVal, defaultSshExec, sshArgs,
  // 导出给测试
  _internal: { stepPreflight, stepIsolatedDeployStatic, stepIsolatedDeployWp, stepDomainSsl,
    buildManifest, walkFiles, verGte, nodeMajor, resolveSourceDir, resolveServer, safeEnvVal },
};
