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
    model: it.model_id || null,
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
// 打码/占位值绝不能当 key 用（vault-cli 输出脱敏会把真 key 换成 [REDACTED]）。
function isPlaceholderKey(k) {
  const s = String(k == null ? '' : k).trim();
  return !s || /^\s*\[REDACTED\]\s*$/i.test(s) || /\*{4}/.test(s);
}

async function publishKey(apiKey, platform, raw, offering) {
  if (isPlaceholderKey(raw)) return { ok: false, error: 'key 为空或被打码（拒绝上架）：请用连接器在 vault 子进程内取用明文' };
  // 幂等：这把 key 已在本账号下（按预览匹配）就不再 add-key，避免重复插入 user_keys。
  let addTag = 'existing';
  let keyId = await tx.findKeyId(apiKey, platform, raw);
  if (!keyId) {
    const add = await tx.addKey(apiKey, platform, raw);
    if (!add.ok) return { ok: false, add_key: 'fail', error: _mask(add.msg) };
    addTag = 'ok';
    keyId = await tx.findKeyId(apiKey, platform, raw);
    if (!keyId) return { ok: false, add_key: 'ok', key_id: null, error: '反查 key_id 失败' };
  }
  const off = offering || {};
  const hasQuota = !!off.has_quota;
  const base = { key_id: keyId, price_per_1m: 1 };
  if (off.model) base.model = off.model;
  const payload = hasQuota
    ? Object.assign(base, { listing_quota_type: 'free', quota_source: 'srvprice_client_free_quota' }, off)
    : base;
  delete payload.has_quota;
  const cr = await tx.createOffering(apiKey, payload);
  return { ok: cr.ok, add_key: addTag, key_id: keyId, list_as: hasQuota ? 'free' : 'paid', offering: cr.ok ? cr.data : ('fail:' + _mask(cr.msg)) };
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

// 从 vault 直推 tokenexchage：key 已在 vault，无需回页面重抓。
// ★ key 不出 vault 边界：整个「用 key」动作在 vault-cli run 的子进程里执行（vault-cli 会脱敏子进程 stdout，
//   若把 key 打成 stdout 再读回父进程，只会拿到 [REDACTED]）。子进程只回结果 JSON，不含明文。
async function connectFromVault(vendor, offering) {
  const page = pageFor(vendor);
  if (!page) return { vendor: vendor, ok: false, error: '无 key 页映射（data/free-key-pages.json）' };
  const { spawnSync } = require('child_process');
  const vaultCli = require('./vault').vaultCli();
  const worker = path.join(__dirname, '..', 'tools', 'vault-connect-one.js');
  // vault-cli run 不透传自定义 env、且会脱敏子进程输出 —— 上架元数据（无密文）走 argv base64。
  const offB64 = Buffer.from(JSON.stringify(offering || null), 'utf8').toString('base64');
  const cmd = '"' + process.execPath + '" "' + worker + '" ' + vendor + ' ' + offB64;
  const pr = spawnSync(process.execPath, [vaultCli, 'run', page.vault_name, cmd], {
    encoding: 'utf8', timeout: 120000, windowsHide: true
  });
  const outText = String(pr.stdout || '').trim();
  const lines = outText.split(/\r?\n/).filter(Boolean);
  let res = null;
  try { res = JSON.parse(lines[lines.length - 1]); } catch (_) {}
  if (!res || typeof res !== 'object') {
    return { vendor: vendor, ok: false, error: 'vault 子进程无有效结果: ' + (String(pr.stderr || '').trim().slice(0, 200) || outText.slice(0, 200) || 'empty') };
  }
  res.vendor = vendor;
  if (!res.platform) res.platform = page.platform;
  return res;
}

module.exports = { CANONICAL_URL, pageFor, allVendors, fetchCanonical, offeringFor, captureVendorKey, publishKey, isPlaceholderKey, connectOne, connectFromVault };
