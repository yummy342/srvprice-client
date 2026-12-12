'use strict';

// 免费资源总览：接入 MCP 后给用户的一份「能领什么额度 / 有什么免费模型」说明。
// 数据来源：canonical（appDir/free-quotas.canonical.json；不存在时回退 data/free-quotas.json）
// 额度总量是「平台公开规则」的口径（如 65 模型 × 100 万），不是当前账号剩余量。
// ⚠️ xunfei：zhao 已决定不做，此处排除。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const CATALOG = path.join(__dirname, '..', 'data', 'free-quotas.json');
const CANON = path.join(cfg.appDir(), 'free-quotas.canonical.json');

const EXCLUDED = new Set(['xunfei']);

// 平台公开额度口径（一次性 total / 每日 daily）。没有数字的只给说明。
const QUOTA_META = {
  tokenhub: { total_tokens: 65000000, display: '65 个模型 × 100 万 = 6500 万 Tokens（每模型限领一次，活动至 2026-12-31）' },
  qianfan: { total_tokens: 17000000, display: '17 个模型 × 100 万 = 1700 万 Tokens（90 天有效）' },
  qiniu: { daily_tokens: 100000000, label: '七牛 Conatus Free', display: '每日 1 亿 Tokens（至 2026-12-31）' },
  bailian: { display: '新用户免费额度（额度以控制台为准）' },
  ark: { display: '新用户免费推理额度（额度以控制台为准）' },
  modelverse: { total_tokens: 500000, display: '注册赠送约 50 万 Tokens + 生图体验（以控制台为准）' },
  mistral: { display: 'Free 模式：按限速免费调用' },
  cohere: { display: 'Free trial key：限速免费调用' },
  silicon: { display: '免费模型清单（每实名新用户另有 ¥16 代金券）' }
};

const STATUS_LABEL = { available: '可用', expired: '已过期', ineligible: '不适用', unknown: '待确认', paused: '暂停' };

function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1e8) return (n / 1e8).toFixed(2).replace(/\.?0+$/, '') + ' 亿';
  if (n >= 1e4) return (n / 1e4).toFixed(0) + ' 万';
  return String(n);
}

function pickStatus(items) {
  const st = items.map((x) => x.status);
  if (st.includes('available')) return 'available';
  if (st.includes('expired')) return 'expired';
  if (st.includes('ineligible')) return 'ineligible';
  return st[0] || 'unknown';
}

function buildSummary(args) {
  const items = (args && args.items) || [];
  const byVendor = {};
  for (const it of items) {
    const v = it.vendor_key || it.vendor;
    if (!v) continue;
    (byVendor[v] = byVendor[v] || []).push(it);
  }

  const quota = [];
  let totalTokens = 0;
  let expiredTokens = 0;
  let dailyTokens = 0;
  for (const vendor of Object.keys(QUOTA_META)) {
    if (EXCLUDED.has(vendor)) continue;
    const meta = QUOTA_META[vendor];
    const rows = byVendor[vendor] || [];
    const status = pickStatus(rows);
    const label = meta.label || (rows[0] && rows[0].vendor_display) || vendor;
    if (meta.total_tokens) {
      if (status === 'expired') expiredTokens += meta.total_tokens;
      else totalTokens += meta.total_tokens;
    }
    if (meta.daily_tokens) dailyTokens += meta.daily_tokens;
    quota.push({
      vendor: vendor, label: label, status: status, status_label: STATUS_LABEL[status] || status,
      total_tokens: meta.total_tokens || null, daily_tokens: meta.daily_tokens || null,
      display: meta.display
    });
  }

  const freeModels = [];
  let modelTotal = 0;
  let modelAvailable = 0;
  for (const it of items) {
    if (it.mode !== 'free_models') continue;
    const v = it.vendor_key || it.vendor;
    if (!v || EXCLUDED.has(v)) continue;
    const count = Array.isArray(it.free_models) ? it.free_models.length : 0;
    if (!count) continue;
    freeModels.push({ vendor: v, label: it.vendor_display || v, count: count,
                      status: it.status, status_label: STATUS_LABEL[it.status] || it.status });
    modelTotal += count;
    if (it.status === 'available') modelAvailable += count;
  }
  freeModels.sort((a, b) => b.count - a.count);

  const lines = [];
  lines.push('srvprice 已接入。以下是通过 srvprice 可领取 / 已可用的免费资源（额度口径为平台公开规则，不等于当前账号剩余量）：');
  lines.push('');
  lines.push('【免费额度】');
  for (const q of quota) {
    lines.push(`- ${q.label}：${q.display}（${q.status_label}）`);
  }
  const totalBits = [];
  if (totalTokens) totalBits.push(`当前可用的一次性 Token 额度约 ${fmtTokens(totalTokens)}`);
  if (expiredTokens) totalBits.push(`另有已过期 ${fmtTokens(expiredTokens)}（不计入）`);
  if (dailyTokens) totalBits.push(`每日额度 ${fmtTokens(dailyTokens)}/日`);
  lines.push('');
  lines.push(totalBits.length ? totalBits.join('；') + '。' : '部分平台额度以控制台为准。');
  lines.push('');
  lines.push(`【免费模型】当前可用 ${modelAvailable} 个`
    + (modelTotal > modelAvailable ? `（另有 ${modelTotal - modelAvailable} 个已过期/下线，不计入）` : ''));
  for (const m of freeModels.filter((x) => x.status === 'available')) {
    lines.push(`- ${m.label}：${m.count} 个`);
  }
  const dead = freeModels.filter((x) => x.status !== 'available');
  if (dead.length) {
    lines.push(`已过期/下线（不计入）：${dead.map((m) => `${m.label} ${m.count} 个（${m.status_label}）`).join('、')}`);
  }
  lines.push('');
  lines.push('说明：领取/实名/验证码由用户本人完成；免费额度与免费模型以平台当期规则为准，过期或渠道下线会标注。');

  return {
    generated_from: args && args.source || 'canonical',
    quota: { rows: quota, total_tokens: totalTokens || null, expired_tokens: expiredTokens || null, daily_tokens: dailyTokens || null },
    free_models: { rows: freeModels, total: modelTotal, available: modelAvailable },
    text: lines.join('\n')
  };
}

function loadItems() {
  try {
    const j = JSON.parse(fs.readFileSync(CANON, 'utf8'));
    if (j && Array.isArray(j.items)) return { items: j.items, source: 'canonical' };
  } catch (_) { /* fallthrough */ }
  try {
    const j = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
    return { items: (j.items || []).map((x) => ({
      vendor_key: x.vendor, vendor_display: x.label, mode: x.mode, status: 'unknown',
      free_models: (x.static_models || []).map((m) => ({ model_id: m }))
    })), source: 'catalog' };
  } catch (_) { return { items: [], source: 'none' }; }
}

function loadSummary() {
  const l = loadItems();
  return buildSummary({ items: l.items, source: l.source });
}

module.exports = { buildSummary, loadSummary, fmtTokens, QUOTA_META, EXCLUDED };
