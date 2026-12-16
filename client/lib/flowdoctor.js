'use strict';

// flow doctor：对真实草稿跑一遍发布 flow，成功才允许 draft → active。
//
// 为什么需要：17 个平台的 DOM 差异只能靠实证；把「没验证过的 flow」标成 active
// 会让 worker 自动点错按钮。doctor 是唯一的启用闸门。

const fs = require('fs');
const path = require('path');
const formats = require('./formats');
const flowhealth = require('./flowhealth');
const userconfig = require('./userconfig');
const bc = require('./bridgeclient');
const { runFlow } = require('./flows');
const { makeWaitHuman } = require('./humangate');
const { subst } = require('./mcpworker');
const publisher = require('./publisher');
const secrets = require('./secrets');

function packageFlowsDir() { return path.join(__dirname, '..', 'flows'); }
function userFlowsDir() {
  const conf = userconfig.load();
  return (conf.flows && conf.flows.dir) || path.join(userconfig.home(), 'flows');
}

function flowFile(dir, platform) {
  return path.join(dir, platform + '.publish.json');
}

function readFlow(dir, platform) {
  try { return JSON.parse(fs.readFileSync(flowFile(dir, platform), 'utf8')); } catch (_) { return null; }
}

async function latestDraftUrl(platform) {
  const conf = userconfig.load();
  const session = secrets.getPublisherSession();
  if (!session) return { error: 'login_required' };
  let rows = [];
  try {
    const r = await publisher.listJobs(session.base_url || conf.publisher.base_url, session.token, { limit: 200 });
    rows = Array.isArray(r) ? r : (r.jobs || []);
  } catch (e) {
    return { error: 'list_jobs_failed: ' + e.message };
  }
  const hit = rows
    .filter((j) => j.platform === platform && (j.status === 'drafted' || j.status === 'needs_human' || j.status === 'published'))
    .sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')))[0];
  if (!hit) return { error: 'no_draft' };
  const raw = hit.raw && typeof hit.raw === 'object' ? hit.raw : {};
  return {
    job: { id: hit.id, status: hit.status },
    draftUrl: raw.publishedUrl || raw.draftUrl || hit.url || '',
  };
}

function bridgePort() {
  const rt = userconfig.runtime();
  return rt.bridge_port || require('./config').defaultPort();
}

async function bridgeAlive() {
  const r = await bc.postJson('/probe', {}, 5000, { port: bridgePort() }).catch(() => null);
  return !!(r && r.ok !== false);
}

