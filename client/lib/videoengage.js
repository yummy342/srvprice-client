'use strict';

/* 视频多账号互赞/互评队列（浏览器扩展执行）。
   边界：
   - 复用 lib/videopublish.applyAccountCookies 切换账号 cookie；动作交给 flows/<platform>.engage.<action>.json。
   - 队列文件 engage-queue.json，日志 engage-logs/；默认轮询执行 --limit 1，保持动作间隔。
   - 幂等：同平台+链接+账号+动作+文案的 key 已存在则跳过；失败项用 retry 显式重试。
   - 风控：平台页出现验证码/频繁/登录墙时归类 needs_login/needs_sms/needs_human，交人工处理。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');
const userconfig = require('./userconfig');
const bc = require('./bridgeclient');
const flowsLib = require('./flows');
const vp = require('./videopublish');
const videoaccounts = require('./videoaccounts');

const PLATFORMS = {
  xiaohongshu: { name: '小红书', like: 'xiaohongshu.engage.like', comment: 'xiaohongshu.engage.comment' },
  douyin: { name: '抖音', like: 'douyin.engage.like', comment: 'douyin.engage.comment' },
  bilibili: { name: 'B站', like: 'bilibili.engage.like', comment: 'bilibili.engage.comment' },
  kuaishou: { name: '快手', like: 'kuaishou.engage.like', comment: 'kuaishou.engage.comment' },
};

function queueFile() { return path.join(userconfig.home(), 'engage-queue.json'); }
function logsDir() { return path.join(userconfig.home(), 'engage-logs'); }
function lockFile() { return path.join(userconfig.home(), 'engage-tick.lock'); }
function nowIso() { return new Date().toISOString(); }
function readJson(file, dft) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return dft; } }
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}
function loadQueue() { const q = readJson(queueFile(), []); return Array.isArray(q) ? q : []; }
function saveQueue(q) { writeJsonAtomic(queueFile(), q); }
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (_) { const t = Date.now(); while (Date.now() - t < ms) { /* busy */ } }
}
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
  throw new Error('互动队列文件被占用，稍后重试：' + file);
}

function keyFor(platform, url, account, action, text) {
  return crypto.createHash('sha1')
    .update([platform, url, account, action, action === 'comment' ? text : ''].join('|'))
    .digest('hex').slice(0, 16);
}

function toAccounts(v) {
  if (Array.isArray(v)) {
    if (!v.length) throw new Error('accounts 不能为空数组');
    return [...new Set(v.map((x) => String(x || '').trim()).filter(Boolean))];
  }
  const arr = String(v == null ? '' : v).split(',');
  const out = arr.map((x) => String(x || '').trim()).filter(Boolean);
  return out.length ? [...new Set(out)] : ['default'];
}

// 把 spec 展开成按账号/动作/错峰排期的 jobs。
function expandSpec(spec, opts = {}) {
  const s = spec || {};
  const platform = String(opts.platform != null ? opts.platform : (s.platform || '')).trim();
  if (!Object.prototype.hasOwnProperty.call(PLATFORMS, platform)) throw new Error('未知互动平台：' + platform + '（支持：' + Object.keys(PLATFORMS).join(' / ') + '）');
  const url = String(opts.url != null ? opts.url : (s.url || '')).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('url 必须是 http(s) 链接');
  const accounts = toAccounts(opts.accounts != null ? opts.accounts : s.accounts);
  const baseTs = vp.parseWhen(opts.publishAt || s.publish_at || 'now');
  const staggerSec = Number(opts.staggerSeconds ?? s.stagger_seconds ?? (s.stagger_minutes != null ? Number(s.stagger_minutes) * 60 : 0)) || 0;
  const commentSpec = s.comment != null ? s.comment : (s.comments != null ? s.comments : s.text);
  const commentOn = commentSpec === true || typeof commentSpec === 'string' || Array.isArray(commentSpec);
  const likeOn = s.like != null ? !!s.like : !commentOn;
  if (!likeOn && !commentOn) throw new Error('like 和 comment 至少开一个');
  if (likeOn === false && commentSpec === true) throw new Error('comment=true 时必须给 comment/comments/text 文案');
  let pool = [];
  if (commentOn) {
    if (Array.isArray(commentSpec)) pool = commentSpec.map((x) => String(x || '').trim()).filter(Boolean);
    else if (typeof commentSpec === 'string') pool = [commentSpec.trim()].filter(Boolean);
    if (!pool.length) throw new Error('评论任务必须提供评论文案');
  }
  const jobs = [];
  let slot = 0;
  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[i];
    if (account !== 'default') {
      const owned = Object.keys(videoaccounts.platformsForAccount(account));
      if (owned.length && !owned.includes(platform)) continue;
    }
    if (likeOn) {
      const ts = baseTs + Math.round(slot * staggerSec * 1000);
      slot++;
      jobs.push({
        platform, url, account, action: 'like', text: '',
        publish_ts: ts, publish_at: vp.fmtTs(ts),
      });
    }
    if (commentOn) {
      const text = pool[i % pool.length];
      const ts = baseTs + Math.round(slot * staggerSec * 1000);
      slot++;
      jobs.push({
        platform, url, account, action: 'comment', text,
        publish_ts: ts, publish_at: vp.fmtTs(ts),
      });
    }
  }
  return jobs;
}

