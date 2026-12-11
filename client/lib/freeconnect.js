'use strict';

// free connect：把「已领取到控制台的免费 API key」自动双写——① 本地 srv-vault（MODEL_<V>_KEY）
//   ② tokenexchage（/add-key 加密入 user_keys）→ 再上架 usage/offerings（可自用/可买卖）。
// 原始 key 只在内存短暂存在，写完立即清；不打印/不落盘。需先 `up`（桥 + 已登录专用 Chrome）。

const https = require('https');
const path = require('path');
const bc = require('./bridgeclient');
const cfg = require('./config');
const userconfig = require('./userconfig');
const vault = require('./vault');
const tx = require('./tokenexchage');
const PAGES = require('../data/free-key-pages.json');

const CANONICAL_URL = process.env.FREE_QUOTA_API || 'https://www.srvprice.com/api/free-quotas';

function bridgeExec(step, timeoutMs) {
  return bc.execStep(step, timeoutMs || 60000, { port: require('./bridgeport')() });
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function pageFor(vendor) { const p = (PAGES.vendors || {})[vendor]; return p ? Object.assign({ vendor: vendor }, p) : null; }
function allVendors() { return Object.keys(PAGES.vendors || {}); }

function fetchCanonical() {
  return new Promise((resolve) => {
    const u = new URL(CANONICAL_URL);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { accept: 'application/json' }, timeout: 15000
    }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (_) {} resolve(j); });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// 以 canonical 为准构造 offering 元数据（verified：不信任纯自填额度）。
// 优先选「有真实额度(daily/total>0 + 到期/每日)」的项；has_quota=false 表示免费「模型」类（无 token 额度）。
function offeringFor(canon, vendor) {
  const items = (canon && canon.items) || [];
  const ms = items.filter((x) => (x.vendor_key === vendor || x.vendor === vendor) && (['free_models', 'claim', 'inspect'].indexOf(x.mode) >= 0));
  if (!ms.length) return null;
  const score = (it) => { const q = it.quota || {}; const t = Number(q.daily_quota || q.total || 0); const e = it.validity && it.validity.expires_at; return (t > 0 ? 2 : 0) + (e ? 1 : 0); };
  ms.sort((a, b) => score(b) - score(a));
  const it = ms[0];
  const q = it.quota || {};
  const total = Number(q.daily_quota || q.total || 0);
  const expires = (it.validity && it.validity.expires_at) || null;
  const daily = q.daily_quota || null;
  return {
    quota_total: total,
    quota_remaining: total,
    daily_quota: daily,
    expires_at: expires,
    quota_source_ref: it.quota_id,
    free_type: it.free_type || 'promo_free',
    owner: 'seller',
    has_quota: total > 0 && (!!expires || daily > 0)
  };
}

// 打开 key 页并轮询等待「页面出现明文 key」。登录/验证码/点「显示 API Key」由用户在该页完成（人工门）；
// 一旦明文出现即抓到返回。超过等待时间则保留标签页并提示用户做完后重跑。
async function captureVendorKey(page, opts) {
  opts = opts || {};
  const waitMs = Number(opts.waitMs || process.env.FREE_CONNECT_WAIT_MS || 15000);
  if (opts.captureOnly) {
    // 不重开页面：直接在用户已过验证码 / 已点「显示 API Key」的当前标签页抓（避免重开又要验证码）
    for (let i = 0; i < 5; i++) {
      const c0 = await bridgeExec({ step_id: 'fc-cap-' + page.vendor, do: { action: 'capture_key_raw' } }, 30000)
        .catch((e) => ({ ok: false, error: String(e.message || e) }));
      const k0 = c0 && c0.ok && c0.detail ? c0.detail.value : null;
      if (k0) return { ok: true, key: String(k0) };
      await sleep(1500);
    }
    return { ok: false, error: '当前标签页未检测到明文 key（确认已在原页点「显示 API Key」）', needReveal: true };
  }
  const open = await bridgeExec({ step_id: 'fc-open-' + page.vendor, do: { action: 'open', url: page.key_url, new_tab: true } }, 30000)
    .catch((e) => ({ ok: false, error: String(e.message || e) }));
  if (!open || open.ok === false) return { ok: false, error: 'open_failed:' + ((open && open.error) || '') };
  console.error('[' + page.vendor + '] 已打开 ' + page.key_url + '：如需登录/验证码/点「显示 API Key」，请在页面完成；检测到明文 key 会自动继续（最多 ' + Math.round(waitMs / 1000) + 's）…');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(3000);
    const cap = await bridgeExec({ step_id: 'fc-cap-' + page.vendor, do: { action: 'capture_key_raw' } }, 30000)
      .catch((e) => ({ ok: false, error: String(e.message || e) }));
    const key = cap && cap.ok && cap.detail ? cap.detail.value : null;
    if (key) return { ok: true, key: String(key) };
  }
  return { ok: false, error: '未检测到明文 key：请在该页过验证码并点「显示/复制 API Key」后重跑本命令（标签页已保留）', needReveal: true };
}

