'use strict';

// worker 本地的 job 结果标记：用于区分「上一次只是 requeue（没点发布）」和
// 「上一次已经点过发布」，避免瞬态重试后误触发 retry_needs_human 保护。
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

function file() { return path.join(cfg.appDir(), 'job-markers.json'); }

function read() {
  try {
    const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch (_) { return {}; }
}

function set(jobId, outcome, extra = {}) {
  if (!jobId) return null;
  const all = read();
  all[String(jobId)] = Object.assign({ outcome: String(outcome || ''), at: new Date().toISOString() }, extra);
  // 只保留最近 1000 条，避免无限增长
  const keys = Object.keys(all);
  if (keys.length > 1000) {
    keys.sort((a, b) => String(all[a].at || '').localeCompare(String(all[b].at || '')));
    for (const k of keys.slice(0, keys.length - 1000)) delete all[k];
  }
  try {
    cfg.ensureDir(cfg.appDir());
    fs.writeFileSync(file(), JSON.stringify(all, null, 2) + '\n');
  } catch (_) {}
  return all[String(jobId)];
}

function get(jobId) {
  if (!jobId) return null;
  return read()[String(jobId)] || null;
}

module.exports = { file, read, set, get };
