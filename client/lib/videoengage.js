'use strict';

/* 视频多账号互赞/互评/回复/评论抓取/同类发现队列（浏览器扩展执行）。
   边界：
   - 复用 lib/videopublish.applyAccountCookies 切换账号 cookie；动作交给 flows/<platform>.engage.<action>.json。
   - 队列文件 engage-queue.json，日志 engage-logs/；默认轮询执行 --limit 1，保持动作间隔。
   - 幂等：同平台+链接+账号+动作+文案+回复目标的 key 已存在则跳过；失败项用 retry 显式重试。
   - 风控：平台页出现验证码/频繁/登录墙时归类 needs_login/needs_sms/needs_human，交人工处理；
     needs_login/needs_sms 同时触发该账号的互动冷却（lib/engagepolicy），不影响其他账号和发布队列。
   - comments / discover 是只读抓取，不入队列、不切换账号（除非显式传 account）。 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');
const userconfig = require('./userconfig');
const bc = require('./bridgeclient');
const flowsLib = require('./flows');
const vp = require('./videopublish');
const videoaccounts = require('./videoaccounts');
const policy = require('./engagepolicy');
const { readJson, writeJsonAtomic } = require('./engageutil');

const PLATFORMS = {
  xiaohongshu: {
    name: '小红书', like: 'xiaohongshu.engage.like', comment: 'xiaohongshu.engage.comment',
    reply: 'xiaohongshu.engage.reply', comments: 'xiaohongshu.engage.comments', discover: 'xiaohongshu.engage.discover',
  },
  douyin: {
    name: '抖音', like: 'douyin.engage.like', comment: 'douyin.engage.comment',
    reply: 'douyin.engage.reply', comments: 'douyin.engage.comments', discover: 'douyin.engage.discover',
  },
  bilibili: {
    name: 'B站', like: 'bilibili.engage.like', comment: 'bilibili.engage.comment',
    reply: 'bilibili.engage.reply', comments: 'bilibili.engage.comments', discover: 'bilibili.engage.discover',
  },
  kuaishou: {
    name: '快手', like: 'kuaishou.engage.like', comment: 'kuaishou.engage.comment',
    reply: 'kuaishou.engage.reply', comments: 'kuaishou.engage.comments', discover: 'kuaishou.engage.discover',
  },
  // 视频号网页端评论入口待实测：未验证前标 manual，不硬造 flow / 选择器。
  'weixin-channels': {
    name: '视频号', like: '', comment: '', reply: '', comments: '', discover: '',
    manual: true, note: '视频号网页端评论入口待实测，当前标记为 manual，仅人工处理',
  },
};

function queueFile() { return path.join(userconfig.home(), 'engage-queue.json'); }
function logsDir() { return path.join(userconfig.home(), 'engage-logs'); }
function lockFile() { return path.join(userconfig.home(), 'engage-tick.lock'); }
function nowIso(ts) { return new Date(ts === undefined ? Date.now() : ts).toISOString(); }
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

function normApproval(v) {
  const a = String(v == null || v === '' ? 'approved' : v).trim().toLowerCase();
  if (!['draft', 'approved', 'rejected'].includes(a)) throw new Error('approval 只能是 draft / approved / rejected');
  return a;
}

// 回复目标：{ type:'comment_id', comment_id } | { type:'keyword', keyword } | { type:'latest' }。
function normalizeReplyTarget(t) {
  if (t == null || t === '' || t === false) return null;
  if (t === true) return { type: 'latest' };
  if (typeof t === 'string') {
    const s = t.trim();
    if (!s) return null;
    if (s === 'latest') return { type: 'latest' };
    return { type: 'comment_id', comment_id: s };
  }
  if (typeof t !== 'object') return null;
  const cid = t.comment_id != null ? t.comment_id : t.commentId;
  if (cid != null && String(cid).trim() !== '') return { type: 'comment_id', comment_id: String(cid).trim() };
  const kw = t.keyword;
  if (kw != null && String(kw).trim() !== '') return { type: 'keyword', keyword: String(kw).trim() };
  const mode = String(t.type || t.mode || '').trim().toLowerCase();
  if (t.latest || mode === 'latest') return { type: 'latest' };
  return null;
}

function replyTargetKey(t) {
  const n = normalizeReplyTarget(t);
  if (!n) return '';
  if (n.type === 'comment_id') return 'id:' + n.comment_id;
  if (n.type === 'keyword') return 'kw:' + n.keyword;
  return 'latest';
}

function keyFor(platform, url, account, action, text, replyTarget) {
  const parts = [platform, url, account, action, (action === 'comment' || action === 'reply') ? String(text || '') : ''];
  if (action === 'reply') parts.push(replyTargetKey(replyTarget) || 'latest');
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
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
  const conf = PLATFORMS[platform];
  if (conf.manual) throw new Error('平台 ' + platform + ' 互动标记为 manual：' + (conf.note || '不支持自动互动'));
  const url = String(opts.url != null ? opts.url : (s.url || '')).trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('url 必须是 http(s) 链接');
  const accounts = toAccounts(opts.accounts != null ? opts.accounts : s.accounts);
  const baseTs = vp.parseWhen(opts.publishAt || s.publish_at || 'now');
  const staggerSec = Number(opts.staggerSeconds ?? s.stagger_seconds ?? (s.stagger_minutes != null ? Number(s.stagger_minutes) * 60 : 0)) || 0;
  const approval = normApproval(opts.approval != null ? opts.approval : s.approval);
  const source = String(opts.source != null ? opts.source : (s.source || 'manual')).trim() || 'manual';

  const replySrc = s.reply && typeof s.reply === 'object' ? s.reply : {};
  let replyTarget = normalizeReplyTarget({
    comment_id: opts.replyCommentId ?? opts.reply_comment_id ?? s.replyCommentId ?? s.reply_comment_id ?? replySrc.comment_id,
    keyword: opts.replyKeyword ?? opts.reply_keyword ?? s.replyKeyword ?? s.reply_keyword ?? replySrc.keyword,
    latest: opts.replyLatest ?? opts.reply_latest ?? s.replyLatest ?? s.reply_latest ?? (replySrc.latest != null ? replySrc.latest : (s.reply === true ? true : undefined)),
    type: replySrc.type || replySrc.mode,
  });
  // spec 里 s.reply 直接写字符串（'latest' / comment id）或 true 也要认，不能静默退化成 like。
  if (!replyTarget && (typeof s.reply === 'string' || s.reply === true)) replyTarget = normalizeReplyTarget(s.reply);
  const replyOn = !!replyTarget;

  const commentSpec = s.comment != null ? s.comment : (s.comments != null ? s.comments : (s.text != null ? s.text : (replyOn ? s.reply_text : undefined)));
  const commentOn = !replyOn && (commentSpec === true || typeof commentSpec === 'string' || Array.isArray(commentSpec));
  const likeOn = s.like != null ? !!s.like : !commentOn && !replyOn;
  if (!likeOn && !commentOn && !replyOn) throw new Error('like / comment / reply 至少开一个');
  if ((commentOn || replyOn) && commentSpec === true) throw new Error((replyOn ? '回复' : '评论') + '=true 时必须给 comment/comments/text 文案');
  let pool = [];
  if (commentOn || replyOn) {
    if (Array.isArray(commentSpec)) pool = commentSpec.map((x) => String(x || '').trim()).filter(Boolean);
    else if (typeof commentSpec === 'string') {
      pool = (commentSpec.includes('||') ? commentSpec.split('||') : [commentSpec])
        .map((x) => x.trim()).filter(Boolean);
    }
    if (!pool.length) throw new Error((replyOn ? '回复' : '评论') + '任务必须提供评论文案');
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
        platform, url, account, action: 'like', text: '', reply_target: null,
        approval, source, publish_ts: ts, publish_at: vp.fmtTs(ts),
      });
    }
    if (commentOn || replyOn) {
      const text = pool[i % pool.length];
      const ts = baseTs + Math.round(slot * staggerSec * 1000);
      slot++;
      jobs.push({
        platform, url, account, action: replyOn ? 'reply' : 'comment', text,
        reply_target: replyOn ? replyTarget : null,
        approval, source, publish_ts: ts, publish_at: vp.fmtTs(ts),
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
      const action = j.action || 'like';
      const key = keyFor(j.platform, j.url, j.account, action, j.text || '', j.reply_target);
      if (existing.has(key)) { skipped.push({ key, reason: 'duplicate', platform: j.platform, account: j.account, action }); continue; }
      existing.add(key);
      const id = 'eg-' + key;
      const item = Object.assign({}, j, {
        action, reply_target: action === 'reply' ? normalizeReplyTarget(j.reply_target) || { type: 'latest' } : null,
        approval: normApproval(j.approval), source: j.source || 'manual',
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

function resolveFlow(platform, action) {
  const conf = PLATFORMS[platform];
  if (!conf) throw new Error('未知互动平台：' + platform);
  const flowId = conf[action];
  if (!flowId) {
    if (conf.manual) throw new Error('平台 ' + platform + ' 互动标记为 manual：' + (conf.note || '不支持自动动作') + '（动作 ' + action + '）');
    throw new Error('平台不支持动作：' + platform + '.' + action);
  }
  const all = flowsLib.loadFlows(cfg.flowsDir());
  const hit = all.find((f) => f.flow && f.flow.id === flowId);
  if (!hit) throw new Error('找不到互动流程：' + flowId);
  if (hit.errors && hit.errors.length) throw new Error('互动流程校验失败 ' + flowId + '：' + hit.errors.join('; '));
  return hit.flow;
}

function loadEngageFlow(platform, action) { return resolveFlow(platform, action); }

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

function jobVars(job) {
  const t = normalizeReplyTarget(job.reply_target) || {};
  return {
    url: job.url,
    comment: job.text || '',
    reply_mode: t.type || '',
    reply_keyword: t.keyword || '',
    reply_comment_id: t.comment_id || '',
    reply_latest: t.type === 'latest' ? '1' : '',
  };
}

function runVarsFlow(platform, action, vars, port) {
  const flow = resolveFlow(platform, action);
  const prepared = substVars(flow, vars);
  return flowsLib.runFlow(prepared, {
    bridge: {
      connected: () => true,
      exec: (step) => bc.execStep(step, stepTimeoutMs(step), { port }),
    },
  });
}

async function executeJob(job, port) {
  return runVarsFlow(job.platform, job.action, jobVars(job), port);
}

// 只读抓取公共流程（comments / discover 共用）：可选切账号 → 跑 flow → 取最后一步 detail 的列表。
async function runReadFlow(action, { platform, vars, listKey, limit = 0, account = '', port = null } = {}) {
  const p = port || vp.bridgePort();
  if (account) {
    const sw = await vp.applyAccountCookies(account, p, platform);
    if (!sw || !sw.ok) return { ok: false, error: (sw && sw.error) || '账号切换失败' };
  }
  const flow = resolveFlow(platform, action);
  const res = await runVarsFlow(platform, action, vars, p);
  const last = res && res.results && res.results.length ? res.results[res.results.length - 1] : null;
  const detail = (last && last.detail) || {};
  let items = detail[listKey] || detail.items || [];
  if (!Array.isArray(items)) items = [];
  if (limit > 0) items = items.slice(0, limit);
  return { ok: !!(res && res.ok), items, detail, flow: flow.id, result: res && res.ok ? undefined : res };
}

// 只读：抓取指定视频页评论列表（按 flow 的 engage_scrape_comments 返回结构）。
async function scrapeComments({ platform, url, limit = 0, account = '', port = null } = {}) {
  if (!url || !/^https?:\/\//i.test(String(url))) throw new Error('comments 需要 http(s) url');
  return runReadFlow('comments', {
    platform, limit, account, port, listKey: 'comments',
    vars: { url: String(url), limit: limit > 0 ? String(limit) : '', account: account || 'current' },
  });
}

// 只读：平台搜索页抓同类视频卡片。
async function discoverVideos({ platform, searchUrl, query = '', hashtag = '', limit = 0, account = '', port = null } = {}) {
  return runReadFlow('discover', {
    platform, limit, account, port, listKey: 'videos',
    vars: { search_url: String(searchUrl || ''), query: String(query || ''), hashtag: String(hashtag || ''), limit: limit > 0 ? String(limit) : '' },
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
      due: due.map((j) => ({ id: j.id, platform: j.platform, account: j.account, action: j.action, reply_target: j.reply_target || undefined, approval: j.approval, publish_at: j.publish_at, url: j.url })),
    };
  }
  const lock = acquireLock();
  if (!lock.ok) return { ok: false, error: '另一个 engage tick 正在运行（锁 ' + lockFile() + '）' };
  const port = vp.bridgePort();
  const results = [];
  try {
    for (const dueJob of due) {
      const picked = withQueueLock(() => {
        const fresh = loadQueue();
        const j = fresh.find((x) => x.id === dueJob.id);
        if (!j || j.status !== 'pending') return { skip: '状态已变化' };
        const decision = policy.check(j, fresh, { now });
        if (!decision.ok) {
          policy.logDecision(j, decision);
          return { blocked: decision };
        }
        j.status = 'running';
        j.attempts = Number(j.attempts || 0) + 1;
        j.last_attempt_ts = now;
        j.updated_at = nowIso(now);
        saveQueue(fresh);
        return { job: j };
      });
      if (picked.blocked) {
        const d = picked.blocked;
        results.push({ id: dueJob.id, platform: dueJob.platform, account: dueJob.account, action: dueJob.action, status: 'skipped', code: d.code, error: 'policy:' + d.code + '：' + d.reason });
        continue;
      }
      if (!picked.job) {
        results.push({ id: dueJob.id, platform: dueJob.platform, account: dueJob.account, action: dueJob.action, status: 'skipped', error: picked.skip || '状态已变化' });
        continue;
      }
      const job = picked.job;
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
      if (st.status === 'needs_sms' || st.status === 'needs_login') {
        try { policy.recordCooldown(job.account, st.status, { now }); } catch (_) {}
      }
      let logFile = '';
      try {
        fs.mkdirSync(logsDir(), { recursive: true });
        logFile = path.join(logsDir(), job.id + '-' + job.attempts + '.json');
        writeJsonAtomic(logFile, { job_id: job.id, platform: job.platform, account: job.account, action: job.action, reply_target: job.reply_target || undefined, url: job.url, at: nowIso(now), result: out });
      } catch (_) {}
      withQueueLock(() => {
        const fresh = loadQueue();
        const j = fresh.find((x) => x.id === job.id);
        if (!j) return;
        j.status = st.status;
        j.last_error = st.error || '';
        j.updated_at = nowIso(now);
        if (st.status === 'done') j.done_at = nowIso(now);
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
  return q.sort((a, b) => Number(a.publish_ts || 0) - Number(b.publish_ts || 0))
    .map((x) => Object.assign({}, x, { action: x.action || 'like' }));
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
  normalizeReplyTarget, replyTargetKey, normApproval, jobVars,
  loadEngageFlow, resolveFlow, substVars, classifyEngage, executeJob, tick, listQueue, retryJob, cancelJob,
  scrapeComments, discoverVideos,
};
