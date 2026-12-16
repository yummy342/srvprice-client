'use strict';

// 发布 workflow 账本：workflows/<run_id>/state.json + steps.jsonl。
// 每个状态转换追加一条记录（脱敏复用 state.redact），供复盘、cron tick 与 resume。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { redact } = require('./state');

function workflowsRoot() {
  return path.join(cfg.appDir(), 'workflows');
}

function runDir(runId) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(runId || ''))) throw new Error('非法 run_id');
  return path.join(workflowsRoot(), String(runId));
}

function stateFile(runId) { return path.join(runDir(runId), 'state.json'); }
function stepsFile(runId) { return path.join(runDir(runId), 'steps.jsonl'); }

function newRunId(now = new Date()) {
  const ts = now.toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = Math.random().toString(16).slice(2, 8);
  return 'wf-' + ts + '-' + rand;
}

function saveState(runId, state) {
  if (!runId) throw new Error('缺 run_id');
  const dir = cfg.ensureDir(runDir(runId));
  const out = Object.assign({}, state, { updated_at: new Date().toISOString() });
  const sf = path.join(dir, 'state.json');
  const tmp = sf + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  fs.renameSync(tmp, sf);
  return out;
}

function loadState(runId) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(runId), 'utf8'));
  } catch (_) {
    return null;
  }
}

function appendStep(runId, entry) {
  cfg.ensureDir(runDir(runId));
  const row = redact(Object.assign({ ts: new Date().toISOString() }, entry));
  fs.appendFileSync(stepsFile(runId), JSON.stringify(row) + '\n');
  return row;
}

function readSteps(runId) {
  try {
    return fs.readFileSync(stepsFile(runId), 'utf8').split('\n')
      .filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

function listRuns({ limit = 50 } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(workflowsRoot()).filter((n) => n.startsWith('wf-')).sort().reverse();
  } catch (_) { return []; }
  const out = [];
  for (const n of names.slice(0, limit)) {
    const st = loadState(n);
    if (st) out.push(st);
  }
  return out;
}

function latestRunId() {
  const runs = listRuns({ limit: 1 });
  return runs.length ? runs[0].run_id : null;
}

// 按 platform 状态 / reason_code 汇总，直接回答“没发的原因”。
function summarize(state) {
  const grouped = {};
  const platforms = {};
  for (const [platform, p] of Object.entries((state && state.platforms) || {})) {
    const code = p.reason_code || p.state || 'unknown';
    grouped[code] = (grouped[code] || 0) + 1;
    platforms[platform] = {
      state: p.state,
      reason_code: p.reason_code || null,
      detail: p.detail || null,
      job_id: p.job_id || null,
      draft_url: p.draft_url || null,
      url: p.url || null,
      http_status: p.http_status != null ? p.http_status : null,
      final_url: p.final_url || null,
      hint: p.hint || null,
      next_retry_at: p.next_retry_at || null,
      attempts: p.attempts || 0,
    };
  }
  return {
    run_id: state && state.run_id,
    status: state && state.status,
    updated_at: state && state.updated_at,
    counts: grouped,
    platforms,
  };
}

module.exports = {
  workflowsRoot, runDir, stateFile, stepsFile, newRunId,
  saveState, loadState, appendStep, readSteps, listRuns, latestRunId, summarize,
};
