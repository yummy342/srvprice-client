'use strict';

// 免费额度 canonical 发布：合并 catalog + 领取结果 + 厂商元数据，生成三站共享 JSON。
// 原则：只输出公开元数据；不写 raw evidence/tab_id/key；PII 扫描不过不发布。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const fq = require('./freequota');

const ROOT = path.join(__dirname, '..');
const CATALOG = fq.CATALOG_PATH; // 复用 freequota 的 FREEQUOTA_CATALOG 覆盖点，避免两处漂移
const ALIASES = path.join(ROOT, 'data', 'vendor-alias.json');
const VENDORS = path.join(ROOT, 'data', 'model-vendors.json');
const SNAPSHOT = process.env.FREEQUOTA_SNAPSHOT || path.join(ROOT, 'data', 'model_snapshot.json');

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; }
}

function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex'); }

function loadAliases() {
  const d = readJson(ALIASES, { aliases: {} });
  return d.aliases || {};
}

function canonicalVendor(v, aliases) {
  const k = String(v || '').trim().toLowerCase();
  return aliases[k] || k;
}

function inferFreeType(item) {
  if (item.model_id && /conatus-free/i.test(item.model_id)) return 'promo_free';
  if (item.mode === 'claim') return 'invite_reward';
  if (item.mode === 'inspect') return 'auto_grant';
  if (item.mode === 'free_models') return 'promo_free';
  if (item.mode === 'unsupported') return 'trial';
  return 'unknown';
}

function inferAudience(item) {
  const t = `${item.notes || ''}`;
  if (/仅限个人用户|个人用户/.test(t)) return 'personal';
  if (/企业认证|认证用户|实名/.test(t)) return 'verified';
  return 'unknown';
}

function parseDailyTokens(text) {
  const m = /每日\s*(\d+(?:\.\d+)?)\s*(亿|万|千)?\s*(?:Token|tokens)/i.exec(String(text || ''));
  if (!m) return null;
  const n = Number(m[1]);
  const mul = m[2] === '亿' ? 1e8 : m[2] === '万' ? 1e4 : m[2] === '千' ? 1e3 : 1;
  return Math.round(n * mul);
}

function parseValidity(text) {
  const t = String(text || '');
  const re = /20\d{2}\s*(?:[-/]\s*\d{1,2}\s*[-/]\s*\d{1,2}|年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)/g;
  const iso = [];
  let m;
  while ((m = re.exec(t))) {
    const p = (m[0].match(/\d+/g) || []).map(Number);
    if (p.length >= 3) iso.push(`${p[0]}-${String(p[1]).padStart(2, '0')}-${String(p[2]).padStart(2, '0')}`);
  }
  if (!iso.length) return { starts_at: null, expires_at: null, expires_display: null };
  const last = iso[iso.length - 1];
  // 活动日期按北京时间解释：UTC 当天 23:59 会晚 8 小时
  const toUtc = (d, hms) => new Date(`${d}T${hms}+08:00`).toISOString();
  return {
    starts_at: iso.length > 1 ? toUtc(iso[0], '00:00:00') : null,
    expires_at: toUtc(last, '23:59:59'),
    expires_display: last
  };
}

// 判定某个 claim 结果是否对应这条 catalog 项（vendor/mode/conatus/invite/model 匹配）。
// 抽出来给 latestClaim（决定 claim 状态/evidence）与 latestFreeModelList（决定免费模型清单）复用，避免两套漂移。
function matchClaimResult(item, r, aliases) {
  if (canonicalVendor(r.vendor, aliases) !== canonicalVendor(item.vendor, aliases)) return false;
  // free_models 与 inspect 同厂商会互相覆盖：按 mode 隔离匹配
  let match = item.mode === 'free_models' ? r.mode === 'free_models' : r.mode !== 'free_models';
  if (match && item.model_id && /conatus-free/i.test(item.model_id)) match = /conatus-free/i.test(`${r.url || ''} ${r.label || ''}`);
  else if (match && /promotion\/invite/i.test(item.claim_url || '')) match = /promotion\/invite/i.test(r.url || '');
  else if (match && item.model_id) match = String(r.url || '').includes(item.model_id) || String(r.label || '') === item.label;
  return !!match;
}

function latestClaim(item, runs, aliases) {
  const all = [];
  for (const run of runs || []) {
    for (const r of (run.results || [])) {
      if (matchClaimResult(item, r, aliases)) all.push({ at: run.at || '', r });
    }
  }
  all.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  return all[0] || null;
}

