'use strict';

// 推荐配置（台账 §五）：平台服务端下发**签名、版本化**的公开归因配置，客户机验签后缓存。
// 硬性约束：
// - 只含公开值（邀请链接/邀请码/官方回退链接）；不得含 CPS key、API key、cookie、token。
// - 推荐入口必须用户可见、用户主动打开；本模块**不会**在领取/API/后台同步中自动访问。
// - 配置取不到/过期/验签失败 → 回退官方入口，不阻断核心流程。
// - 客户端只接受不比本地缓存旧的版本（旧版本不覆盖新版本）。

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');

// 发布签名公钥（Ed25519 SPKI）。私钥在平台 vault（INVITE_CONFIG_SIGN_KEY），不进客户端。
const PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAIpUwla8ox9LVENl/bWYZ+wl3PRhgsmavWpG03oWXidg=',
  '-----END PUBLIC KEY-----'
].join('\n');

const DEFAULT_URL = process.env.SRVPRICE_INVITE_CONFIG_URL || 'https://www.srvprice.com/invite-config.json';

function cachePath() {
  return path.join(cfg.appDir(), 'referral-config-cache.json');
}

function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (_) { return resolve({ ok: false, error: 'bad url' }); }
    if (u.protocol !== 'https:') return resolve({ ok: false, error: 'https required' });
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'srvprice-client/referral-config' },
      timeout: timeoutMs || 15000
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, error: 'http ' + res.statusCode });
        let j = null;
        try { j = JSON.parse(b); } catch (_) { return resolve({ ok: false, error: 'bad json' }); }
        resolve({ ok: true, envelope: j, raw: b });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

// 验签 + 解包。payload_b64 是配置 JSON 的原始字节，签名只对这段字节有效。
function verifyEnvelope(envelope, publicKeyPem) {
  const pub = publicKeyPem || PUBLIC_KEY_PEM;
  if (!envelope || typeof envelope !== 'object') return { ok: false, error: 'envelope missing' };
  if (envelope.v !== 1) return { ok: false, error: 'unsupported envelope version' };
  if (typeof envelope.payload_b64 !== 'string' || typeof envelope.sig_b64 !== 'string') {
    return { ok: false, error: 'payload/sig missing' };
  }
  let payload;
  let sig;
  try { payload = Buffer.from(envelope.payload_b64, 'base64'); sig = Buffer.from(envelope.sig_b64, 'base64'); } catch (_) {
    return { ok: false, error: 'bad base64' };
  }
  if (!payload.length || sig.length !== 64) return { ok: false, error: 'bad payload/sig size' };
  let valid = false;
  try { valid = crypto.verify(null, payload, pub, sig); } catch (_) { valid = false; }
  if (!valid) return { ok: false, error: 'signature invalid' };
  let config = null;
  try { config = JSON.parse(payload.toString('utf8')); } catch (_) { return { ok: false, error: 'bad payload json' }; }
  if (!config || !Number.isInteger(config.version) || config.version <= 0) return { ok: false, error: 'bad version' };
  if (!Array.isArray(config.entries)) return { ok: false, error: 'bad entries' };
  return { ok: true, config: config, key_id: envelope.key_id || null };
}

function isEntryUsable(entry, now) {
  if (!entry || entry.status !== 'active') return false;
  if (entry.valid_until) {
    const t = Date.parse(entry.valid_until);
    if (Number.isFinite(t) && t < (now || Date.now())) return false;
  }
  if (entry.url) {
    try { const u = new URL(entry.url); if (u.protocol !== 'https:' || u.username || u.password) return false; } catch (_) { return false; }
  } else if (!entry.invite_code) {
    return false;
  }
  return true;
}

function isConfigFresh(config, now) {
  if (!config || !config.valid_until) return true;
  const t = Date.parse(config.valid_until);
  return !Number.isFinite(t) || t >= (now || Date.now());
}

// 版本策略：远端不旧于缓存才采用；远端不可用 → 缓存（若未过期）；再不行 → 空（官方入口回退）。
function chooseConfig(remote, cached, now) {
  const fresh = isConfigFresh;
  const r = remote && remote.ok ? remote.config : null;
  const c = cached && cached.ok ? cached.config : null;
  if (r && (!c || r.version > c.version) && fresh(r, now)) return { ok: true, config: r, source: 'network' };
  if (c && fresh(c, now)) return { ok: true, config: c, source: 'cache' };
  if (r && fresh(r, now)) return { ok: true, config: r, source: 'network' };
  return { ok: false, config: null, source: 'none', error: remote && remote.error || 'no valid config' };
}

function readCache() {
  try {
    const j = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (!j || !j.envelope) return null;
    return verifyEnvelope(j.envelope);
  } catch (_) { return null; }
}

function writeCache(envelope) {
  try {
    fs.writeFileSync(cachePath(), JSON.stringify({ saved_at: new Date().toISOString(), envelope: envelope }, null, 2), { mode: 0o600 });
    return true;
  } catch (_) { return false; }
}

// 加载配置：网络优先（仅 https），版本不降级；失败用缓存；都失败返回 {ok:false}（调用方回退官方入口）。
async function load(opts) {
  opts = opts || {};
  const url = opts.url || DEFAULT_URL;
  const timeoutMs = Number(opts.timeoutMs || 15000);
  let remote = { ok: false, error: 'disabled' };
  let envelope = null;
  if (!opts.offline) {
    const r = await httpsGetJson(url, timeoutMs);
    if (r.ok) {
      const v = verifyEnvelope(r.envelope, opts.publicKeyPem);
      if (v.ok) { envelope = r.envelope; remote = { ok: true, config: v.config }; }
      else remote = { ok: false, error: v.error };
    } else {
      remote = { ok: false, error: r.error };
    }
  }
  const cached = opts.cached || readCache();
  const chosen = chooseConfig(remote, cached, opts.now);
  if (chosen.ok && chosen.source === 'network' && envelope) writeCache(envelope);
  return Object.assign({ url: url }, chosen);
}

function listEntries(config, now) {
  const entries = (config && config.entries) || [];
  return entries.map((e) => ({
    id: e.id,
    vendor: e.vendor,
    product_line: e.product_line,
    status: e.status,
    usable: isEntryUsable(e, now),
    url: e.url || null,
    invite_code: e.invite_code || null,
    official_fallback_url: e.official_fallback_url || null,
    display_label: e.display_label || '推广链接',
    rules_checked_at: e.rules_checked_at || null,
    note: e.note || null
  }));
}

function openEntry(config, id, opts) {
  opts = opts || {};
  const entry = ((config && config.entries) || []).find((e) => e.id === id);
  if (!entry) return { ok: false, error: 'entry not found: ' + id };
  if (!isEntryUsable(entry, opts.now)) {
    return { ok: false, error: 'entry not active/verified', id: id, official_fallback_url: entry.official_fallback_url || null };
  }
  // 只允许用户显式调用本函数；不在此做任何网络/后台动作。
  return { ok: true, id: id, url: entry.url || null, invite_code: entry.invite_code || null };
}

module.exports = { PUBLIC_KEY_PEM, DEFAULT_URL, cachePath, verifyEnvelope, isEntryUsable, isConfigFresh, chooseConfig, load, listEntries, openEntry };
