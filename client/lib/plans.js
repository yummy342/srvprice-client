'use strict';

// 两个「指定模型省钱」能力：
//   findForModel(model)  —— 指定模型 → 找节省方案（免费额度 / 订阅套餐 / 返利 / 按量价目）
//   tokenPlans(opts)     —— 选 Token Plan：按平台/模型列出可订阅的套餐与入口
// 数据：线上 https://www.srvprice.com/api/model-snapshot（进程内缓存）+ 本地
//       data/model-vendors.json、data/platform-capabilities.json（离线回退）。

const https = require('https');
const fs = require('fs');
const path = require('path');

const SNAPSHOT_URL = process.env.SRVPRICE_MODEL_SNAPSHOT || 'https://www.srvprice.com/api/model-snapshot';
const MARKET_URL = (process.env.SRVPRICE_MARKET_URL || 'https://tokenexchage.com') + '/api/gateway/usage/listings';
const VENDORS = require('../data/model-vendors.json');
const CAPS = require('../data/platform-capabilities.json');
// 价格快照（随包发布；缺文件视为安装损坏，不静默降级到旧 schema）。
const SAVINGS = require('../data/savings-snapshot.json');

// snapshot vendor_key → tokenexchage 市场 platform slug
const MARKET_PLATFORM = {
  bailian: 'aliyun', 'aliyun-bailian': 'aliyun', aliyun: 'aliyun',
  ark: 'bytedance', volcengine: 'bytedance', 'volcengine-ark': 'bytedance',
  tokenhub: 'tencent', tencent: 'tencent', 'tencent-tokenhub': 'tencent',
  qianfan: 'baidu', moonshot: 'kimi', kimi: 'kimi',
  modelverse: 'astraflow', astraflow: 'astraflow'
};

let _snap = { at: 0, items: null };

function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (_) { return resolve(null); }
    if (u.protocol !== 'https:') return resolve(null);
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'srvprice-client/plans' }, timeout: timeoutMs || 10000 },
      (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
      });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function fallbackSnapshot() {
  const vendors = (VENDORS.vendors || []).map((v) => ({
    vendor: v.label, vendor_key: v.id, channel: v.group,
    models: (v.model_examples || []).map((name) => ({ name: name, scene: [], status: '在列' })),
    free_tier: null, free_tier_note: null, quota: null, expiry: null,
    price_source_url: v.pricing_url || null, rebate: null, plan_steps: v.plan_steps || null,
    _local: true
  }));
  return vendors;
}

async function loadSnapshot() {
  const now = Date.now();
  if (process.env.SRVPRICE_PLANS_OFFLINE === '1') return { items: fallbackSnapshot(), source: 'local(offline)' };
  if (_snap.items && now - _snap.at < 10 * 60 * 1000) return { items: _snap.items, source: 'memory' };
  const j = await httpsGetJson(SNAPSHOT_URL, 10000);
  if (j && Array.isArray(j.items) && j.items.length) {
    _snap = { at: now, items: j.items };
    return { items: j.items, source: 'network' };
  }
  return { items: fallbackSnapshot(), source: 'local' };
}

function capsFor(vendorKey) {
  const list = CAPS.platforms || [];
  return list.find((p) => p.id === vendorKey) || null;
}

function vendorAlias(vendorKey) {
  // snapshot/本地数据的 vendor_key 与 capabilities 的 id 对齐（已知别名）。
  const map = {
    bailian: 'ali', 'aliyun-bailian': 'ali', aliyun: 'ali',
    ark: 'huoshan', volcengine: 'huoshan', 'volcengine-ark': 'huoshan',
    tokenhub: 'hunyuan', tencent: 'hunyuan', 'tencent-hunyuan': 'hunyuan',
    qianfan: 'baidu',
    moonshot: 'kimi', kimi: 'kimi',
    astraflow: 'astraflaw', modelverse: 'astraflaw'
  };
  return map[vendorKey] || vendorKey;
}

async function marketListings() {
  if (process.env.SRVPRICE_PLANS_OFFLINE === '1') return { ok: false, error: 'offline', rows: [] };
  const j = await httpsGetJson(MARKET_URL, 8000);
  if (!j) return { ok: false, error: 'market unreachable', rows: [] };
  const data = j.data !== undefined ? j.data : j;
  if (!Array.isArray(data)) return { ok: false, error: 'bad market payload', rows: [] };
  return { ok: true, rows: data };
}