// 最近一次「成功盘点出模型清单」的结果（models 非空的最新 run）。
// ★ 不拿失败/空清单覆盖历史：某次 inspect_failed（models:[]）不该把之前抓到的清单抹掉。
function latestFreeModelList(item, runs, aliases) {
  const all = [];
  for (const run of runs || []) {
    for (const r of (run.results || [])) {
      if (!matchClaimResult(item, r, aliases)) continue;
      if (!Array.isArray(r.models) || !r.models.length) continue;
      all.push({ at: run.at || '', r });
    }
  }
  all.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const best = all[0];
  if (!best) return null;
  const seen = new Set();
  const ids = [];
  for (const m of best.r.models) {
    const id = m && (m.model_id || m.id);
    if (id && !seen.has(id)) { seen.add(id); ids.push(String(id)); }
  }
  return ids.length ? ids : null;
}

function mapClaimStatus(raw) {
  switch (raw) {
    case 'claimed':
    case 'already': return 'claimed';
    case 'ineligible': return 'ineligible';
    case 'inspected':
    case 'models_listed': return 'not_needed';
    case 'inspect_failed': return 'unknown';
    case 'needs_login': return 'needs_login';
    case 'no_rewards':
    case 'claim_button_not_found':
    case 'clicked_unknown':
    case 'not_found': return 'unknown';
    default: return 'unknown';
  }
}

function itemStatus(item, freeType, claimStatus, validity) {
  if (validity.expires_at && Date.parse(validity.expires_at) < Date.now()) return 'expired';
  if (claimStatus === 'ineligible') return 'ineligible';
  if (claimStatus === 'claimed') return 'available';
  if (freeType === 'auto_grant' && claimStatus === 'not_needed') return 'available';
  if (freeType === 'promo_free') return 'available';
  return 'unknown';
}

function pickVendorMeta(id, vendors, aliases) {
  const al = aliases || loadAliases();
  const want = canonicalVendor(id, al);
  for (const v of vendors || []) {
    if (canonicalVendor(v.id, al) === want) return v;
  }
  return null;
}

function build(opts = {}) {
  const aliases = loadAliases();
  const catalog = readJson(opts.catalog || CATALOG, { items: [] });
  const vendors = (readJson(opts.vendors || VENDORS, { vendors: [] }).vendors) || [];
  const runs = Array.isArray(opts.claims) ? opts.claims : readJson(opts.claims || fq.resultPath(), []);
  const snap = readJson(opts.snapshot || SNAPSHOT, null);
  const snapItems = (snap && snap.items) || [];
  const now = new Date().toISOString();
  const items = [];

  for (const raw of catalog.items || []) {
    const vendorKey = canonicalVendor(raw.vendor, aliases);
    const meta = pickVendorMeta(raw.vendor, vendors, aliases);
    const label = raw.label || (meta && meta.label) || vendorKey;
    const freeType = inferFreeType(raw);
    const claim = latestClaim(raw, runs, aliases);
    const claimRaw = claim && claim.r.status ? claim.r.status : 'unknown';
    const claimStatus = mapClaimStatus(claimRaw);
    const validity = parseValidity(raw.notes || '');
    const daily = parseDailyTokens(`${raw.notes || ''} ${claim ? claim.r.evidence || '' : ''}`);
    const quotaTotal = daily;
    const status = itemStatus(raw, freeType, claimStatus, validity);
    const snapHit = snapItems.find((s) => canonicalVendor(s.vendor_key || s.id, aliases) === vendorKey && (!raw.model_id || !s.model_id || s.model_id === raw.model_id));
    const quotaId = `${vendorKey}::${raw.model_id || `scheme:${freeType}:${String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}`}`;
    // free_models：优先最近一次盘点捕获的清单，否则回退 catalog 的 static_models；free_models 模式恒为数组
    let freeModels = null;
    let freeModelsSource = null;
    if (raw.mode === 'free_models') {
      const captured = latestFreeModelList(raw, runs, aliases);
      const staticList = Array.isArray(raw.static_models) ? raw.static_models.map(String).filter(Boolean) : [];
      freeModels = captured && captured.length ? captured : staticList;
      freeModelsSource = captured && captured.length ? 'claim' : (staticList.length ? 'catalog' : 'none');
    }

    items.push({
      quota_id: quotaId,
      vendor_key: vendorKey,
      vendor_display: label,
      model_id: raw.model_id || null,
      base_url: raw.base_url || (meta && (meta.base_url || meta.base_url_template)) || null,
      free_type: freeType,
      mode: raw.mode,
      claim_action: raw.mode,
      claimable: raw.mode === 'claim' || raw.mode === 'inspect',
      claim_url: raw.claim_url || null,
      claim_status: claimStatus,
      status,
      quota: { total: quotaTotal, remaining: null, daily_quota: daily, unit: 'tokens', display: daily ? `每日 ${daily / 1e8 >= 1 ? daily / 1e8 + ' 亿' : daily} Token` : null },
      validity,
      eligibility: { audience: inferAudience(raw), requires_login: raw.mode === 'claim' || !!raw.login_url },
      market_listable: false,
      free_models: raw.mode === 'free_models' ? freeModels : undefined,
      free_model_count: raw.mode === 'free_models' ? freeModels.length : undefined,
      free_models_source: raw.mode === 'free_models' ? freeModelsSource : undefined,
      notes: raw.notes || '',
      evidence: {
        last_checked_at: claim ? claim.at : null,
        source: claim ? 'claim' : 'catalog',
        status_raw: claimRaw,
        digest: claim ? 'sha256:' + sha(claim.r.evidence || '') : null
      },
      updated_at: catalog.updated_at || now,
      _snapshot_seen: !!snapHit
    });
  }

  const stats = { total: items.length, by_status: countBy(items, 'status'), by_free_type: countBy(items, 'free_type') };
  const fmItems = items.filter((x) => x.mode === 'free_models');
  const byVendor = {};
  let fmTotal = 0;
  let fmPopulated = 0;
  for (const x of fmItems) {
    const c = x.free_model_count || 0;
    fmTotal += c;
    if (c > 0) fmPopulated += 1;
    byVendor[x.vendor_key] = (byVendor[x.vendor_key] || 0) + c;
  }
  stats.free_models = { vendors: fmItems.length, total: fmTotal, populated_vendors: fmPopulated, by_vendor: byVendor };

  const doc = {
    schema_version: 'free-quota/v1',
    generated_at: now,
    as_of: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10), // 北京时间日期
    source: { collector: 'srvprice-client', catalog_sha256: sha(JSON.stringify(catalog)), claims_sha256: sha(JSON.stringify(runs)) },
    items,
    stats
  };
  return doc;
}