function _mask(s) {
  return String(s == null ? '' : s)
    .replace(/\b(sk-[A-Za-z0-9_-]{6,}|eyJ[A-Za-z0-9._-]{10,}|[A-Za-z0-9._-]{32,})\b/g, '[redacted]')
    .slice(0, 200);
}

// 一把 raw key：add-key 入 tokenexchage → 反查 key_id → 上架（额度类 free / 模型类 paid）。connectOne 与 connectFromVault 复用，避免漂移。
async function publishKey(apiKey, platform, raw, offering) {
  const add = await tx.addKey(apiKey, platform, raw);
  if (!add.ok) return { ok: false, add_key: 'fail', error: _mask(add.msg) };
  const keyId = await tx.findKeyId(apiKey, platform);
  if (!keyId) return { ok: false, add_key: 'ok', key_id: null, error: '反查 key_id 失败' };
  const off = offering || {};
  const hasQuota = !!off.has_quota;
  const payload = hasQuota
    ? Object.assign({ key_id: keyId, price_per_1m: 1, listing_quota_type: 'free', quota_source: 'srvprice_client_free_quota' }, off)
    : { key_id: keyId, price_per_1m: 1 };
  delete payload.has_quota;
  const cr = await tx.createOffering(apiKey, payload);
  return { ok: cr.ok, add_key: 'ok', key_id: keyId, list_as: hasQuota ? 'free' : 'paid', offering: cr.ok ? cr.data : ('fail:' + _mask(cr.msg)) };
}

// 抓 key → 入 vault → 入 tokenexchage user_keys → 上架。opts: {offering, dryRun}
async function connectOne(page, offering, opts) {
  opts = opts || {};
  const out = { vendor: page.vendor, platform: page.platform };
  const cap = await captureVendorKey(page, opts);
  if (!cap.ok) { out.ok = false; out.error = cap.error; return out; }
  let raw = cap.key;
  try {
    const vr = await vault.vaultAdd(page.vault_name, page.env, raw);
    if (vr && vr.ok) out.vault = page.vault_name;
    else out.vault_error = _mask(vr && vr.message);
    const tk = await tx.captureKey();
    if (!tk.ok) { out.ok = false; out.error = 'tokenexchage 未登录（先在 tokenexchage.com 登录）: ' + _mask(tk.error); return out; }
    Object.assign(out, await publishKey(tk.key, page.platform, raw, offering));
    return out;
  } finally {
    raw = null;
  }
}

// 从 vault 直推 tokenexchage：key 已在 vault（如七牛验证码后已入库），无需回页面重抓。
// 经 vault-cli 读原始 key 到父进程（短暂内存），父进程做 add-key + 上架，用完即清。
async function connectFromVault(vendor, offering) {
  const page = pageFor(vendor);
  if (!page) return { vendor: vendor, ok: false, error: '无 key 页映射（data/free-key-pages.json）' };
  const { spawnSync } = require('child_process');
  const vaultCli = require('./vault').vaultCli();
  const printer = path.join(__dirname, '..', 'tools', 'print-vault-env.js');
  const pr = spawnSync(process.execPath, [vaultCli, 'run', page.vault_name, 'node "' + printer + '" ' + page.env],
    { encoding: 'utf8', timeout: 30000, windowsHide: true });
  let raw = String(pr.stdout || '').trim();
  if (!raw) return { vendor: vendor, ok: false, error: 'vault 读取失败: ' + (String(pr.stderr || '').slice(0, 160) || page.vault_name + ' 无值') };
  const out = { vendor: vendor, platform: page.platform };
  try {
    const tk = await tx.captureKey();
    if (!tk.ok) { out.ok = false; out.error = 'tokenexchage 未登录: ' + _mask(tk.error); return out; }
    Object.assign(out, await publishKey(tk.key, page.platform, raw, offering));
    return out;
  } finally {
    raw = null;
  }
}

module.exports = { CANONICAL_URL, pageFor, allVendors, fetchCanonical, offeringFor, captureVendorKey, publishKey, connectOne, connectFromVault };
