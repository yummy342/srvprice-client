'use strict';

// tokenexchage 只读检查：listings / my-subs / my-offerings。
// key 只从浏览器 sessionStorage 读取并用于请求头/query，不打印、不落盘。
// 不提供 buy / deposit / settle 等写命令。

const https = require('https');
const bc = require('./bridgeclient');
const cfg = require('./config');

const BASE = 'https://tokenexchage.com';
const CONSOLE_URL = BASE + '/';
const KEY_STORAGE = 'tx_api_key';              // 旧控制台
const KEY_STORAGES = ['tx_api_key', 'fm_key'];  // 新版 SPA 用 localStorage.fm_key

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function bridgeExec(step, timeoutMs = 60000) {
  return bc.execStep(step, timeoutMs, { port: require('./bridgeport')() });
}

async function captureKey() {
  const open = await bridgeExec({ step_id: 'tx-open', do: { action: 'open', url: CONSOLE_URL, new_tab: true } });
  if (!open.ok) return { ok: false, error: open.error || '打开 tokenexchage 失败' };
  const m = /new_tab:(\d+)/.exec(String(open.detail || ''));
  const tabId = m ? Number(m[1]) : null;
  let key = '';
  for (let i = 0; i < 4 && !key; i++) {
    await sleep(i === 0 ? 1800 : 1500);
    const ls = await bridgeExec({ step_id: 'tx-ls', do: { action: 'local_storage', raw: true } }, 30000);
    if (!ls.ok) return { ok: false, error: ls.error || '读取控制台存储失败', tabId };
    const det = ls.detail || {};
    const all = (det.local || []).concat(det.session || []);
    const hit = all.find((x) => x && KEY_STORAGES.includes(x.name) && x.value);
    if (hit) key = String(hit.value);
  }
  if (!key) return { ok: false, error: '未找到 sessionStorage.tx_api_key：请先在 tokenexchage 登录', tabId };
  return { ok: true, key, tabId, base_url: BASE };
}

function closeTab(tabId) {
  if (!tabId) return Promise.resolve();
  return bridgeExec({ step_id: 'tx-close', do: { action: 'close', tab_id: tabId } }, 10000);
}

function getJson(path, apiKey) {
  return new Promise((resolve) => {
    const u = new URL(path, BASE);
    if (apiKey) u.searchParams.set('api_key', apiKey);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { accept: 'application/json' },
      timeout: 20000
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(b); } catch (_) {}
        resolve({ status: res.statusCode, json: json, text: b.slice(0, 500) });
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    req.end();
  });
}

function sanitize(v) {
  if (Array.isArray(v)) return v.map(sanitize);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (/^(api_key|platform_key|key|password|token|secret)$/i.test(k)) continue;
    out[k] = sanitize(val);
  }
  return out;
}

function postJson(path, body) {
  return new Promise((resolve) => {
    const u = new URL(path, BASE);
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': data.length, accept: 'application/json' },
      timeout: 20000
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json: json, text: b.slice(0, 500) }); });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    req.write(data);
    req.end();
  });
}

// 写：接入一把平台 key（服务端 AES 加密进 user_keys，idempotent）。不返回 key_id，需 myKeys 反查。
async function addKey(apiKey, platform, platformKey) {
  const r = await postJson('/api/gateway/add-key', { api_key: apiKey, platform: platform, platform_key: platformKey });
  const ok = r.status === 200 && r.json && r.json.code === 200;
  return { ok: ok, status: r.status, msg: (r.json && r.json.msg) || r.text };
}

async function myKeys(apiKey) {
  const r = await getJson('/api/gateway/my-keys', apiKey);
  var arr = (r.json && (r.json.data || r.json.keys)) || (Array.isArray(r.json) ? r.json : []);
  return { ok: r.status === 200, status: r.status, rows: Array.isArray(arr) ? arr : [] };
}