function addJobs(jobs, { dryRun = false } = {}) {
  const work = () => {
    const q = loadQueue();
    const existing = new Set(q.map((x) => x.key));
    const added = [], skipped = [];
    for (const j of jobs) {
      const key = keyFor(j.platform, j.url, j.account, j.action, j.text || '');
      if (existing.has(key)) { skipped.push({ key, reason: 'duplicate', platform: j.platform, account: j.account, action: j.action }); continue; }
      existing.add(key);
      const id = 'eg-' + key;
      const item = Object.assign({}, j, {
        id, key, status: 'pending', attempts: 0, last_error: '',
        created_at: nowIso(), updated_at: nowIso(), publish_ts: Number(j.publish_ts || Date.now()),
      });
      added.push(item);
      if (!dryRun) q.push(item);
    }
    if (!dryRun && added.length) saveQueue(q);
    return { added, skipped };
  };
  return dryRun ? work() : withQueueLock(work);
}

function loadEngageFlow(platform, action) {
  const conf = PLATFORMS[platform];
  if (!conf) throw new Error('未知互动平台：' + platform);
  const flowId = conf[action];
  if (!flowId) throw new Error('平台不支持动作：' + platform + '.' + action);
  const all = flowsLib.loadFlows(cfg.flowsDir());
  const hit = all.find((f) => f.flow && f.flow.id === flowId);
  if (!hit) throw new Error('找不到互动流程：' + flowId);
  if (hit.errors && hit.errors.length) throw new Error('互动流程校验失败 ' + flowId + '：' + hit.errors.join('; '));
  return hit.flow;
}

function substVars(node, vars) {
  if (typeof node === 'string') return node.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (w, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  if (Array.isArray(node)) return node.map((n) => substVars(n, vars));
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) out[k] = substVars(node[k], vars);
    return out;
  }
  return node;
}

function stepTimeoutMs(step) {
  const v = Number((step && step.verify && step.verify.timeout_ms) || 0);
  const d = Number((step && step.do && step.do.timeout_ms) || 0);
  return Math.max(45000, Math.max(v, d) + 20000);
}

async function executeJob(job, port) {
  const flow = loadEngageFlow(job.platform, job.action);
  const prepared = substVars(flow, { url: job.url, comment: job.text || '' });
  return flowsLib.runFlow(prepared, {
    bridge: {
      connected: () => true,
      exec: (step) => bc.execStep(step, stepTimeoutMs(step), { port }),
    },
  });
}

function acquireLock() {
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    try {
      const age = Date.now() - fs.statSync(file).mtimeMs;
      if (age > 2 * 3600000) fs.unlinkSync(file);
      else return { ok: false, reason: 'locked', age };
    } catch (_) {}
  }
  try {
    const fd = fs.openSync(file, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return { ok: true };
  } catch (_) { return { ok: false, reason: 'locked' }; }
}
function releaseLock() { try { fs.unlinkSync(lockFile()); } catch (_) {} }

