'use strict';

// 免费额度提醒：到期/已过期 + 已领取且有 validity_days 的额度倒计时。
// 只读 catalog/canonical/claims，不写厂商数据。

const fs = require('fs');
const fq = require('./freequota');
const freepub = require('./freepublish');

const DAY_MS = 86400000;

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; }
}

function latestClaimAt(vendor) {
  const runs = readJson(fq.resultPath(), []);
  let best = null;
  for (const run of runs) {
    for (const r of (run.results || [])) {
      if (r.vendor !== vendor) continue;
      if (!['claimed', 'already'].includes(r.status)) continue;
      const at = run.at || r.at;
      if (at && (!best || at > best)) best = at;
    }
  }
  return best;
}

function computeExpiryReminders(doc, now, days) {
  const out = [];
  for (const it of (doc && doc.items) || []) {
    const exp = it.validity && it.validity.expires_at;
    if (!exp) continue;
    const t = Date.parse(exp);
    if (!Number.isFinite(t)) continue;
    const daysLeft = Math.ceil((t - now.getTime()) / DAY_MS);
    if (daysLeft > days) continue;
    out.push({
      type: daysLeft < 0 ? 'expired' : 'expiry',
      quota_id: it.quota_id,
      vendor: it.vendor_key,
      vendor_display: it.vendor_display,
      expires_at: exp,
      days_left: daysLeft,
      status: it.status,
      source: 'canonical',
      notes: it.notes || ''
    });
  }
  return out;
}

function computeClaimReminders(catalog, now, days) {
  const out = [];
  for (const item of (catalog && catalog.items) || []) {
    const vd = Number(item.validity_days || 0);
    if (!vd) continue;
    const at = latestClaimAt(item.vendor);
    if (!at) continue;
    const exp = new Date(Date.parse(at) + vd * DAY_MS);
    const daysLeft = Math.ceil((exp.getTime() - now.getTime()) / DAY_MS);
    if (daysLeft > days) continue;
    out.push({
      type: daysLeft < 0 ? 'expired' : 'expiry',
      quota_id: `${item.vendor}::scheme:claim:${vd}d`,
      vendor: item.vendor,
      vendor_display: item.label || item.vendor,
      claimed_at: at,
      expires_at: exp.toISOString(),
      days_left: daysLeft,
      status: 'claimed',
      source: 'claim+validity_days',
      notes: item.notes || ''
    });
  }
  return out;
}

function dedupeReminders(items) {
  const seen = new Set();
  const out = [];
  for (const r of items || []) {
    const k = `${r.quota_id}|${r.expires_at}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  out.sort((a, b) => String(a.expires_at).localeCompare(String(b.expires_at)));
  return out;
}

function buildReminders(opts = {}) {
  const rawDays = opts.days;
  const parsedDays = (rawDays === undefined || rawDays === null || rawDays === '') ? 30 : Number(rawDays);
  const days = Number.isFinite(parsedDays) && parsedDays >= 0 ? parsedDays : 30;
  const now = opts.now ? new Date(opts.now) : new Date();
  const doc = freepub.build(opts.build || {});
  const catalog = opts.catalog || fq.loadCatalog();
  const items = dedupeReminders([
    ...computeExpiryReminders(doc, now, days),
    ...computeClaimReminders(catalog, now, days)
  ]);
  return { generated_at: now.toISOString(), days, count: items.length, items };
}

module.exports = { buildReminders, computeExpiryReminders, computeClaimReminders, dedupeReminders, latestClaimAt };