async function doctor({ platform, draftUrl, live = false, promote = false, keepTabs = false, publishWaitMs = 60000 } = {}) {
  if (!platform) throw new Error('缺 --platform');
  const conf = formats.platformConf(platform);
  if (!conf) throw new Error('未知平台：' + platform + '（见 data/publish-matrix.json）');
  const uDir = userFlowsDir();
  const pDir = packageFlowsDir();
  let dir = fs.existsSync(flowFile(uDir, platform)) ? uDir : pDir;
  let flow = readFlow(dir, platform);
  if (!flow) return { ok: false, platform, error: 'no_flow', expected: flowFile(dir, platform) };

  if (!draftUrl) {
    const d = await latestDraftUrl(platform);
    if (d.error) return { ok: false, platform, error: d.error };
    draftUrl = d.draftUrl;
    if (!draftUrl) return { ok: false, platform, error: 'draft_url_missing', job: d.job };
  }
  if (!live) {
    return {
      ok: true, platform, live: false, flow: { id: flow.id, version: flow.version, status: flow.status, steps: flow.steps.length },
      draft_url: draftUrl,
      hint: '加 --live 才会真实执行；成功后再加 --promote',
    };
  }

  if (!(await bridgeAlive())) {
    return { ok: false, platform, live: true, error: 'bridge_not_connected', draft_url: draftUrl };
  }
  const replaced = subst(flow, {
    url: draftUrl, title: '', cover: '', cover_url: '',
    category: '', tag: '', tags: '',
  });
  const exec = (step, timeoutMs) => bc.execStep(step, timeoutMs || 60000, { port: bridgePort() });
  const waitHuman = makeWaitHuman(exec);
  const res = await runFlow(replaced, {
    bridge: { connected: () => true, exec, waitHuman },
    waitHuman,
    onEvent: () => {},
  });
  if (!res || !res.ok) {
    // 失败也要记账，否则 flow_health 永远看不到 live 验证结果。
    try {
      flowhealth.failure(flow.id || (platform + '.publish'), flow.version || 1, {
        reason: (res && res.reason) || 'live_failed',
        stoppedAt: res && res.stoppedAt,
      });
    } catch (_) {}
    return {
      ok: false, platform, live: true, draft_url: draftUrl,
      reason: res && res.reason, stopped_at: res && res.stoppedAt,
      detail: res && res.detail, results: res && res.results,
    };
  }
  // 等待公网 URL
  let url = '';
  const re = conf.article_url_re ? new RegExp(conf.article_url_re) : null;
  const deadline = Date.now() + publishWaitMs;
  while (Date.now() < deadline) {
    const r = await exec({ step_id: 'report', do: { action: 'report' }, verify: { text: '' }, fail_when: {} }, 15000)
      .catch(() => null);
    const u = (r && r.detail && r.detail.url) || '';
    if (u && re && re.test(u)) { url = u; break; }
    await new Promise((x) => setTimeout(x, 2000));
  }
  const ok = !!url;
  try {
    if (ok) flowhealth.success(flow.id || (platform + '.publish'), flow.version || 1);
    else flowhealth.failure(flow.id || (platform + '.publish'), flow.version || 1,
      { reason: 'no_public_url' });
  } catch (_) {}
  let promoted = null;
  if (ok && promote) {
    fs.mkdirSync(uDir, { recursive: true });
    const out = Object.assign({}, flow, {
      status: 'active',
      promoted_at: new Date().toISOString(),
      validated_url: url,
    });
    fs.writeFileSync(flowFile(uDir, platform), JSON.stringify(out, null, 2) + '\n');
    promoted = flowFile(uDir, platform);
  }
  return {
    ok, platform, live: true, draft_url: draftUrl, url: url || null,
    keep_tabs: keepTabs, promoted, results: res.results,
  };
}

// 对所有有 publish flow 的平台做 dry 检查（加 --live 才会真实跑草稿）。
async function doctorAll({ platforms = [], live = false, promote = false, publishWaitMs = 60000 } = {}) {
  const matrix = formats.matrix().platforms || {};
  let ids = Object.keys(matrix).filter((p) => (matrix[p] && matrix[p].flow));
  if (platforms && platforms.length) ids = platforms.filter((p) => ids.includes(p));
  const results = [];
  for (const platform of ids) {
    let r;
    try { r = await doctor({ platform, live, promote, publishWaitMs }); }
    catch (e) { r = { ok: false, platform, error: e.message }; }
    results.push(r);
  }
  return {
    ok: results.every((r) => r.ok),
    live: !!live,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

// 手工把已验证（有 validated_url）的 flow 提升为 active；未验证拒绝。
function promote(platform) {
  const conf = formats.platformConf(platform);
  if (!conf) return { ok: false, platform, error: 'unknown_platform' };
  const uDir = userFlowsDir();
  const pDir = packageFlowsDir();
  const dir = fs.existsSync(flowFile(uDir, platform)) ? uDir : pDir;
  const flow = readFlow(dir, platform);
  if (!flow) return { ok: false, platform, error: 'no_flow' };
  if (flow.status === 'active') {
    return { ok: true, platform, status: 'active', already: true, file: flowFile(dir, platform), validated_url: flow.validated_url || null };
  }
  if (!flow.validated_url) {
    return {
      ok: false, platform, error: 'not_validated',
      hint: '先在真实草稿上跑 srvprice-client flow doctor --platform ' + platform + ' --live --promote',
    };
  }
  fs.mkdirSync(uDir, { recursive: true });
  const out = Object.assign({}, flow, {
    status: 'active',
    promoted_at: new Date().toISOString(),
    validated_url: flow.validated_url,
  });
  fs.writeFileSync(flowFile(uDir, platform), JSON.stringify(out, null, 2) + '\n');
  return { ok: true, platform, status: 'active', already: false, file: flowFile(uDir, platform), validated_url: flow.validated_url };
}

module.exports = { doctor, doctorAll, promote, latestDraftUrl, readFlow, userFlowsDir, packageFlowsDir };
