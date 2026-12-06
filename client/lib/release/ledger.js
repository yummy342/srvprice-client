'use strict';

// 发布台账：appDir()/releases.json，原子写 + 幂等键 + 最近 200 条。
// 台账里只放非密钥信息；事件流走 state.appendEvent（按字段名脱敏）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appDir, ensureDir } = require('../config');
const { appendEvent } = require('../state');

const SCHEMA = 'release-ledger/v1';
const MAX_RECORDS = 200;

function ledgerFile() {
  return path.join(appDir(), 'releases.json');
}

function read() {
  try {
    const d = JSON.parse(fs.readFileSync(ledgerFile(), 'utf8'));
    if (d && Array.isArray(d.records)) return d;
  } catch (_) { /* 首次/损坏 */ }
  return { schema_version: SCHEMA, records: [] };
}

function write(doc) {
  ensureDir(appDir());
  const file = ledgerFile();
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function idempotencyKey({ repo, tag, artifactSha256, pkg, version }) {
  const seed = [repo || '', tag || '', artifactSha256 || '', pkg || '', version || ''].join('|');
  return 'rel_' + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

function get(key) {
  return read().records.find((r) => r.key === key) || null;
}

function list(limit = 20) {
  const n = Math.max(1, Math.min(MAX_RECORDS, Number(limit) || 20));
  return read().records.slice(-n).reverse();
}

function summarizeSteps(steps) {
  const out = {};
  for (const [k, v] of Object.entries(steps || {})) out[k] = v && v.state ? v.state : 'unknown';
  return out;
}

function upsert(record) {
  const doc = read();
  const now = new Date().toISOString();
  const i = doc.records.findIndex((r) => r.key === record.key);
  let saved;
  if (i >= 0) {
    saved = Object.assign({}, doc.records[i], record, { updated_at: now });
    doc.records[i] = saved;
  } else {
    saved = Object.assign({ created_at: now, updated_at: now }, record);
    doc.records.push(saved);
  }
  if (doc.records.length > MAX_RECORDS) doc.records = doc.records.slice(-MAX_RECORDS);
  write(doc);
  appendEvent({
    type: 'release',
    key: saved.key,
    repo: saved.repo,
    tag: saved.tag,
    version: saved.version,
    package: saved.package,
    status: saved.status,
    steps: summarizeSteps(saved.steps),
  });
  return saved;
}

function setStep(key, channel, patch) {
  const rec = get(key);
  if (!rec) return null;
  rec.steps = rec.steps || {};
  rec.steps[channel] = Object.assign({}, rec.steps[channel] || {}, patch, {
    updated_at: new Date().toISOString(),
  });
  return upsert(rec);
}

function setStatus(key, status, extra = {}) {
  const rec = get(key);
  if (!rec) return null;
  return upsert(Object.assign(rec, { status }, extra));
}

module.exports = {
  SCHEMA,
  MAX_RECORDS,
  ledgerFile,
  read,
  write,
  idempotencyKey,
  get,
  list,
  upsert,
  setStep,
  setStatus,
};