function normModel(s) {
  // 模型名归一化：忽略大小写、空格、连字符、点等（"DeepSeek V4.1 Flash" == "deepseek-v4.1-flash"）。
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function marketFor(rows, vendorKey, model) {
  const ql = normModel(model);
  const want = new Set([String(vendorKey || '').toLowerCase(), vendorAlias(vendorKey).toLowerCase(), String(MARKET_PLATFORM[vendorKey] || '').toLowerCase()].filter(Boolean));
  return (rows || []).filter((r) => {
    const p = String(r.platform || '').toLowerCase();
    if (!want.has(p)) return false;
    if (r.enabled === 0 || r.enabled === false) return false;
    if (r.model) return normModel(r.model).includes(ql);
    return true; // 平台级 listing（model=null）也适用
  }).sort((a, b) => (Number(a.price_per_1m) || 1e9) - (Number(b.price_per_1m) || 1e9)).slice(0, 5);
}

function priceHint(steps) {
  const s = String(steps || '');
  const m = s.match(/(?:¥|￥|\$)\s?\d[\d,.]*(?:\s*\/\s*(?:席\/月|月|季|年|天))?/);
  return m ? m[0] : null;
}

function planRow(cap) {
  const pl = (cap && cap.plans) || {};
  if (!pl || (pl.status === 'none' && !pl.url)) return null;
  return {
    platform: cap.id, label: cap.label || cap.id,
    status: pl.status || 'unknown', url: pl.url || null,
    summary: pl.steps || (pl.note || null), price_hint: priceHint(pl.steps)
  };
}

const SAVINGS_KEY = {
  bailian: 'bailian', 'aliyun-bailian': 'bailian', aliyun: 'bailian',
  ark: 'ark', huoshan: 'ark', volcengine: 'ark',
  tokenhub: 'tokenhub', tencent: 'tokenhub', 'tencent-tokenhub': 'tokenhub',
  qianfan: 'qianfan', baidu: 'qianfan', moonshot: 'kimi', kimi: 'kimi',
  modelverse: 'modelverse', astraflow: 'modelverse'
};

function savingsFor(vendorKey) {
  const key = SAVINGS_KEY[vendorKey] || vendorKey;
  const v = (SAVINGS.vendors || {})[key] || {};
  return {
    resource_packs: v.resource_packs || [],
    savings_plans: v.savings_plans || [],
    token_plans: v.token_plans || [],
    as_of: SAVINGS.as_of || null
  };
}

function fmtPack(p) {
  const bits = [];
  if (p.price_cny != null) bits.push('¥' + p.price_cny);
  if (p.tokens) bits.push(fmtTokens(p.tokens) + ' Tokens');
  if (p.validity) bits.push(p.validity);
  return p.name + (bits.length ? '：' + bits.join('，') : '');
}

function fmtSavings(p) {
  const bits = [];
  if (p.discount) bits.push(p.discount);
  if (p.min_commit_cny_per_month != null) bits.push('¥' + p.min_commit_cny_per_month + '/月起');
  if (Array.isArray(p.terms_months)) bits.push(p.terms_months.join('/') + ' 个月');
  if (p.note) bits.push(p.note);
  return p.name + (bits.length ? '：' + bits.join('；') : '');
}

function fmtTokenPlan(p) {
  const bits = [];
  if (p.price_cny_per_month != null) bits.push('¥' + p.price_cny_per_month + '/月');
  else if (p.price_usd_per_month != null) bits.push('$' + p.price_usd_per_month + '/月');
  else if (p.min_price_cny_per_month != null) bits.push('¥' + p.min_price_cny_per_month + '/月起');
  if (p.price_cny_per_million_tokens != null) bits.push('¥' + p.price_cny_per_million_tokens + '/百万 Tokens');
  if (p.promo_price_cny != null) bits.push('活动 ¥' + p.promo_price_cny);
  if (p.credits != null) bits.push(String(p.credits) + (typeof p.credits === 'number' ? ' 积分' : ''));
  if (p.tokens) bits.push(p.tokens);
  if (p.quota) bits.push(p.quota);
  if (p.afp) bits.push(p.afp + ' AFP');
  if (p.annual_cny) bits.push('年付 ¥' + p.annual_cny);
  return p.name + (bits.length ? '：' + bits.join('；') : '');
}

const { fmtTokens } = require('./fmt');

// 模型 → 平台补充表（快照漏挂的平台）：用于在 model-snapshot 缺项时仍能列出资源。
function hostsFor(q) {
  const H = SAVINGS.model_hosts || {};
  const qn = normModel(q);
  if (!qn) return {};
  for (const key of Object.keys(H)) {
    const kn = normModel(key);
    if (kn === qn || (kn && qn.includes(kn)) || (kn && kn.includes(qn))) return H[key] || {};
  }
  return {};
}

function describeMatch(item, modelName, marketRows) {
  const cap = capsFor(vendorAlias(item.vendor_key));
  const sv = savingsFor(item.vendor_key);
  const plan = planRow(cap);
  const out = {
    vendor: item.vendor, vendor_key: item.vendor_key, model: modelName,
    model_status: null, scenes: [], channel: item.channel || null,
    free_tier: item.free_tier || null, free_quota: item.quota || null, free_expiry: item.expiry || null,
    plan: plan, plan_steps: item.plan_steps || (cap && cap.plans && cap.plans.steps) || null,
    rebate: item.rebate || null, price_source_url: item.price_source_url || null,
    resource_packs: sv.resource_packs.filter((p) => {
      if (!Array.isArray(p.applies_to) || !p.applies_to.length) return true;
      const qn = normModel(modelName);
      return p.applies_to.some((m) => qn.includes(normModel(m)));
    }),
    savings_plans: sv.savings_plans,
    token_plans: sv.token_plans,
    savings_as_of: sv.as_of,
    market: marketFor(marketRows, item.vendor_key, modelName),
    savings: []
  };
  const m = (item.models || []).find((x) => String(x.name || '').toLowerCase() === String(modelName).toLowerCase());
  if (m) { out.model_status = m.status || null; out.scenes = m.scene || []; }
  if (out.free_tier) out.savings.push({ type: 'free_tier', note: out.free_tier + (out.free_expiry ? '（' + out.free_expiry + '）' : '') });
  if (plan) out.savings.push({ type: 'subscription_plan', note: plan.summary || '可订阅套餐', url: plan.url });
  if (out.rebate && out.rebate.plan) out.savings.push({ type: 'rebate', note: out.rebate.plan + (out.rebate.type ? '（' + out.rebate.type + '）' : '') });
  return out;
}

// 指定模型 → 节省方案
async function findForModel(model, opts) {
  opts = opts || {};
  const q = String(model || '').trim();
  if (!q) return { ok: false, error: '缺少 model（模型名，如 qwen4-max）', matches: [] };
  const snap = await loadSnapshot();
  const mk = await marketListings();
  const ql = q.toLowerCase();
  const qn = normModel(q);
  const matches = [];
  const suggestions = new Set();
  for (const item of snap.items) {
    const models = item.models || [];
    let hit = models.find((x) => normModel(x.name) === qn);
    if (!hit) hit = models.find((x) => qn && normModel(x.name).includes(qn));
    if (!hit && (String(item.vendor || '').toLowerCase().includes(ql) || String(item.vendor_key || '').toLowerCase().includes(ql))) {
      hit = models.find((x) => x.status !== '已下线') || models[0] || { name: q, scene: [], status: null };
    }
    models.forEach((x) => { if (String(x.name || '').length <= 40) suggestions.add(x.name); });
    if (hit) matches.push(describeMatch(item, hit.name || q, mk.rows));
  }
  // 快照缺项时，用 model_hosts 补充已知承载平台（如 DeepSeek V4.1 Flash 的火山/百炼/ModelVerse）。
  const hostMap = hostsFor(q);
  const seen = new Set(matches.map((m) => vendorAlias(m.vendor_key)));
  for (const [vk, meta] of Object.entries(hostMap)) {
    if (seen.has(vendorAlias(vk))) continue;
    const item = {
      vendor: meta.label || vk, vendor_key: vk, channel: meta.channel || null,
      models: [{ name: q, scene: [], status: '在列' }],
      free_tier: meta.free_tier || null, free_tier_note: null, quota: null, expiry: null,
      price_source_url: meta.price_source_url || null, rebate: null, plan_steps: meta.note || null
    };
    matches.push(describeMatch(item, q, mk.rows));
    seen.add(vendorAlias(vk));
  }
  const lines = [];
  if (!matches.length) {
    const near = Array.from(suggestions).filter((x) => x.toLowerCase().includes(ql.slice(0, 4))).slice(0, 15);
    lines.push(`没有直接匹配到模型「${q}」。`);
    if (near.length) lines.push('相近模型：' + near.join('、'));
    lines.push('可换完整模型名，或先查平台套餐：plan token。');
    return { ok: false, error: 'model not found', source: snap.source, matches: [], suggestions: near, text: lines.join('\n') };
  }
  const asOf = (matches[0] && matches[0].savings_as_of) || SAVINGS.as_of || '—';
  lines.push(`模型「${q}」的省钱方案（价格快照 ${asOf}；额度数据源：${snap.source}）：`);
  for (const m of matches) {
    lines.push('');
    lines.push(`■ ${m.vendor}（${m.vendor_key}${m.channel ? '，' + m.channel : ''}）`);
    if (m.model_status) lines.push(`- 模型状态：${m.model_status}${m.scenes && m.scenes.length ? '，场景：' + m.scenes.join('/') : ''}`);
    lines.push(`1) 免费额度：${m.free_tier ? m.free_tier + (m.free_quota ? '；' + m.free_quota : '') + (m.free_expiry ? '；有效期 ' + m.free_expiry : '') : '无 / 以控制台为准'}`);
    if (m.resource_packs.length) {
      lines.push('2) 资源包：');
      m.resource_packs.slice(0, 4).forEach((p) => lines.push('   - ' + fmtPack(p)));
      if (m.resource_packs.length > 4) lines.push(`   - …共 ${m.resource_packs.length} 档`);
    } else lines.push('2) 资源包：暂无公开定价资源包');
    if (m.savings_plans.length) {
      lines.push('3) 节省计划：');
      m.savings_plans.forEach((p) => lines.push('   - ' + fmtSavings(p)));
    } else lines.push('3) 节省计划：暂无公开节省计划');
    if (m.market && m.market.length) {
      lines.push(`4) tokenexchage 其他卖家：${m.market.length} 条在售`);
      for (const r of m.market.slice(0, 3)) {
        const q = r.listing_quota_type === 'free' ? '，免费额度' : '';
        const exp = r.expires_at ? '，至 ' + String(r.expires_at).slice(0, 10) : '';
        const modelTxt = String(r.model || '平台级').replace(/[\r\n\t]/g, ' ').slice(0, 80);
        const priceNum = Number(r.price_per_1m);
        const priceTxt = Number.isFinite(priceNum) ? String(priceNum) : '?';
        lines.push(`   - ${modelTxt}：价 ${priceTxt}/1M${q}${exp}`);
      }
    } else {
      lines.push('4) tokenexchage 其他卖家：暂无该平台在售' + (mk.ok ? '' : '（市场不可达）'));
    }
    if (m.token_plans && m.token_plans.length) {
      lines.push('5) Token Plan（价格快照）：');
      m.token_plans.slice(0, 5).forEach((p) => lines.push('   - ' + fmtTokenPlan(p)));
      if (m.token_plans.length > 5) lines.push(`   - …共 ${m.token_plans.length} 档`);
    } else if (m.plan) {
      lines.push(`5) Token Plan：${m.plan.summary || '可订阅'}${m.plan.price_hint ? '；参考价 ' + m.plan.price_hint : ''}${m.plan.url ? '；入口 ' + m.plan.url : ''}`);
    } else if (m.plan_steps) {
      lines.push(`5) Token Plan：${m.plan_steps}`);
    } else lines.push('5) Token Plan：暂无订阅套餐');
    if (m.rebate && m.rebate.plan) lines.push(`- 返利：${m.rebate.plan}${m.rebate.type ? '（' + m.rebate.type + '）' : ''}`);
    if (m.price_source_url) lines.push(`- 按量价目：${m.price_source_url}`);
    lines.push('- 建议：先用免费额度；有预付需求再看资源包/节省计划；固定用量可对比 Token Plan；也可看 tokenexchage 其他卖家在售。');
  }
  return { ok: true, model: q, source: snap.source, matches: matches, text: lines.join('\n') };
}

// 平台 id（capabilities）→ 价格快照 vendor key
const SNAPSHOT_KEY = {
  ali: 'bailian', huoshan: 'ark', baidu: 'qianfan', hunyuan: 'tokenhub',
  xunfei: 'xunfei', qiniu: 'qiniu', zhipu: 'zhipu', minimax: 'minimax',
  novita: 'novita', mistral: 'mistral', agnes: 'agnes', silicon: 'silicon'
};

function snapshotPlans(platformId) {
  const key = SNAPSHOT_KEY[platformId] || platformId;
  const v = (SAVINGS.vendors || {})[key] || {};
  return v.token_plans || [];
}

// 选 Token Plan：按平台/模型列出
async function tokenPlans(opts) {
  opts = opts || {};
  const platform = String(opts.platform || '').trim();
  let rows = (CAPS.platforms || []).map(planRow).filter(Boolean);
  rows = rows.map((r) => {
    const tp = snapshotPlans(r.platform);
    if (!tp.length) return Object.assign({}, r, { plans: [], plan_count: 0 });
    return Object.assign({}, r, {
      plans: tp, plan_count: tp.length, price_hint: fmtTokenPlan(tp[0])
    });
  });
  let modelVendors = null;
  if (opts.model) {
    const snap = await loadSnapshot();
    const ql = normModel(opts.model);
    modelVendors = new Set();
    for (const item of snap.items) {
      if ((item.models || []).some((x) => ql && normModel(x.name).includes(ql))) {
        modelVendors.add(vendorAlias(item.vendor_key));
        modelVendors.add(item.vendor_key);
      }
    }
    if (!modelVendors.size) {
      return { ok: true, count: 0, rows: [], text: `没有匹配到模型「${opts.model}」的套餐；可用 plan token 查看全部平台套餐。` };
    }
    rows = rows.filter((r) => modelVendors.has(r.platform) || modelVendors.has(vendorAlias(r.platform)));
  }
  if (platform) {
    const pl = platform.toLowerCase();
    const alias = vendorAlias(platform).toLowerCase();
    rows = rows.filter((r) => {
      const pid = String(r.platform).toLowerCase();
      return pid === pl || pid === alias || String(r.label).toLowerCase().includes(pl);
    });
  }
  rows.sort((a, b) => (a.price_hint ? 0 : 1) - (b.price_hint ? 0 : 1) || a.label.localeCompare(b.label));
  const lines = [`可选的 Token Plan / 订阅套餐（价格快照 ${SAVINGS.as_of || '—'}；入口需用户本人点击，登录/付款为人工门）：`];
  if (!rows.length) lines.push('没有匹配的套餐。可用 plan token 看全部，或换平台/模型。');
  for (const r of rows) {
    if (r.plans && r.plans.length) {
      lines.push(`- ${r.label}（${r.plans.length} 档${r.url ? '；入口 ' + r.url : ''}）：`);
      r.plans.slice(0, 6).forEach((p) => lines.push('   - ' + fmtTokenPlan(p)));
      if (r.plans.length > 6) lines.push(`   - …共 ${r.plans.length} 档`);
    } else {
      lines.push(`- ${r.label}${r.price_hint ? '：' + r.price_hint : ''}${r.summary ? '；' + r.summary : ''}${r.url ? '；入口 ' + r.url : ''}`);
    }
  }
  return { ok: true, count: rows.length, rows: rows, text: lines.join('\n') };
}

/* ─────────────────────────────────────────────────────────────
   最优组合 / 最优选择（2026-12-20）：
   给「模型 + 月用量 tokens」→ 用价格快照（资源包 / Token Plan / 节省计划）+ 免费额度 + tokenexchage 市场在售
   算出「覆盖这么多用量怎么买最便宜」：免费额度先抵，候选按覆盖用量的总成本升序，给出最优选择与组合。
   口径：资源包=块状一次性；Token Plan=月度额度；市场挂牌=积分/百万 tokens（1 元=100 积分）。
   ★ 只做算术与建议；登录 / 付款是人工门。按量单价不在快照里（不编，给官网链接）。
   ───────────────────────────────────────────────────────────── */
function parseTokenText(s) {
  if (typeof s === 'number') return Number.isFinite(s) ? Math.round(s) : null;
  const t = String(s || '').replace(/,/g, '');
  let m = t.match(/([\d.]+)\s*亿/);
  if (m) return Math.round(Number(m[1]) * 1e8);
  m = t.match(/([\d.]+)\s*万/);
  if (m) return Math.round(Number(m[1]) * 1e4);
  m = t.match(/([\d.]+)\s*(?:million|M)\b/i);
  if (m) return Math.round(Number(m[1]) * 1e6);
  m = t.match(/([\d.]+)\s*[kK]\b/);
  if (m) return Math.round(Number(m[1]) * 1e3);
  return null;
}

function round2(n) { const x = Number(n); return Number.isFinite(x) ? Math.round(x * 100) / 100 : null; }

async function bestCombination(opts) {
  opts = opts || {};
  const model = String(opts.model || '').trim();
  const tokens = Math.max(0, Math.round(Number(opts.tokens) || parseTokenText(opts.tokens) || 0));
  const months = Math.max(1, Math.min(36, parseInt(opts.months, 10) || 1));
  const usage = '用法：plan best --model <模型名> --tokens <每月 tokens，如 30000000> [--months N]';
  if (!model) return { ok: false, error: '缺少 model', text: usage };
  if (!tokens) return { ok: false, error: '缺少 tokens（月用量）', text: usage };

  const f = await findForModel(model);
  if (!f.ok) return { ok: false, error: f.error || 'model not found', suggestions: f.suggestions || [], text: f.text || usage };

  let freeSum = { quota: { rows: [] } };
  try { freeSum = require('./free_summary').loadSummary(); } catch (_) {}
  const freeRows = (freeSum.quota && freeSum.quota.rows) || [];
  function freeFor(vk) {
    const rows = freeRows.filter((q) => q.vendor === vk && q.status === 'available');
    let once = 0; let daily = 0;
    for (const q of rows) { once += Number(q.total_tokens || 0); daily += Number(q.daily_tokens || 0); }
    return { once: once, daily: daily, display: rows.map((r) => r.display || r.label || '').filter(Boolean).join('；') };
  }

  const options = [];
  const vendors = [];
  const uncomparable = [];
  const savingPlans = [];
  const totalNeed = tokens * months;

  for (const m of f.matches) {
    const vk = m.vendor_key;
    const free = freeFor(vk);
    const freeTotal = Math.min(totalNeed, free.once + free.daily * 30 * months);
    const paidTotal = Math.max(0, totalNeed - freeTotal);
    const monthlyPaid = paidTotal / months;
    vendors.push({ vendor_key: vk, vendor: m.vendor, free_quota_display: free.display || null,
      free_cover_tokens: Math.round(freeTotal), paid_tokens: Math.round(paidTotal) });
    if (paidTotal <= 0) continue; // 免费额度已覆盖全部用量 → 不需要付费选项

    for (const p of (m.resource_packs || [])) {
      const ptok = Number(p.tokens) || parseTokenText(p.name) || 0;
      const price = Number(p.price_cny);
      if (!(ptok > 0) || !(price > 0)) continue;
      const n = Math.ceil(paidTotal / ptok);
      options.push({
        kind: 'resource_pack', vendor_key: vk, vendor: m.vendor, name: p.name,
        unit_cny_per_mtok: round2(price / (ptok / 1e6)), blocks: n, cover_tokens: n * ptok,
        cost_cny: round2(n * price), url: p.url || null, validity: p.validity || null, note: p.note || null
      });
    }

    for (const p of (m.token_plans || [])) {
      const price = Number(p.promo_price_cny != null ? p.promo_price_cny : p.price_cny_per_month);
      const perM = Number(p.price_cny_per_million_tokens);
      if (perM > 0) {
        const minM = Number(p.min_price_cny_per_month) || 0;
        const monthly = Math.max(minM, (monthlyPaid / 1e6) * perM);
        options.push({
          kind: 'token_plan', vendor_key: vk, vendor: m.vendor, name: p.name,
          unit_cny_per_mtok: round2(perM), blocks: months, cover_tokens: Math.round(monthlyPaid * months),
          cost_cny: round2(monthly * months), url: p.url || null,
          note: [p.note, p.quota, (minM ? '¥' + minM + '/月起' : null)].filter(Boolean).join('；') || null
        });
        continue;
      }
      let ptok = parseTokenText(p.tokens);
      if (!(ptok > 0) && p.quota) ptok = parseTokenText(p.quota);
      if (!(ptok > 0) || !(price > 0)) {
        uncomparable.push({ vendor: m.vendor, name: p.name, price_cny_per_month: price || null, url: p.url || null,
          note: p.note || p.quota || p.tokens || null });
        continue;
      }
      const n = Math.max(1, Math.ceil(monthlyPaid / ptok));
      options.push({
        kind: 'token_plan', vendor_key: vk, vendor: m.vendor, name: p.name,
        unit_cny_per_mtok: round2(price / (ptok / 1e6)), blocks: n, cover_tokens: n * ptok * months,
        cost_cny: round2(n * price * months), url: p.url || null,
        note: [p.quota, p.tokens, p.note,
          (p.promo_price_cny != null ? ('活动价 ¥' + p.price_cny_per_month + '→¥' + p.promo_price_cny) : null)]
          .filter(Boolean).join('；') || null
      });
    }

    for (const r of (m.market || [])) {
      const p1m = Number(r.price_per_1m);
      if (!(p1m > 0)) continue;
      const cnyPerM = p1m / 100; // 1 元 = 100 积分
      const subs = Number(r.subs) || 0;
      options.push({
        kind: 'market', vendor_key: vk, vendor: m.vendor,
        name: (r.model || '平台级') + ' @tokenexchage 市场',
        unit_cny_per_mtok: round2(cnyPerM), blocks: 1, cover_tokens: Math.round(paidTotal),
        cost_cny: round2((paidTotal / 1e6) * cnyPerM), url: 'https://tokenexchage.com/',
        trusted: subs > 0,
        note: p1m + ' 积分/百万 tokens（1 元=100 积分，日结；subs=' + subs + (subs > 0 ? '' : '；⚠ 未验证挂牌，可能只是占位价') + '）'
      });
    }

    for (const sp of (m.savings_plans || [])) savingPlans.push(Object.assign({ vendor: m.vendor }, sp));
  }

  options.sort((a, b) => (a.cost_cny - b.cost_cny) || (a.unit_cny_per_mtok - b.unit_cny_per_mtok));
  // 「最优选择」只认有可信度的（snapshot 官方价 / 有成交的 market 挂牌）；subs=0 的未验证挂牌不作为最优选择。
  const pick = options.find((o) => o.trusted !== false) || null;

  const asOf = SAVINGS.as_of || '—';
  const lines = [];
  lines.push(`模型「${model}」· 月用量 ${fmtTokens(tokens)} tokens · 购买周期 ${months} 个月（价格快照 ${asOf}；免费额度取本地 canonical）`);
  lines.push('');
  lines.push('免费额度（按平台先抵）：');
  for (const v of vendors) {
    if (v.free_quota_display) lines.push(`- ${v.vendor}：${v.free_quota_display}${v.free_cover_tokens ? ' → 抵 ' + fmtTokens(v.free_cover_tokens) + ' tokens' : ''}`);
    else lines.push(`- ${v.vendor}：无可用免费额度记录（以控制台为准）`);
  }
  lines.push('');
  if (options.length) {
    lines.push('可算价候选（按覆盖用量的总成本升序）：');
    options.slice(0, 12).forEach((o, i) => {
      const tag = o.kind === 'resource_pack' ? '资源包' : o.kind === 'token_plan' ? 'Token Plan' : 'tokenexchage 市场';
      const how = o.kind === 'resource_pack' ? (`${o.blocks} 块 × ¥${round2(o.cost_cny / Math.max(1, o.blocks))} ` +
        `（单块价）`) : o.kind === 'token_plan'
        ? (`${o.blocks} 份 × ¥${round2(o.cost_cny / Math.max(1, o.blocks) / months)}/月 × ${months} 月`)
        : (`${(o.cover_tokens / 1e6).toFixed(2)} 百万 × ¥${o.unit_cny_per_mtok}/百万`);
      lines.push(` ${i + 1}. [${tag}] ${o.vendor} · ${o.name}：¥${o.unit_cny_per_mtok}/百万 tokens → ${how} = **¥${o.cost_cny}**`
        + (o.trusted === false ? '（⚠ 未验证挂牌）' : '')
        + (o.note ? `（${String(o.note).slice(0, 90)}）` : ''));
    });
    lines.push('');
    if (pick) {
      lines.push(`最优选择：${pick.vendor} · ${pick.name} → 总成本 ¥${pick.cost_cny}`
        + `（等效 ¥${round2(pick.cost_cny / Math.max(1e-9, totalNeed / 1e6))}/百万 tokens）`);
      const leftover = pick.cover_tokens > totalNeed
        ? (pick.kind === 'resource_pack' ? '（块额有剩，可滚到下月；注意有效期）' : '（月额度有剩，是否结转以平台规则为准）')
        : '';
      lines.push(`组合：免费额度（${vendors.map((v) => v.vendor + (v.free_cover_tokens ? ' 抵 ' + fmtTokens(v.free_cover_tokens) : '')).join('；')}）→ ${pick.name}`
        + leftover
        + ` → 超出部分按官方按量价（快照不存按量单价，见各厂商定价页）`);
    } else {
      lines.push('没有可算价的官方选项（无适用资源包 / 无带 token 数的 Token Plan / 无有成交的市场挂牌）。');
      lines.push('上面只有 subs=0 的未验证市场挂牌（⚠ 可能占位价），**不作为最优选择** —— 价格以官方定价页/控制台为准；可先用 plan find 看入口。');
    }
  } else {
    lines.push('快照里没有可算价的付费选项（无适用资源包 / 无可解析的 Token Plan / 市场无在售）——请看下方入口与按量价目。');
  }
  if (uncomparable.length) {
    lines.push('');
    lines.push('口径不可比（无 token 数，只列入口）：');
    uncomparable.slice(0, 8).forEach((u) => lines.push(`- ${u.vendor} · ${u.name}${u.price_cny_per_month ? ' ¥' + u.price_cny_per_month + '/月' : ''}`
      + (u.note ? '：' + String(u.note).slice(0, 70) : '') + (u.url ? ' — ' + u.url : '')));
  }
  if (savingPlans.length) {
    lines.push('');
    lines.push('大用量可看节省计划：');
    savingPlans.slice(0, 4).forEach((sp) => lines.push(`- ${sp.vendor} · ${sp.name}：${[sp.discount, sp.min_commit_cny_per_month ? '¥' + sp.min_commit_cny_per_month + '/月起' : null, sp.note].filter(Boolean).join('；')}`));
  }
  lines.push('');
  lines.push('三条路（在 agent 里任选其一；登录/验证码/付款是人工门）：');
  lines.push(`  ① 直接使用（免费额度 / 自有 key）: srvprice-client plan auto --model ${model} --tokens ${tokens} --yes  ／ model key add --id <vendor>`);
  lines.push(`  ② 从 tokenexchage 择优使用:        srvprice-client tokenexchage use --model ${model} [--yes]  （有成交优先→价低优先；--yes 才订阅）`);
  lines.push('  ③ 在 tokenexchage 售出（买入）:    tokenexchage sell --platform <平台> --price <积分/百万> [--yes] ｜ 买入=②的 use/订阅 ｜ withdraw / unsub');
  lines.push('');
  lines.push('自动化下一步（登录/验证码/付款是人工门）：');
  const freeVendors = vendors.filter((v) => (freeFor(v.vendor_key).once + freeFor(v.vendor_key).daily) > 0).map((v) => v.vendor_key);
  const byVk = {}; f.matches.forEach((m) => { byVk[m.vendor_key] = m; });
  for (const vk of freeVendors) {
    lines.push(`- 免费额度 [自动]: srvprice-client plan auto --model ${model} --tokens ${tokens} --yes  （内部跑 quota claim --vendor ${vk} → free connect --vendor ${vk}）`);
  }
  if (pick) {
    if (pick.kind === 'resource_pack' || pick.kind === 'token_plan') {
      const url = pick.url || (byVk[pick.vendor_key] && byVk[pick.vendor_key].price_source_url) || null;
      lines.push(`- 买${pick.kind === 'resource_pack' ? '资源包' : ' Token Plan'} [人工门: 付款]: ${url || '厂商官网'}（srvprice 不代下单、不代付）`);
    } else if (pick.kind === 'market') {
      lines.push('- 租用 tokenexchage 市场挂牌 [人工门: 登录]: https://tokenexchage.com/ → 交易市场 → 我要租用（或 tokenexchage use --model ' + model + ' --yes）');
    }
  }
  lines.push('- 自带厂商 key（不走套餐）: srvprice-client model key add --id <vendor>（验证后存本地 vault）');
  lines.push('- 到期提醒: srvprice-client quota reminders --days 30');

  return {
    ok: true, model: model, tokens_per_month: tokens, months: months, as_of: asOf, source: f.source,
    vendors: vendors, options: options, pick: pick, uncomparable: uncomparable,
    savings_plans: savingPlans, auto_free_vendors: freeVendors, text: lines.join('\n')
  };
}

module.exports = { loadSnapshot, findForModel, tokenPlans, bestCombination, parseTokenText, describeMatch, marketFor, planRow, priceHint, normModel, VENDORS };