function countBy(arr, key) {
  const out = {};
  for (const x of arr) out[x[key]] = (out[x[key]] || 0) + 1;
  return out;
}

const PII_PATTERNS = [
  /尾号\d{4}/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  /\b(sk-[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9._-]{10,}|AKID[A-Za-z0-9]{6,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|LTAI[A-Za-z0-9]{12,}|AKLT[A-Za-z0-9]{12,})\b/,
  /Bearer\s+[A-Za-z0-9._-]{8,}/,
  /[?&](?:token|access_token|api_key|apikey|secret|signature|sig)=[^&\s]+/i,
  /\b1[3-9]\d{9}\b/
];

function validate(doc) {
  const errors = [];
  if (!doc || doc.schema_version !== 'free-quota/v1') errors.push('schema_version');
  const ids = new Set();
  for (const it of doc.items || []) {
    for (const k of ['quota_id', 'vendor_key', 'vendor_display', 'free_type', 'status', 'claim_status']) {
      if (!it[k]) errors.push(`${it.quota_id || '?'} 缺 ${k}`);
    }
    if (it.mode === 'free_models') {
      if (!Array.isArray(it.free_models)) errors.push(`${it.quota_id} free_models 非数组`);
      else if (typeof it.free_model_count !== 'number' || it.free_model_count !== it.free_models.length) errors.push(`${it.quota_id} free_model_count 与 free_models 不一致`);
    }
    if (ids.has(it.quota_id)) errors.push(`quota_id 重复：${it.quota_id}`);
    ids.add(it.quota_id);
  }
  const text = JSON.stringify(doc);
  for (const re of PII_PATTERNS) if (re.test(text)) errors.push('PII 命中：' + re);
  return errors;
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function publish(opts = {}) {
  const doc = build(opts);
  const errors = validate(doc);
  if (opts.check) return { ok: errors.length === 0, errors, doc };
  if (errors.length) return { ok: false, errors, doc };
  if (opts.out) {
    atomicWrite(opts.out, JSON.stringify(doc, null, 2) + '\n');
    return { ok: true, out: opts.out, count: doc.items.length, stats: doc.stats };
  }
  return { ok: true, doc };
}

module.exports = { build, validate, publish, parseDailyTokens, parseValidity, inferFreeType, mapClaimStatus };