// 服务端 kp 预览口径：前 4 + '****' + 后 4（如 sk-a****e704）。
function keyPreview(k) {
  const s = String(k == null ? '' : k);
  return s.length > 8 ? s.slice(0, 4) + '****' + s.slice(-4) : null;
}

async function findKeyId(apiKey, platform, platformKey) {
  const { rows } = await myKeys(apiKey);
  // 只取自己接入的 key（own）：排除订阅共享(shared)与他人挂靠(is_market)，且未停用 —— 否则上架会报「这把 key 不属于你」。
  const own = rows.filter((x) => x && String(x.platform) === String(platform) && !x.is_market && !x.shared && !x.disabled);
  // 同一平台可能已有多把 key：给了明文就必须按预览精确匹配；
  // 匹配不到返回 null（=「还没入库」），让调用方去 add-key，绝不能回退到别的旧 key。
  const pv = platformKey ? keyPreview(platformKey) : null;
  if (pv) {
    const hit = own.find((x) => x.kp && String(x.kp) === pv);
    return hit ? hit.id : null;
  }
  return own.length ? own[0].id : null;
}

// 挂牌：{key_id, price_per_1m, [listing_quota_type:'free', quota_total, quota_remaining, expires_at|daily_quota, quota_source_ref, owner,...]}
async function createOffering(apiKey, payload) {
  const r = await postJson('/api/gateway/usage/offerings', Object.assign({ api_key: apiKey }, payload || {}));
  const ok = r.status === 200 && r.json && r.json.code === 200;
  return { ok: ok, status: r.status, data: (r.json && r.json.data) || null, msg: (r.json && r.json.msg) || r.text };
}

async function myOfferings(apiKey) {
  const r = await getJson('/api/gateway/usage/my-offerings', apiKey);
  return { ok: r.status === 200, status: r.status, data: r.json };
}

// 撤下自己的挂单（控制台同款：POST .../offerings/:id/withdraw {api_key}）。
async function withdrawOffering(apiKey, offeringId) {
  const r = await postJson('/api/gateway/usage/offerings/' + encodeURIComponent(offeringId) + '/withdraw', { api_key: apiKey });
  const ok = r.status === 200 && r.json && r.json.code === 200;
  return { ok: ok, status: r.status, msg: (r.json && r.json.msg) || r.text };
}

/* ── 市场操作（2026-12-20 开放写操作；之前只读）───────────────────────
   agent 里的三条路：
     ① 直接使用（自有 key / 免费额度）→ 见 plan auto / free connect / model key add
     ② 从 tokenexchage 择优使用 → listings() → pickBestListing() → subscribe()（租用/买入）
     ③ 在 tokenexchage 售出（买入）→ sell()（上架自己的 key）/ withdrawOffering() / unsubscribe()
   ★ 写操作都要 tokenexchage 已登录（captureKey 从浏览器控制台取 key，不打印不落盘）。
   ★ 择优口径：有成交(subs>0)优先，再按价格(积分/百万 tokens)升序；过期/耗尽的免费挂牌跳过。 */
function normModelName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }

async function listings() {
  const r = await getJson('/api/gateway/usage/listings', '');
  const raw = r.json && (r.json.data !== undefined ? r.json.data : r.json.listings);
  const arr = Array.isArray(raw) ? raw : [];
  return { ok: r.status === 200 && Array.isArray(raw), status: r.status, rows: arr };
}

function usableListing(r, now) {
  if (!r || r.enabled === 0 || r.enabled === false) return false;
  if (r.listing_quota_type === 'free') {
    if (r.expires_at && Date.parse(r.expires_at) <= now) return false;
    if (r.quota_remaining != null && Number(r.quota_remaining) <= 0) return false;
  }
  return true;
}

