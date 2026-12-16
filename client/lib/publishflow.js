'use strict';

// 固定发布 workflow：确定性状态机 + 每一步落盘。
// 所有外部动作通过 deps 注入（submit/pollJobs/verifyUrl/getAuth/getFlow），
// 状态转换只依据结构化结果与 platform policy，不调用 LLM。
//
// 平台状态：
//   pending -> preflight -> submitted -> verified
//   preflight 阻塞分支：needs_login / needs_cover / needs_tags / needs_human(flow_not_active|no_flow)
//   submit 后分支：verified / needs_click_publish / needs_sms / needs_login / needs_human / retry_wait / failed
// 运行状态（state.status）：waiting / done / needs_human / failed

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { policyFor } = require('./publishpolicy');
const ledger = require('./publishledger');

const STATES = {
  PENDING: 'pending',
  PREFLIGHT: 'preflight',
  READY: 'ready',
  SUBMITTED: 'submitted',
  VERIFIED: 'verified',
  NEEDS_LOGIN: 'needs_login',
  NEEDS_SMS: 'needs_sms',
  NEEDS_CLICK_PUBLISH: 'needs_click_publish',
  NEEDS_COVER: 'needs_cover',
  NEEDS_TAGS: 'needs_tags',
  NEEDS_HUMAN: 'needs_human',
  RETRY_WAIT: 'retry_wait',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
};

const SUCCESS = new Set([STATES.VERIFIED]);
const WAITING = new Set([STATES.PENDING, STATES.PREFLIGHT, STATES.READY, STATES.SUBMITTED, STATES.RETRY_WAIT]);
const BLOCKED = new Set([
  STATES.NEEDS_LOGIN, STATES.NEEDS_SMS, STATES.NEEDS_CLICK_PUBLISH,
  STATES.NEEDS_COVER, STATES.NEEDS_TAGS, STATES.NEEDS_HUMAN,
]);
const RESUMABLE = new Set([
  STATES.NEEDS_LOGIN, STATES.NEEDS_SMS, STATES.NEEDS_CLICK_PUBLISH,
  STATES.NEEDS_COVER, STATES.NEEDS_TAGS, STATES.NEEDS_HUMAN, STATES.RETRY_WAIT,
]);

const TRANSIENT_RE = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|超时|网络|暂时不可用|publisher 不可达/i;

function computeRunStatus(platforms) {
  const list = Object.values(platforms || {}).map((p) => p.state);
  if (!list.length) return 'failed';
  if (list.every((s) => SUCCESS.has(s))) return 'done';
  if (list.some((s) => BLOCKED.has(s))) return 'needs_human';
  if (list.some((s) => WAITING.has(s))) return 'waiting';
  if (list.some((s) => s === STATES.FAILED)) return 'failed';
  return 'failed';
}

function firstLineTitle(md) {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(String(md || ''));
  return m ? m[1].slice(0, 120) : '';
}

function hashText(s) {
  return crypto.createHash('sha256').update(String(s || '')).digest('hex');
}

function normalizeVerifyResult(v) {
  if (v === true) return { ok: true, http_status: 200, final_url: '' };
  if (v && typeof v === 'object') {
    return { ok: !!v.ok, http_status: v.http_status != null ? v.http_status : (v.status != null ? v.status : null), final_url: v.final_url || v.url || '' };
  }
  return { ok: false, http_status: null, final_url: '' };
}

