'use strict';

/* 产品视频自动发布（国内平台，浏览器扩展执行）。
   背景/边界：
   - 走 srvprice-client 自己的扩展桥（lib/bridgeclient -> /exec），不依赖 Playwright；登录与验证码由用户在专用 Chrome 里完成。
   - 流程定义在 flows/<platform>.video.publish.json，动作由扩展执行；本地视频上传走扩展 upload_local（debugger DOM.setFileInputFiles）。
   - 本模块只管队列/排期/幂等/多账号切换/日志；真实动作交给 flow。
   - 多账号：jobs.account 对应 srvprice-client 的 cookie 包账号（cookies/accounts/<id>/state.json）；
     执行前用扩展 cookies_import 切到该账号；default 不切换、沿用当前浏览器登录态。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');
const userconfig = require('./userconfig');
const bc = require('./bridgeclient');
const flowsLib = require('./flows');
const cookiestore = require('./cookiestore');
const videoaccounts = require('./videoaccounts');

const PLATFORMS = {
  douyin: { flow: 'douyin.video.publish', maxTitle: 30, name: '抖音' },
  xiaohongshu: { flow: 'xiaohongshu.video.publish', maxTitle: 20, name: '小红书' },
  'weixin-channels': { flow: 'weixin-channels.video.publish', maxTitle: 22, name: '视频号' },
  kuaishou: { flow: 'kuaishou.video.publish', maxTitle: 500, name: '快手' },
  bilibili: { flow: 'bilibili.video.publish', maxTitle: 80, name: 'B站' },
};

function queueFile() { return path.join(userconfig.home(), 'video-queue.json'); }
function logsDir() { return path.join(userconfig.home(), 'video-logs'); }
function lockFile() { return path.join(userconfig.home(), 'video-tick.lock'); }
function nowIso() { return new Date().toISOString(); }

function readJson(file, dft) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dft; }
}
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
function loadQueue() {
  const q = readJson(queueFile(), []);
  return Array.isArray(q) ? q : [];
}
function saveQueue(q) { writeJsonAtomic(queueFile(), q); }
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (_) { const t = Date.now(); while (Date.now() - t < ms) { /* busy */ } }
}
// 短临界区队列锁：tick 不持锁执行浏览器流程，只在读写队列瞬间加锁，避免丢并发新增/取消。
function withQueueLock(fn) {
  const file = queueFile() + '.lock';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 400; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      try { return fn(); } finally { try { fs.unlinkSync(file); } catch (_) {} }
    } catch (e) {
      if (e && e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - fs.statSync(file).mtimeMs;
        if (age > 30000) { try { fs.unlinkSync(file); } catch (_) {} }
      } catch (_) {}
      sleepSync(25);
    }
  }
  throw new Error('队列文件被占用，稍后重试：' + file);
}