function classifyEngage(res) {
  if (res && res.ok) return { status: 'done', error: '' };
  const reason = (res && res.reason) || '';
  const detail = (res && res.detail) || {};
  const err = String((detail && (detail.error || (detail.detail && detail.detail.error))) || (res && res.error) || reason || 'flow failed');
  if (/extension not connected|连不上本地桥|exec timeout/i.test(err)) return { status: 'needs_human', error: err };
  if (/验证码|人机验证|短信|验证墙|手机号码验证|身份验证|获取验证码|操作频繁|账号异常/.test(err)) return { status: 'needs_sms', error: err };
  if (/登录|登入|扫码|sign\s*in|log\s*in/i.test(err)) return { status: 'needs_login', error: err };
  if (/评论提交后未在页面看到内容/.test(err)) {
    return { status: 'needs_human', error: '评论可能已提交但页面未确认，请人工核对后再决定是否重试：' + err };
  }
  if (reason === 'bridge_not_connected') return { status: 'needs_human', error: 'bridge_not_connected' };
  if (reason === 'human_gate') return { status: 'needs_human', error: err };
  return { status: 'failed', error: err };
}

async function tick({ live = false, limit = 0, now = Date.now(), execFlow = null, accountSwitch = null } = {}) {
  const q = loadQueue();
  let due = q.filter((x) => x.status === 'pending' && Number(x.publish_ts) <= now)
    .sort((a, b) => Number(a.publish_ts) - Number(b.publish_ts));
  if (limit > 0) due = due.slice(0, limit);
  if (!due.length) return { ok: true, dry_run: !live, due: [] };
  if (!live) {
    return {
      ok: true, dry_run: true,
      due: due.map((j) => ({ id: j.id, platform: j.platform, account: j.account, action: j.action, publish_at: j.publish_at, url: j.url })),
    };
  }
  const lock = acquireLock();
  if (!lock.ok) return { ok: false, error: '另一个 engage tick 正在运行（锁 ' + lockFile() + '）' };
  const port = vp.bridgePort();
  const results = [];
  try {
    for (const dueJob of due) {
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
        results.push({ id: dueJob.id, platform: dueJob.platform, account: dueJob.account, action: dueJob.action, status: 'skipped', error: '状态已变化' });
        continue;
      }
      const job = started;
      let out;
      try {
        if (typeof execFlow === 'function') {
          out = await execFlow(job, port);
        } else {
          const sw = typeof accountSwitch === 'function' ? await accountSwitch(job.account, port, job.platform) : await vp.applyAccountCookies(job.account, port, job.platform);
          if (!sw || !sw.ok) out = { ok: false, error: (sw && sw.error) || '账号切换失败', _account: true };
          else out = await executeJob(job, port);
        }
      } catch (e) {
        out = { ok: false, error: String((e && e.message) || e) };
      }
      const st = out && out._account ? { status: 'needs_human', error: out.error } : classifyEngage(out);
      let logFile = '';
      try {
        fs.mkdirSync(logsDir(), { recursive: true });
        logFile = path.join(logsDir(), job.id + '-' + job.attempts + '.json');
        writeJsonAtomic(logFile, { job_id: job.id, platform: job.platform, account: job.account, action: job.action, url: job.url, at: nowIso(), result: out });
      } catch (_) {}
      withQueueLock(() => {
        const fresh = loadQueue();
        const j = fresh.find((x) => x.id === job.id);
        if (!j) return;
        j.status = st.status;
        j.last_error = st.error || '';
        j.updated_at = nowIso();
        if (st.status === 'done') j.done_at = nowIso();
        if (logFile) j.log = logFile;
        saveQueue(fresh);
      });
      results.push({ id: job.id, platform: job.platform, account: job.account, action: job.action, status: st.status, error: st.error || '' });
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
    if (!it) throw new Error('找不到互动任务：' + id);
    if (it.status === 'done') throw new Error('状态 done 不可 retry（已完成，禁止重复互动）');
    if (!['failed', 'needs_human', 'needs_login', 'needs_sms', 'cancelled'].includes(it.status)) {
      throw new Error('状态 ' + it.status + ' 不可 retry');
    }
    it.status = 'pending';
    it.publish_ts = Date.now();
    it.publish_at = vp.fmtTs(it.publish_ts);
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
    if (!it) throw new Error('找不到互动任务：' + id);
    if (it.status === 'done') throw new Error('状态 done 不可取消（已完成）');
    if (it.status === 'running') throw new Error('状态 running 不可取消（执行中）');
    it.status = 'cancelled';
    it.updated_at = nowIso();
    saveQueue(q);
    return it;
  });
}

module.exports = {
  PLATFORMS, queueFile, loadQueue, saveQueue, keyFor, expandSpec, addJobs,
  loadEngageFlow, substVars, classifyEngage, executeJob, tick, listQueue, retryJob, cancelJob,
};