function mapJobState(job, policy, publishRequested) {
  const status = String(job.status || '');
  const note = String(job.note || job.last_error || '');
  let raw = job.raw;
  if (!raw && typeof job.result_raw === 'string' && job.result_raw.trim()) {
    try { raw = JSON.parse(job.result_raw); } catch (_) { raw = null; }
  }
  const rawUrl = raw && (raw.publishedUrl || (raw.mcp && raw.mcp.articleUrl) || raw.draftUrl || '');
  const noteUrl = (String(note).match(/https?:\/\/[^\s，；（）()\u4e00-\u9fff]+/) || [])[0] || '';
  const url = rawUrl || job.url || job.draft_url || noteUrl || '';
  const draftUrl = (raw && raw.draftUrl) || job.draft_url || ((job.raw && job.raw.draftUrl) || '') || ((status === 'drafted' || status === 'needs_human') ? url : '');
  const editorUrl = (raw && (raw.editor_url || (raw.human_action && raw.human_action.editor_url))) || job.editor_url || '';
  const base = { job_id: job.id || null, draft_url: draftUrl || null, url: status === 'published' ? (url || null) : null, detail: note || null, editor_url: editorUrl || null };
  if (status === 'published') {
    if (!url) return Object.assign(base, { state: STATES.NEEDS_HUMAN, reason_code: 'publish_url_missing' });
    return Object.assign(base, { state: STATES.SUBMITTED, reason_code: null, _verify: url });
  }
  if (status === 'drafted') {
    if (/retry_needs_human/.test(note)) return Object.assign(base, { state: STATES.NEEDS_HUMAN, reason_code: 'retry_needs_human' });
    let code = 'draft_created';
    if (/flow_not_active/.test(note)) code = 'flow_not_active';
    else if (/draft_only/.test(note)) code = 'draft_only';
    return Object.assign(base, { state: STATES.NEEDS_CLICK_PUBLISH, reason_code: code });
  }
  if (status === 'needs_human') {
    if (/短信|sms/i.test(note)) return Object.assign(base, { state: STATES.NEEDS_SMS, reason_code: 'sms_verify' });
    if (/未登录|请先登录|请登录|login/i.test(note)) return Object.assign(base, { state: STATES.NEEDS_LOGIN, reason_code: 'login_required' });
    return Object.assign(base, { state: STATES.NEEDS_HUMAN, reason_code: job.reason_code || 'needs_human' });
  }
  if (status === 'failed') {
    if (job.retryable === true || TRANSIENT_RE.test(note)) {
      return Object.assign(base, { state: STATES.RETRY_WAIT, reason_code: 'transient_error' });
    }
    let code = (raw && raw.reason_code) || 'platform_failed';
    if (/封面/.test(note)) code = 'cover_required';
    else if (/标签/.test(note)) code = 'tags_required';
    else if (/被拒绝的文章|审核未通过/.test(note)) code = 'rejected_pending';
    else if (/未登录|登录/.test(note)) code = 'not_logged_in';
    else if (/人机验证|验证码/.test(note)) code = 'captcha_required';
    return Object.assign(base, { state: STATES.FAILED, reason_code: code });
  }
  if (status === 'cancelled') return Object.assign(base, { state: STATES.CANCELLED, reason_code: 'cancelled' });
  // queued / claimed / running / null -> 仍在外部队列
  return Object.assign(base, { state: STATES.SUBMITTED, reason_code: 'external_pending' });
}

function isHumanBlocked(code) {
  return !!code && !/transient|external_pending/.test(code);
}

function makeDeps(deps) {
  const d = Object.assign({}, deps);
  d.now = d.now || (() => new Date().toISOString());
  d.maxAttempts = d.maxAttempts || 3;
  d.retryDelayMs = d.retryDelayMs != null ? d.retryDelayMs : 60000;
  d.ledger = d.ledger || ledger;
  return d;
}

function record(state, platform, to, extra, action, d) {
  const p = state.platforms[platform];
  const from = p.state;
  Object.assign(p, extra || {}, { state: to });
  if (!from || from !== to || extra) {
    d.ledger.appendStep(state.run_id, Object.assign({
      platform, from, to, action: action || 'transition',
      reason_code: p.reason_code || null, job_id: p.job_id || null,
      draft_url: p.draft_url || null, http_status: p.http_status != null ? p.http_status : null,
      attempts: p.attempts || 0,
    }, extra && extra.detail ? { detail: String(extra.detail).slice(0, 300) } : {}));
  }
  return p;
}