function parseWhen(s) {
  if (s == null || s === '' || String(s).toLowerCase() === 'now' || String(s) === '+0') return Date.now();
  const str = String(s).trim();
  const m = /^\+(\d+(?:\.\d+)?)([smhd])$/i.exec(str);
  if (m) {
    const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
    return Date.now() + Math.round(Number(m[1]) * mult);
  }
  let dt = null;
  try { dt = new Date(str.replace(' ', 'T')); } catch (_) { dt = null; }
  if (!dt || Number.isNaN(dt.getTime())) {
    // 'YYYY-MM-DD HH:MM' / ISO 都可以；非法抛错
    throw new Error('publish_at 时间格式不认识：' + str + '（用 YYYY-MM-DD HH:MM / ISO / now / +10m / +1h）');
  }
  return dt.getTime();
}
function fmtTs(ts) {
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function parseTags(t) {
  if (Array.isArray(t)) return t.map((x) => String(x).trim().replace(/^#+/, '')).filter(Boolean);
  return String(t || '').split(/[,，\s]+/).map((x) => x.trim().replace(/^#+/, '')).filter(Boolean);
}
function parsePlatforms(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new Error('至少要一个平台');
  for (const p of list) if (!PLATFORMS[p]) throw new Error('未知平台：' + p + '（支持：' + Object.keys(PLATFORMS).join(' / ') + '）');
  return list;
}
function parseAccounts(v) {
  if (Array.isArray(v)) {
    if (!v.length) throw new Error('accounts 不能为空数组');
    return v.map((x) => String(x || '').trim()).filter(Boolean);
  }
  const list = String(v == null ? '' : v).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : ['default'];
}

function jobKey(job, st) {
  const raw = JSON.stringify({
    video: job.video, size: st.size, mtime: Math.floor(st.mtimeMs),
    title: job.title, content: job.content || '', tags: job.tags || [],
    account: job.account, platform: job.platform,
  });
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/* 展开一份 spec（单 job 或 {jobs:[]} 或数组）为队列项；相对路径相对 spec 所在目录解析。 */
function expandSpec(spec, opts = {}) {
  const specDir = opts.specDir || process.cwd();
  const items = Array.isArray(spec) ? spec : (spec && Array.isArray(spec.jobs) ? spec.jobs : [spec]);
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') throw new Error('spec job 必须是对象');
    const videoRaw = it.video || opts.video;
    if (!videoRaw) throw new Error('spec 缺 video');
    const video = path.resolve(specDir, String(videoRaw));
    if (!fs.existsSync(video)) throw new Error('video 不存在：' + video);
    const title = String(it.title != null ? it.title : (opts.title || '')).trim();
    if (!title) throw new Error('spec 缺 title');
    const content = String(opts.content != null ? opts.content : (it.content != null ? it.content : ''));
    const tags = parseTags(opts.tags != null ? opts.tags : it.tags);
    let cover = opts.cover != null ? opts.cover : it.cover;
    if (cover) {
      cover = path.resolve(specDir, String(cover));
      if (!fs.existsSync(cover)) cover = '';
    } else cover = '';
    const targets = Array.isArray(it.targets) ? it.targets : (Array.isArray(it.selections) ? it.selections : null);
    const baseTs = parseWhen(opts.publishAt != null ? opts.publishAt : it.publish_at);
    const stagger = Number(opts.staggerMinutes != null ? opts.staggerMinutes : it.stagger_minutes) || 0;
    if (targets) {
      // 显式账号×平台选择（发布弹窗多选结果），按给定顺序排期。
      let i = 0;
      for (const t of targets) {
        const account = String((t && t.account) || 'default');
        const platform = String((t && t.platform) || '');
        if (!PLATFORMS[platform]) throw new Error('未知平台：' + platform);
        const maxT = PLATFORMS[platform].maxTitle;
        if ([...title].length > maxT) throw new Error('标题超过 ' + platform + ' 上限 ' + maxT + '：' + title);
        out.push({ account, platform, video, cover, title, content, tags, partition: it.partition != null ? String(it.partition) : '', publish_ts: baseTs + i * stagger * 60000 });
        i++;
      }
      continue;
    }
    const platforms = parsePlatforms(opts.platforms != null ? opts.platforms : it.platforms);
    const accounts = parseAccounts(opts.accounts != null ? opts.accounts : it.accounts);
    const aligned = it.aligned !== false && opts.aligned !== false;
    let i = 0;
    for (const account of accounts) {
      // 账号矩阵对齐：同一账号名（同一手机号/序号）跨平台对齐成列；
      // 该账号只在有快照的平台生成任务，平台少账号的列自动跳过。
      let runPlatforms = platforms;
      if (aligned && account !== 'default') {
        const owned = videoaccounts.platformsForAccount(account);
        const ownedKeys = Object.keys(owned);
        if (ownedKeys.length) runPlatforms = platforms.filter((p) => ownedKeys.includes(p));
      }
      for (const platform of runPlatforms) {
        const maxT = PLATFORMS[platform].maxTitle;
        if ([...title].length > maxT) throw new Error('标题超过 ' + platform + ' 上限 ' + maxT + '：' + title);
        const job = { account, platform, video, cover, title, content, tags, partition: it.partition != null ? String(it.partition) : '', publish_ts: baseTs + i * stagger * 60000 };
        i++;
        out.push(job);
      }
    }
  }
  return out;
}

function addJobs(jobs, opts = {}) {
  const work = () => {
    const q = loadQueue();
    const existing = new Map(q.filter((x) => x.status !== 'cancelled').map((x) => [x.key, x]));
    const added = [];
    const skipped = [];
    for (const job of jobs) {
      const st = fs.statSync(job.video);
      const key = jobKey(job, st);
      if (existing.has(key)) { skipped.push({ key, account: job.account, platform: job.platform, title: job.title, id: existing.get(key).id }); continue; }
      const item = {
        id: crypto.randomBytes(5).toString('hex'), key, status: 'pending',
        account: job.account, platform: job.platform,
        video: job.video, cover: job.cover || '', title: job.title, content: job.content || '',
        tags: job.tags || [], partition: job.partition || '', publish_ts: job.publish_ts, publish_at: fmtTs(job.publish_ts),
        created_at: nowIso(), updated_at: nowIso(), attempts: 0,
        last_error: '', log: '', url: '',
      };
      if (!opts.dryRun) { q.push(item); existing.set(key, item); }
      added.push(item);
    }
    if (!opts.dryRun && added.length) saveQueue(q);
    return { added, skipped };
  };
  return opts.dryRun ? work() : withQueueLock(work);
}

function bridgePort() {
  const rt = userconfig.runtime();
  return rt.bridge_port || cfg.defaultPort();
}

function loadVideoFlow(platform) {
  const conf = PLATFORMS[platform];
  if (!conf) return null;
  const all = flowsLib.loadFlows(cfg.flowsDir());
  const hit = all.find((f) => f.flow && f.flow.id === conf.flow);
  if (!hit) throw new Error('找不到视频发布流程：' + conf.flow);
  if (hit.errors && hit.errors.length) throw new Error('流程校验失败 ' + conf.flow + '：' + hit.errors.join('; '));
  return hit.flow;
}

function substVars(node, vars) {
  if (typeof node === 'string') {
    return node.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  }
  if (Array.isArray(node)) return node.map((n) => substVars(n, vars));
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) out[k] = substVars(node[k], vars);
    return out;
  }
  return node;
}

function varsFor(job) {
  const tags = Array.isArray(job.tags) ? job.tags : parseTags(job.tags);
  return {
    video: job.video, title: job.title, content: job.content || '',
    tags: tags.join(','), tags_line: tags.map((t) => '#' + t).join(' '), cover: job.cover || '',
    partition: job.partition || '知识',
  };
}

function classifyFlowResult(res) {
  if (res && res.ok) return { status: 'done', error: '' };
  const reason = (res && res.reason) || '';
  const detail = (res && res.detail) || {};
  const err = String((detail && (detail.error || (detail.detail && detail.detail.error))) || (res && res.error) || reason || 'flow failed');
  // 发布点击已经执行成功、只是后续确认失败：不能盲目当 failed 重试，否则会重复发布。
  const clickedPublish = Array.isArray(res && res.results)
    && res.results.some((r) => r && r.ok && /^(click_publish|publish_modal)$/.test(String(r.step_id || '')));
  if (clickedPublish) {
    return { status: 'needs_human', error: '发布动作已执行但后续确认失败，请人工核对平台是否已发布后再处理：' + err };
  }
  if (/extension not connected|连不上本地桥|桥返回的不是 JSON|exec timeout/i.test(err)) {
    return { status: 'needs_human', error: err };
  }
  if (/验证码|人机验证|短信|验证墙|手机号码验证|身份验证|获取验证码/.test(err)) return { status: 'needs_sms', error: err };
  if (/登录|登入|扫码|sign\s*in|log\s*in/i.test(err)) return { status: 'needs_login', error: err };
  if (/操作频繁|账号异常/.test(err)) return { status: 'needs_human', error: err };
  if (reason === 'bridge_not_connected') return { status: 'needs_human', error: 'bridge_not_connected' };
  if (reason === 'human_gate') return { status: 'needs_human', error: err };
  return { status: 'failed', error: err };
}

async function applyAccountCookies(account, port, platform) {
  if (!account || account === 'default') return { ok: true, skipped: true };
  if (videoaccounts.has(account, platform)) {
    const r = await videoaccounts.use(account, { platform, port });
    if (!r || !r.ok) return { ok: false, error: '切换视频账号 cookie 失败：' + ((r && r.error) || 'unknown') };
    return { ok: true, imported: (r.imported) || 0, account_file: 'video-accounts' };
  }
  if (platform) return { ok: false, error: '账号没有' + platform + ' cookie 快照：' + account + '（先 video accounts save ' + account + ' --platform ' + platform + '）' };
  const rd = cookiestore.readState(account);
  if (!rd || !rd.state) return { ok: false, error: '没有账号 cookie 包：' + account + '（先 cookies save --account ' + account + '）' };
  const cookies = Array.isArray(rd.state) ? rd.state : (rd.state.cookies || []);
  if (!cookies.length) return { ok: false, error: '账号 cookie 包为空：' + account };
  const r = await bc.execStep({ step_id: 'video-account-cookies', do: { action: 'cookies_import', cookies } }, 300000, { port });
  if (!r || !r.ok) return { ok: false, error: '切换账号 cookie 失败：' + ((r && r.error) || 'unknown') };
  return { ok: true, imported: (r.detail && r.detail.imported) || 0 };
}

function stepTimeoutMs(step) {
  const v = Number((step && step.verify && step.verify.timeout_ms) || 0);
  const d = Number((step && step.do && step.do.timeout_ms) || 0);
  return Math.max(45000, Math.max(v, d) + 20000);
}

async function executeJob(job, port) {
  const flow = loadVideoFlow(job.platform);
  const prepared = substVars(flow, varsFor(job));
  const res = await flowsLib.runFlow(prepared, {
    bridge: {
      connected: () => true,
      exec: (step) => bc.execStep(step, stepTimeoutMs(step), { port }),
    },
  });
  return res;
}

function acquireLock() {
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      if (age > 3 * 3600000) fs.unlinkSync(file);
      else return { ok: false, reason: 'locked', age };
    } catch (_) { /* 竞态，继续尝试 */ }
  }
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'locked' };
  }
}
function releaseLock() { try { fs.unlinkSync(lockFile()); } catch (_) {} }

