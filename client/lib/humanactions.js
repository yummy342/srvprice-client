'use strict';

// 把任务状态归一化成「用户只需要做的那几件事」：登录 / 验证码 / 授权 / 人工发布。
// status --json 与 skill 只依赖这个结构，不解析自由文本。

function textOf(job) {
  const raw = job && job.raw;
  const bits = [];
  if (job && job.note) bits.push(String(job.note));
  if (raw && typeof raw === 'object') {
    if (raw.actionRequired) bits.push(String(raw.actionRequired));
    if (raw.error) bits.push(String(raw.error));
    if (raw.reason) bits.push(String(raw.reason));
    if (raw.human_action && raw.human_action.message) bits.push(String(raw.human_action.message));
  } else if (raw) {
    bits.push(String(raw));
  }
  return bits.join(' | ');
}

function classify(msg) {
  const s = String(msg || '');
  if (/验证码|滑块|人机|安全验证|短信验证|captcha/i.test(s)) return 'captcha';
  if (/403|白名单|未获授权|没有权限|授权|debugger|调试权限|allowlist|forbidden|permission/i.test(s)) return 'authorization';
  if (/未登录|登录|sign\s*in|signin|login/i.test(s)) return 'login';
  if (/封面|cover/i.test(s)) return 'confirm_cover';
  return 'manual_publish';
}

function fromJob(job, platform) {
  if (!job) return null;
  const status = String(job.status || '');
  if (status !== 'needs_human') return null;
  const raw = job.raw && typeof job.raw === 'object' ? job.raw : {};
  const kind = (raw.human_action && raw.human_action.kind) || classify(textOf(job));
  const plat = platform || job.platform || '';
  const action = {
    id: `ha_${job.id || 'unknown'}_${kind}`,
    kind,
    platform: plat,
    account_id: job.account_id || 'default',
    job_id: job.id || null,
    message: (raw.human_action && raw.human_action.message) || job.note || textOf(job) || '需要人工处理',
    url: (raw.human_action && raw.human_action.url) || job.platform_url || (raw.draftUrl || null),
    created_at: job.updated_at || job.created_at || null,
    resume: { command: 'srvprice-client up', auto: true },
  };
  return action;
}

function fromJobs(jobs, platformConfs) {
  const out = [];
  const seen = new Set();
  for (const j of jobs || []) {
    const conf = (platformConfs || {})[j.platform] || {};
    const a = fromJob(j, conf.name || j.platform);
    if (!a) continue;
    if (a.url && !/^https?:/i.test(a.url) && conf.login_url) a.url = conf.login_url;
    if (a.kind === 'login' && conf.login_url) a.url = conf.login_url;
    // 同一平台同一种人工动作只保留一条（多 job 一起卡在同一登录/验证码上）。
    const key = a.kind + '|' + a.platform;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out;
}

module.exports = { classify, fromJob, fromJobs, textOf };
