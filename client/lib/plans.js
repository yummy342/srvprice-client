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
const VENDORS = require('../data/model-vendors.json');
const CAPS = require('../data/platform-capabilities.json');

let _snap = { at: 0, items: null };

function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (_) { return resolve(null); }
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

function describeMatch(item, modelName) {
  const cap = capsFor(vendorAlias(item.vendor_key));
  const plan = planRow(cap);
  const out = {
    vendor: item.vendor, vendor_key: item.vendor_key, model: modelName,
    model_status: null, scenes: [], channel: item.channel || null,
    free_tier: item.free_tier || null, free_quota: item.quota || null, free_expiry: item.expiry || null,
    plan: plan, plan_steps: item.plan_steps || (cap && cap.plans && cap.plans.steps) || null,
    rebate: item.rebate || null, price_source_url: item.price_source_url || null,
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
  const ql = q.toLowerCase();
  const matches = [];
  const suggestions = new Set();
  for (const item of snap.items) {
    const models = item.models || [];
    let hit = models.find((x) => String(x.name || '').toLowerCase() === ql);
    if (!hit) hit = models.find((x) => String(x.name || '').toLowerCase().includes(ql));
    if (!hit && (String(item.vendor || '').toLowerCase().includes(ql) || String(item.vendor_key || '').toLowerCase().includes(ql))) {
      hit = models.find((x) => x.status !== '已下线') || models[0] || { name: q, scene: [], status: null };
    }
    models.forEach((x) => { if (String(x.name || '').length <= 40) suggestions.add(x.name); });
    if (hit) matches.push(describeMatch(item, hit.name || q));
  }
  const lines = [];
  if (!matches.length) {
    const near = Array.from(suggestions).filter((x) => x.toLowerCase().includes(ql.slice(0, 4))).slice(0, 15);
    lines.push(`没有直接匹配到模型「${q}」。`);
    if (near.length) lines.push('相近模型：' + near.join('、'));
    lines.push('可换完整模型名，或先查平台套餐：plan token。');
    return { ok: false, error: 'model not found', source: snap.source, matches: [], suggestions: near, text: lines.join('\n') };
  }
  lines.push(`模型「${q}」的省钱方案（数据源：${snap.source}）：`);
  for (const m of matches) {
    lines.push('');
    lines.push(`■ ${m.vendor}（${m.vendor_key}${m.channel ? '，' + m.channel : ''}）`);
    if (m.model_status) lines.push(`- 模型状态：${m.model_status}${m.scenes && m.scenes.length ? '，场景：' + m.scenes.join('/') : ''}`);
    if (m.free_tier) lines.push(`- 免费额度：${m.free_tier}${m.free_quota ? '；' + m.free_quota : ''}${m.free_expiry ? '；有效期 ' + m.free_expiry : ''}`);
    else lines.push('- 免费额度：无 / 以控制台为准');
    if (m.plan) lines.push(`- 订阅套餐：${m.plan.summary || '可订阅'}${m.plan.price_hint ? '；参考价 ' + m.plan.price_hint : ''}${m.plan.url ? '；入口 ' + m.plan.url : ''}`);
    else if (m.plan_steps) lines.push(`- 套餐说明：${m.plan_steps}`);
    if (m.rebate && m.rebate.plan) lines.push(`- 返利：${m.rebate.plan}${m.rebate.type ? '（' + m.rebate.type + '）' : ''}`);
    if (m.price_source_url) lines.push(`- 按量价目：${m.price_source_url}`);
    lines.push('- 建议：先用免费额度；长期固定用量再对比订阅套餐/返利，按需用量走按量。');
  }
  return { ok: true, model: q, source: snap.source, matches: matches, text: lines.join('\n') };
}

// 选 Token Plan：按平台/模型列出
async function tokenPlans(opts) {
  opts = opts || {};
  const platform = String(opts.platform || '').trim();
  let rows = (CAPS.platforms || []).map(planRow).filter(Boolean);
  let modelVendors = null;
  if (opts.model) {
    const snap = await loadSnapshot();
    const ql = String(opts.model).toLowerCase();
    modelVendors = new Set();
    for (const item of snap.items) {
      if ((item.models || []).some((x) => String(x.name || '').toLowerCase().includes(ql))) {
        modelVendors.add(vendorAlias(item.vendor_key));
        modelVendors.add(item.vendor_key);
      }
    }
    if (modelVendors.size) rows = rows.filter((r) => modelVendors.has(r.platform) || modelVendors.has(vendorAlias(r.platform)));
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
  const lines = ['可选的 Token Plan / 订阅套餐（入口需用户本人点击，登录/付款为人工门）：'];
  if (!rows.length) lines.push('没有匹配的套餐。可用 plan token 看全部，或换平台/模型。');
  for (const r of rows) {
    lines.push(`- ${r.label}${r.price_hint ? '：' + r.price_hint : ''}${r.summary ? '；' + r.summary : ''}${r.url ? '；入口 ' + r.url : ''}`);
  }
  return { ok: true, count: rows.length, rows: rows, text: lines.join('\n') };
}

module.exports = { loadSnapshot, findForModel, tokenPlans, describeMatch, planRow, priceHint, VENDORS };