function humanActionsFor(state) {
  const out = [];
  for (const [platform, p] of Object.entries(state.platforms)) {
    if (!BLOCKED.has(p.state)) continue;
    const policy = policyFor(platform, { publish: state.inputs.publish });
    out.push({
      platform,
      kind: p.state === STATES.NEEDS_LOGIN ? 'login' : 'human_gate',
      reason_code: p.reason_code || p.state,
      message: p.detail || p.reason_code || p.state,
      url: p.state === STATES.NEEDS_LOGIN
        ? (policy.login_url || '')
        : (p.draft_url || p.editor_url || (p.detail && /^https?:\/\//.test(p.detail) ? (String(p.detail).match(/https?:\/\/[^\s，；（）()\u4e00-\u9fff]+/) || [])[0] : '') || p.url || policy.login_url || ''),
      draft_url: p.draft_url || null,
      editor_url: p.editor_url || null,
      hint: p.hint || null,
    });
  }
  return out;
}

function envelope(state) {
  return {
    ok: state.status === 'done',
    status: state.status,
    run_id: state.run_id,
    state_file: state.inputs && state.inputs.dry_run ? null : ledger.stateFile(state.run_id),
    steps_file: state.inputs && state.inputs.dry_run ? null : ledger.stepsFile(state.run_id),
    dry_run: !!(state.inputs && state.inputs.dry_run),
    summary: ledger.summarize(state),
    platforms: ledger.summarize(state).platforms,
    warnings: state.warnings || [],
    human_actions: humanActionsFor(state),
  };
}

async function preflightPlatform(state, platform, d) {
  const policy = policyFor(platform, { publish: state.inputs.publish, draftOnly: !state.inputs.publish });
  record(state, platform, STATES.PREFLIGHT, { reason_code: null, detail: null }, 'preflight', d);
  // 1) 登录态：来自 platform-state 缓存 / probe
  let auth;
  try {
    auth = d.getAuth ? await d.getAuth(platform) : { logged_in: null, reason: 'not_probed' };
  } catch (e) {
    auth = { logged_in: null, reason: 'infra_error', detail: e.message };
  }
  if (!auth || auth.error === 'infra_error' || auth.reason === 'infra_error') {
    record(state, platform, STATES.RETRY_WAIT, { reason_code: 'infra_error', detail: auth && (auth.detail || auth.message) || 'auth probe failed' }, 'auth_probe', d);
    return;
  }
  if (auth.logged_in !== true) {
    record(state, platform, STATES.NEEDS_LOGIN, {
      reason_code: 'login_required',
      detail: auth.detail || auth.message || '登录态未验证，先运行 srvprice-client platforms probe',
      hint: 'srvprice-client platforms probe',
    }, 'auth_check', d);
    return;
  }
  // 2) 平台前置条件（封面/标签/分类）：不硬拦截，记警告交给 extension/平台判断；
  //    缺项时仍提交，由平台返回真实原因码（cover_required 等）或成功建草稿。
  state.warnings = state.warnings || [];
  if (policy.requires_cover && !state.inputs.cover_url) {
    state.warnings.push(platform + ': cover_missing（扩展/平台判断是否接受无封面）');
  }
  if (policy.requires_tags && !(state.inputs.tags || []).length) {
    state.warnings.push(platform + ': tags_missing');
  }
  if (policy.requires_category && !state.inputs.category) {
    state.warnings.push(platform + ': category_missing');
  }
  // 3) 发布模式下 flow 未 active 不再 preflight 拦截：worker 会建草稿并打开页面，
  //    终态映射为 needs_click_publish；自动发布只对 flow active 且 policy 允许的平台发生。
  record(state, platform, STATES.READY, { reason_code: null, detail: null }, 'preflight_ok', d);
}

async function applyJob(state, platform, job, d) {
  const policy = policyFor(platform, { publish: state.inputs.publish, draftOnly: !state.inputs.publish });
  const mapped = mapJobState(job, policy, state.inputs.publish);
  const verifyUrl = mapped._verify;
  delete mapped._verify;
  if (verifyUrl) {
    let vr;
    try {
      vr = normalizeVerifyResult(d.verifyUrl ? await d.verifyUrl(verifyUrl, state.inputs.title) : { ok: false, http_status: null, detail: 'no_verify_adapter' });
    } catch (_) { vr = { ok: false, http_status: null, final_url: '' }; }
    if (vr.ok) {
      record(state, platform, STATES.VERIFIED, Object.assign(mapped, {
        state: STATES.VERIFIED, reason_code: null, url: verifyUrl, http_status: vr.http_status, final_url: vr.final_url || verifyUrl,
      }), 'verify', d);
      return;
    }
    record(state, platform, STATES.NEEDS_HUMAN, Object.assign(mapped, {
      state: STATES.NEEDS_HUMAN, reason_code: 'verify_failed', url: verifyUrl, http_status: vr.http_status,
      detail: '已发布但公网 URL 校验失败：' + verifyUrl,
    }), 'verify', d);
    return;
  }
  if (mapped.state === STATES.RETRY_WAIT) {
    const p = state.platforms[platform];
    const attempts = Number((p && p.attempts) || 0) + 1;
    if (attempts >= d.maxAttempts) {
      record(state, platform, STATES.FAILED, Object.assign(mapped, { state: STATES.FAILED, attempts, reason_code: 'retry_exhausted' }), 'retry', d);
      return;
    }
    const nextRetry = new Date(Date.now() + d.retryDelayMs).toISOString();
    record(state, platform, STATES.RETRY_WAIT, Object.assign(mapped, { state: STATES.RETRY_WAIT, attempts, next_retry_at: nextRetry }), 'submit_result', d);
    return;
  }
  const extra = Object.assign({}, mapped);
  if (mapped.state !== STATES.NEEDS_CLICK_PUBLISH) extra.next_retry_at = null;
  record(state, platform, mapped.state, extra, 'submit_result', d);
}

async function executePending(state, d) {
  const platforms = state.inputs.platforms;
  // 1) preflight：按固定顺序逐平台判定
  for (const platform of platforms) {
    const p = state.platforms[platform];
    if (p.state === STATES.PENDING) await preflightPlatform(state, platform, d);
  }
  if (state.inputs.dry_run) {
    d.ledger.saveState(state.run_id, state);
    state.status = computeRunStatus(state.platforms);
    return state;
  }
  // 2) submit：只提交 preflight 通过的平台，一次批量入队
  const ready = platforms.filter((p) => state.platforms[p].state === STATES.READY);
  if (ready.length) {
    let res;
    try {
      res = d.submit ? await d.submit({
        platforms: ready.slice(),
        file: state.inputs.file,
        title: state.inputs.title,
        body_md: state.inputs.body_md,
        content_hash: state.inputs.content_hash,
        cover_url: state.inputs.cover_url,
        tags: state.inputs.tags,
        category: state.inputs.category,
        account_id: state.inputs.account_id,
        publish: !!state.inputs.publish,
        draft_only: !state.inputs.publish,
      }) : { ok: false, error: 'no_submit_adapter' };
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    if (!res || typeof res !== 'object') res = { ok: false, error: 'submit 返回非对象' };
    if (res.article_id) state.article_id = res.article_id;
    const jobs = Array.isArray(res.jobs) ? res.jobs : [];
    const byPlatform = {};
    for (const j of jobs) if (j && j.platform) byPlatform[j.platform] = j;
    const submitError = res.error || (res.human_actions && res.human_actions.length ? 'human_actions' : '');
    for (const platform of ready) {
      const p = state.platforms[platform];
      const job = byPlatform[platform];
      if (job) {
        await applyJob(state, platform, job, d);
      } else if (submitError && TRANSIENT_RE.test(String(submitError))) {
        const attempts = Number(p.attempts || 0) + 1;
        if (attempts >= d.maxAttempts) {
          record(state, platform, STATES.FAILED, { reason_code: 'retry_exhausted', attempts, detail: String(submitError).slice(0, 200) }, 'submit_error', d);
        } else {
          record(state, platform, STATES.RETRY_WAIT, { reason_code: 'transient_error', attempts, detail: String(submitError).slice(0, 200), next_retry_at: new Date(Date.now() + d.retryDelayMs).toISOString() }, 'submit_error', d);
        }
      } else if (Array.isArray(res.human_actions) && res.human_actions.length) {
        const ha = res.human_actions.find((a) => a && (!a.platform || a.platform === platform)) || res.human_actions[0] || {};
        const code = ha.reason_code || ha.kind || 'human_action_required';
        const st = /sms|短信/i.test(code) ? STATES.NEEDS_SMS : (/login/i.test(code) ? STATES.NEEDS_LOGIN : STATES.NEEDS_HUMAN);
        record(state, platform, st, { reason_code: code, detail: String(ha.message || res.error || '需人工处理').slice(0, 200) }, 'submit_human_action', d);
      } else {
        record(state, platform, STATES.FAILED, { reason_code: res.error === 'login_required' ? 'publisher_login_required' : 'submit_failed', detail: String(submitError || '未返回该平台 job').slice(0, 200) }, 'submit_error', d);
      }
    }
  }
  state.status = computeRunStatus(state.platforms);
  d.ledger.saveState(state.run_id, state);
  return state;
}

function prepareInputs(opts, state) {
  const inp = state ? state.inputs : {};
  const file = opts.file != null ? String(opts.file) : (inp.file || '');
  let body = opts.body_md != null ? String(opts.body_md) : (inp.body_md || '');
  if (!body && file) {
    try { body = fs.readFileSync(file, 'utf8'); } catch (_) { body = ''; }
  }
  const title = opts.title || inp.title || firstLineTitle(body);
  const platforms = (opts.platforms != null
    ? (Array.isArray(opts.platforms) ? opts.platforms : String(opts.platforms).split(','))
    : (inp.platforms || [])).map((s) => String(s).trim()).filter(Boolean);
  return {
    file,
    title,
    body_md: body,
    content_hash: opts.content_hash || inp.content_hash || (body ? hashText(body) : ''),
    platforms: [...new Set(platforms)],
    account_id: opts.account_id || inp.account_id || 'default',
    publish: opts.publish != null ? !!opts.publish : !!inp.publish,
    cover_url: opts.cover_url != null ? String(opts.cover_url) : (inp.cover_url || ''),
    tags: Array.isArray(opts.tags) ? opts.tags : (opts.tags ? String(opts.tags).split(',') : (inp.tags || [])),
    category: opts.category != null ? String(opts.category) : (inp.category || ''),
    wait_timeout: opts.wait_timeout != null ? Number(opts.wait_timeout) : (inp.wait_timeout || 420),
    dry_run: opts.dryRun != null ? !!opts.dryRun : (opts['dry-run'] != null ? !!opts['dry-run'] : !!inp.dry_run),
  };
}

function newState(inputs, d) {
  const runId = ledger.newRunId(new Date(d.now()));
  const platforms = {};
  for (const p of inputs.platforms) {
    platforms[p] = { state: STATES.PENDING, reason_code: null, attempts: 0, job_id: null, draft_url: null, url: null, detail: null };
  }
  return {
    run_id: runId,
    pipeline: 'publish.workflow',
    version: 1,
    status: 'waiting',
    article_id: null,
    created_at: d.now(),
    inputs,
    warnings: [],
    platforms,
  };
}

async function run(opts = {}, rawDeps = {}) {
  const d = makeDeps(rawDeps);
  const inputs = prepareInputs(opts);
  if (!inputs.platforms.length) throw new Error('缺 platforms');
  if (inputs.dry_run) {
    d.ledger = { appendStep() {}, saveState() {}, loadState() { return null; }, listRuns() { return []; } };
  }
  const state = newState(inputs, d);
  if (!inputs.dry_run) d.ledger.saveState(state.run_id, state);
  d.ledger.appendStep(state.run_id, {
    platform: '*', from: null, to: 'preflight', action: 'run_start',
    dry_run: !!inputs.dry_run, platforms: inputs.platforms, account_id: inputs.account_id, publish: inputs.publish,
  });
  await executePending(state, d);
  return envelope(state);
}

async function resume(runId, opts = {}, rawDeps = {}) {
  const d = makeDeps(rawDeps);
  const state = d.ledger.loadState(runId);
  if (!state) throw new Error('run 不存在：' + runId);
  if (state.status === 'done') return Object.assign(envelope(state), { idempotent: true });
  // 审批门：resume 不能把草稿模式 run 升级为自动发布（必须新开 run 并明确 publish）
  if (opts.publish === true && !state.inputs.publish) {
    throw new Error('拒绝：resume 不能把草稿模式 run 升级为自动发布；请新建 workflow run 并明确 --publish');
  }

  // 1) 先拉回外部 job 最新状态（如果适配器提供）
  const jobIds = Object.values(state.platforms).map((p) => p.job_id).filter(Boolean);
  if (d.pollJobs && jobIds.length) {
    let jobs = [];
    try { jobs = await d.pollJobs(jobIds, state) || []; } catch (_) { jobs = []; }
    const map = {};
    for (const j of jobs) if (j && j.id) map[j.id] = j;
    for (const [platform, p] of Object.entries(state.platforms)) {
      const job = p.job_id && map[p.job_id];
      if (!job) continue;
      if (p.state === STATES.SUBMITTED || p.state === STATES.NEEDS_HUMAN || p.state === STATES.NEEDS_SMS || p.state === STATES.NEEDS_LOGIN) {
        if (job.status !== 'queued' && job.status !== 'claimed' && job.status !== 'running') {
          await applyJob(state, platform, job, d);
        }
      }
    }
  }
  // 2) 重置待重试平台，重新走 preflight→submit；verified 平台永不再提交
  let changed = false;
  for (const [platform, p] of Object.entries(state.platforms)) {
    if (SUCCESS.has(p.state)) continue;
    if (p.state === STATES.CANCELLED) continue;
    // 已有 job 的待人工平台（needs_sms/needs_click_publish/needs_human 等）不重新 submit，避免重复草稿/帖子；
    // 只有无 job 的前置阻塞（如 needs_login）或明确可重试的 retry_wait 才重置为 pending。
    const hasJob = !!p.job_id;
    let due = false;
    if (p.state === STATES.RETRY_WAIT) {
      due = opts.force === true || !p.next_retry_at || Date.parse(p.next_retry_at) <= Date.parse(d.now());
    } else if (RESUMABLE.has(p.state)) {
      due = !hasJob || p.reason_code === 'infra_error' || opts.force === true;
    }
    if (p.state === STATES.FAILED && opts.force !== true) continue;
    if (due) {
      p.state = STATES.PENDING;
      p.reason_code = null;
      p.next_retry_at = null;
      changed = true;
    }
  }
  if (opts.publish === false) state.inputs.publish = false;
  d.ledger.appendStep(runId, { platform: '*', from: state.status, to: 'resume', action: 'resume', changed });
  if (changed) {
    await executePending(state, d);
  } else {
    state.status = computeRunStatus(state.platforms);
    d.ledger.saveState(runId, state);
  }
  return envelope(state);
}

async function tick(opts = {}, rawDeps = {}) {
  const d = makeDeps(rawDeps);
  const runs = d.ledger.listRuns({ limit: opts.limit || 50 });
  const checked = [];
  for (const loaded of runs) {
    const needs = loaded.status === 'waiting'
      || Object.values(loaded.platforms || {}).some((p) => p.state === STATES.SUBMITTED || p.state === STATES.RETRY_WAIT);
    if (!needs) continue;
    const jobIds = Object.values(loaded.platforms || {}).map((p) => p.job_id).filter(Boolean);
    let state = loaded;
    if (d.pollJobs && jobIds.length) {
      let jobs = [];
      try { jobs = await d.pollJobs(jobIds, state) || []; } catch (_) { jobs = []; }
      const map = {};
      for (const j of jobs) if (j && j.id) map[j.id] = j;
      for (const [platform, p] of Object.entries(state.platforms)) {
        if (p.state !== STATES.SUBMITTED) continue;
        const job = p.job_id && map[p.job_id];
        if (job && job.status !== 'queued' && job.status !== 'claimed' && job.status !== 'running') {
          d.ledger.appendStep(state.run_id, { platform, from: p.state, to: 'poll', action: 'tick_poll', detail: job.status });
          await applyJob(loaded, platform, job, d);
        }
      }
    }
    // retry_wait 到期且未超次数 → 重新走 preflight/submit
    let retryDue = false;
    for (const [platform, p] of Object.entries(loaded.platforms)) {
      if (p.state !== STATES.RETRY_WAIT) continue;
      const due = !p.next_retry_at || Date.parse(p.next_retry_at) <= Date.parse(d.now());
      if (due && Number(p.attempts || 0) < d.maxAttempts) { p.state = STATES.PENDING; p.reason_code = null; retryDue = true; }
    }
    if (retryDue && !opts.pollOnly) {
      await executePending(loaded, d);
    } else {
      loaded.status = computeRunStatus(loaded.platforms);
      d.ledger.saveState(loaded.run_id, loaded);
    }
    checked.push({ run_id: loaded.run_id, status: loaded.status });
  }
  return { ok: true, checked: checked.length, runs: checked };
}

module.exports = {
  STATES, computeRunStatus, mapJobState, preflightPlatform, applyJob,
  run, resume, tick, newState, prepareInputs, envelope,
  _internal: { firstLineTitle, hashText, normalizeVerifyResult, TRANSIENT_RE },
};