async function tick({ live = false, limit = 0, now = Date.now(), execFlow = null } = {}) {
  const q = loadQueue();
  let due = q.filter((x) => x.status === 'pending' && Number(x.publish_ts) <= now)
    .sort((a, b) => Number(a.publish_ts) - Number(b.publish_ts));
  if (limit > 0) due = due.slice(0, limit);
  if (!due.length) return { ok: true, dry_run: !live, due: [] };
  if (!live) {
    return {
      ok: true, dry_run: true,
      due: due.map((j) => ({ id: j.id, account: j.account, platform: j.platform, publish_at: j.publish_at, title: j.title })),
    };
  }
  const lock = acquireLock();
  if (!lock.ok) return { ok: false, error: '另一个 video tick 正在运行（锁 ' + lockFile() + '）' };
  const port = bridgePort();
  const results = [];
  try {
    for (const dueJob of due) {
      // 每个 job 前重新读队列并只原子更新该条；避免 tick 期间的并发 add/cancel 被旧快照覆盖。
      const started = withQueueLock(() => {
        const fresh = loadQueue();
        const j = fresh.find((x) => x.id === dueJob.id);
        if (!j || j.status !== 'pending') return null;
        j.status = 'running';
        j.attempts = Number(j.attempts || 0) + 1;
        j.updated_at = nowIso();
        saveQueue(fresh);
        return j;
      });
      if (!started) {
        results.push({ id: dueJob.id, platform: dueJob.platform, account: dueJob.account, status: 'skipped', error: '状态已变化' });
        continue;
      }
      const job = started;
      let out;
      try {
        if (typeof execFlow === 'function') {
          out = await execFlow(job, port);
        } else {
          const acct = await applyAccountCookies(job.account, port, job.platform);
          if (!acct.ok) out = { ok: false, error: acct.error, _account: true };
          else out = await executeJob(job, port);
        }
      } catch (e) {
        out = { ok: false, error: String((e && e.message) || e) };
      }
      let st;
      if (out && out._account) st = { status: 'needs_human', error: out.error };
      else st = classifyFlowResult(out);
      let logFile = '';
      try {
        fs.mkdirSync(logsDir(), { recursive: true });
        logFile = path.join(logsDir(), job.id + '-' + job.attempts + '.json');
        writeJsonAtomic(logFile, { job_id: job.id, platform: job.platform, account: job.account, at: nowIso(), result: out });
      } catch (_) { /* 日志失败不影响结果 */ }
      withQueueLock(() => {
        const fresh = loadQueue();
        const j = fresh.find((x) => x.id === job.id);
        if (!j) return;
        j.status = st.status;
        j.last_error = st.error || '';
        j.updated_at = nowIso();
        if (st.status === 'done') j.published_at = nowIso();
        if (logFile) j.log = logFile;
        saveQueue(fresh);
      });
      results.push({ id: job.id, platform: job.platform, account: job.account, status: st.status, error: st.error || '' });
    }
  } finally {
    releaseLock();
  }
  return { ok: true, dry_run: false, due: due.length, results };
}