// 择优：按 model（归一化子串）/platform/maxPrice 过滤 → 有成交优先 → 价低优先。
function pickBestListing(rows, opts) {
  opts = opts || {};
  const now = Date.now();
  const qn = normModelName(opts.model || '');
  const plat = String(opts.platform || '').toLowerCase();
  const maxP = Number(opts.maxPrice);
  const list = (rows || []).filter((r) => {
    if (!usableListing(r, now)) return false;
    if (plat && String(r.platform || '').toLowerCase() !== plat) return false;
    if (qn && (!r.model || !normModelName(r.model).includes(qn))) return false;
    if (Number.isFinite(maxP) && maxP > 0 && Number(r.price_per_1m) > maxP) return false;
    return true;
  });
  list.sort((a, b) => {
    const ta = (Number(a.subs) || 0) > 0 ? 0 : 1;
    const tb = (Number(b.subs) || 0) > 0 ? 0 : 1;
    if (ta !== tb) return ta - tb;
    return (Number(a.price_per_1m) || 1e9) - (Number(b.price_per_1m) || 1e9);
  });
  return list;
}

// 买入/租用：订阅一条在售挂牌（服务端复制卖家 key 密文 + 写 subscription_routes）。
async function subscribe(apiKey, offeringId) {
  const r = await postJson('/api/gateway/usage/subscribe', { api_key: apiKey, offering_id: offeringId });
  const ok = r.status === 200 && r.json && r.json.code === 200;
  return { ok: ok, status: r.status, code: (r.json && r.json.code) || null, data: (r.json && r.json.data) || null, msg: (r.json && r.json.msg) || r.text };
}

async function unsubscribe(apiKey, subId) {
  const r = await postJson('/api/gateway/usage/unsubscribe', { api_key: apiKey, sub_id: subId });
  const ok = r.status === 200 && r.json && r.json.code === 200;
  return { ok: ok, status: r.status, code: (r.json && r.json.code) || null, msg: (r.json && r.json.msg) || r.text };
}

// 售出/上架：挑一把自己已接入的该平台 key（own、未停用）→ 定价上架。opts.yes=false 时只预览。
async function sell(apiKey, opts) {
  opts = opts || {};
  const platform = String(opts.platform || '').toLowerCase();
  if (!platform) return { ok: false, error: '缺少 platform' };
  const mk = await myKeys(apiKey);
  if (!mk.ok) return { ok: false, error: '读取我的 key 失败' };
  const own = mk.rows.filter((x) => x && String(x.platform || '').toLowerCase() === platform
    && !x.is_market && !x.shared && !x.disabled
    && (opts.key_id === undefined || opts.key_id === '' || Number(x.id) === Number(opts.key_id)));
  if (!own.length) return { ok: false, error: '该平台没有可上架的已接入 key（先 free connect 或接入平台）' };
  const k = own[0];
  const price = Math.max(1, Math.min(1000000, parseInt(opts.price, 10) || 1000));
  const payload = { key_id: k.id, price_per_1m: price };
  if (opts.model) payload.model = String(opts.model);
  if (opts.modality) payload.modality = String(opts.modality);
  if (!opts.yes) {
    return { ok: true, dry_run: true, platform: platform, key_id: k.id, key_preview: k.kp || null,
      price_per_1m: price, model: payload.model || null, candidates: own.length,
      note: '加 --yes 才真上架（createOffering）' };
  }
  const cr = await createOffering(apiKey, payload);
  return { ok: cr.ok, platform: platform, key_id: k.id, key_preview: k.kp || null,
    price_per_1m: price, model: payload.model || null, offering: cr.data, candidates: own.length,
    error: cr.ok ? null : cr.msg };
}

module.exports = {
  BASE, CONSOLE_URL, KEY_STORAGE, KEY_STORAGES,
  captureKey, closeTab, getJson, sanitize,
  postJson, addKey, myKeys, findKeyId, keyPreview, createOffering, myOfferings, withdrawOffering,
  normModelName, listings, usableListing, pickBestListing, subscribe, unsubscribe, sell
};