function listQueue({ status } = {}) {
  let q = loadQueue();
  if (status) {
    const want = new Set(String(status).split(',').map((s) => s.trim()));
    q = q.filter((x) => want.has(x.status));
  }
  return q.sort((a, b) => Number(a.publish_ts || 0) - Number(b.publish_ts || 0));
}

function retryJob(id) {
  return withQueueLock(() => {
    const q = loadQueue();
    const it = q.find((x) => x.id === id);
    if (!it) throw new Error('找不到 job：' + id);
    if (it.status === 'done') throw new Error('状态 done 不可 retry（已发布，禁止重复发布）');
    if (!['failed', 'needs_human', 'needs_login', 'needs_sms', 'cancelled'].includes(it.status)) {
      throw new Error('状态 ' + it.status + ' 不可 retry');
    }
    it.status = 'pending';
    it.publish_ts = Date.now();
    it.publish_at = fmtTs(it.publish_ts);
    it.last_error = '';
    it.updated_at = nowIso();
    saveQueue(q);
    return it;
  });
}

function cancelJob(id) {
  return withQueueLock(() => {
    const q = loadQueue();
    const it = q.find((x) => x.id === id);
    if (!it) throw new Error('找不到 job：' + id);
    if (it.status === 'done') throw new Error('状态 done 不可取消（已发布）');
    if (it.status === 'running') throw new Error('状态 running 不可取消（执行中，等结果后再处理）');
    it.status = 'cancelled';
    it.updated_at = nowIso();
    saveQueue(q);
    return it;
  });
}

module.exports = {
  PLATFORMS, queueFile, loadQueue, saveQueue, parseWhen, fmtTs, parseTags,
  expandSpec, addJobs, loadVideoFlow, substVars, varsFor, classifyFlowResult,
  applyAccountCookies, executeJob, tick, listQueue, retryJob, cancelJob, bridgePort,
};
