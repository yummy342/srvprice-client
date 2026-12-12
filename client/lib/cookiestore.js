'use strict';

// Cookie 数据只落在用户 home 的独立目录里，绝不进 npm 包/仓库。
//   cookies/accounts/<accountId>/state.json   按客户端账号分包的登录 Cookie（v2：含平台账号身份）
//   cookies/state.json                        旧版扁平包（仅兼容读，新写入不再用它）
//   cookies/export-*.json                     一次性 export
// 目录 0700、文件 0600（Windows 上由 ACL 决定，这里尽力）。
//
// 账号口径（2026-12-12 用户定）：客户端账号 + 平台账号都记。
//   - 目录按客户端/节点账号（如 acc2）分；
//   - 包内 platforms 记录各域名当前登录的平台账号身份（能识别就记 id，否则记指纹哈希）；
//     同一域名换账号时可检出，不再静默覆盖。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const userconfig = require('./userconfig');

function dir() {
  if (process.env.SRVPRICE_COOKIE_DIR) return path.resolve(process.env.SRVPRICE_COOKIE_DIR);
  return path.join(userconfig.home(), 'cookies');
}

function ensure() {
  const d = dir();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

// 旧版扁平包（兼容读）
function stateFile() {
  return path.join(dir(), 'state.json');
}

function exportFile(name) {
  return path.join(dir(), name || 'export.json');
}

// ---------- 账号 ----------

function safeId(id) {
  const s = String(id == null ? '' : id).trim();
  if (!s) return 'default';
  const cleaned = s.replace(/[^A-Za-z0-9_.@-]/g, '_').slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'default';
  return cleaned;
}

// 平台主账号：用于 cookie 包目录名（如 aliyun_1192039159078549）。
// 优先级：阿里云 PK → CSDN 用户名 → 火山引擎 → 智谱 → 其他安全 id → 纯哈希兜底。
const PRIMARY_ORDER = [
  { label: 'aliyun', re: /(^|\.)aliyun\.com$/ },
  { label: 'csdn', re: /(^|\.)csdn\.net$/ },
  { label: 'volcengine', re: /(^|\.)volcengine\.com$/ },
  { label: 'zhipu', re: /(^|\.)bigmodel\.cn$/ },
  { label: 'tencent', re: /(^|\.)cloud\.tencent\.com$/ },
  { label: 'zhihu', re: /(^|\.)zhihu\.com$/ }
];

// 账号信息可信度：真实 id（aliyun_pk 最高）> 其他 id > 非指纹哈希 > 指纹哈希。
function accountScore(v) {
  if (!v) return -1;
  if (v.id) return v.by === 'aliyun_pk' ? 3 : 2;
  if (v.id_hash) return v.by === 'fingerprint' ? 0 : 1;
  return -1;
}

function primaryPlatformAccount(platforms) {
  const entries = Object.entries(platforms || {});
  const pick = (pred) => {
    const cands = entries.filter(([d, v]) => pred(d) && accountScore(v) >= 0);
    cands.sort((a, b) => accountScore(b[1]) - accountScore(a[1]) || a[0].length - b[0].length);
    return cands[0] || null;
  };
  let hit = null;
  for (const rule of PRIMARY_ORDER) {
    const e = pick((d) => rule.re.test(d));
    if (e) { hit = { domain: e[0], label: rule.label, account: e[1] }; break; }
  }
  if (!hit) {
    const cands = entries.filter(([, v]) => v && v.id);
    cands.sort((a, b) => accountScore(b[1]) - accountScore(a[1]) || a[0].length - b[0].length);
    const e = cands[0];
    if (e) hit = { domain: e[0], label: String(e[0]).replace(/^\./, '').split('.')[0], account: e[1] };
  }
  if (!hit) {
    const e = entries.find(([, v]) => v && v.id_hash);
    if (e) hit = { domain: e[0], label: String(e[0]).replace(/^\./, '').split('.')[0], account: e[1] };
  }
  if (!hit) return null;
  const a = hit.account;
  const raw = a.id || a.id_hash;
  return {
    domain: hit.domain,
    label: hit.label,
    by: a.by,
    id: a.id || null,
    id_hash: a.id_hash || null,
    display: a.display || null,
    key: safeId(hit.label + '_' + raw)
  };
}

// --account 优先；其次环境变量；再次从当前 cookies 派生平台主账号；
// 最后才用 config.cookies.account_id（cookies account <id>）兜底。
// ★ 检测到的真实平台账号优先于配置，避免「配置文件还停在 A，实际登录已换 B」时把 B 写进 A 的包。
// ★ 刻意不用发布 worker 的 acc1/acc2 —— 那只是发布节点标签，不代表 cookie 的真实登录账号。
function resolveAccountId(explicit, platforms, opts) {
  if (explicit) return safeId(explicit);
  if (process.env.SRVPRICE_COOKIE_ACCOUNT) return safeId(process.env.SRVPRICE_COOKIE_ACCOUNT);
  const primary = primaryPlatformAccount(platforms);
  if (primary) return primary.key;
  if (opts && opts.ignoreConfigured) return null;
  try {
    const conf = userconfig.load();
    const id = conf && conf.cookies && conf.cookies.account_id;
    if (id) return safeId(id);
  } catch (_) {}
  return null;
}

// 把默认 cookie 账号写进 config.cookies.account_id（真实账号，如邮箱或平台 UID）。
function setDefaultAccount(id) {
  const conf = userconfig.load() || {};
  conf.cookies = Object.assign({}, conf.cookies || {}, { account_id: safeId(id), updated_at: new Date().toISOString() });
  userconfig.save(conf);
  return conf.cookies;
}

function getDefaultAccount() {
  try {
    const conf = userconfig.load();
    return (conf && conf.cookies && conf.cookies.account_id) || null;
  } catch (_) { return null; }
}

function resolveNodeId() {
  try {
    const rt = userconfig.runtime();
    if (rt && rt.worker && rt.worker.node_id) return rt.worker.node_id;
  } catch (_) {}
  return null;
}

function accountsDir() {
  return path.join(dir(), 'accounts');
}

function accountDir(accountId) {
  return path.join(accountsDir(), safeId(accountId));
}

function accountStateFile(accountId) {
  return path.join(accountDir(accountId), 'state.json');
}

// ---------- 平台账号身份 ----------

function hashId(v) {
  return crypto.createHash('sha256').update(String(v == null ? '' : v)).digest('hex').slice(0, 16);
}

function mask(v) {
  const s = String(v == null ? '' : v);
  if (!s) return null;
  if (s.length <= 8) return '***'; // 短值打码后等于没打码，直接全遮
  return s.slice(0, 3) + '…' + s.slice(-2);
}

function isSafeIdentifier(v) {
  return /^[A-Za-z0-9_.@-]{4,64}$/.test(String(v == null ? '' : v));
}

const AUTH_COOKIE_RE = /token|session|sid|uid|user|login|auth|ticket|passport|identity|account/i;

function cookieMap(list) {
  const m = {};
  for (const c of list) if (c && c.name) m[String(c.name)] = c.value;
  return m;
}

function detectForDomain(domain, list) {
  const m = cookieMap(list);
  const d = String(domain || '').toLowerCase();
  // 阿里云：login_current_pk / login_aliyunid_pk 是稳定的账号 PK；login_aliyunid 是登录名（含掩码字符，只做哈希）
  if (/(^|\.)aliyun\.com$/.test(d)) {
    const pk = m.login_current_pk || m.login_aliyunid_pk;
    if (pk && isSafeIdentifier(pk)) return { by: 'aliyun_pk', id: String(pk), display: mask(pk) };
    if (m.login_aliyunid) return { by: 'aliyun_loginid_hash', id_hash: hashId(m.login_aliyunid), display: mask(m.login_aliyunid) };
  }
  // 通用：优先取明确的用户名类 cookie
  for (const name of ['UserName', 'UserNick', 'UserNickName', 'UserNameEn', 'uid', 'userId', 'user_id']) {
    const v = m[name];
    if (v && isSafeIdentifier(v)) return { by: 'cookie:' + name, id: String(v), display: mask(v) };
  }
  // 兜底：对登录类 cookie 的 (name=value) 集合做指纹，只记哈希（能检出账号变化，不落明文）
  const authish = list
    .filter((c) => c && c.name && AUTH_COOKIE_RE.test(String(c.name)))
    .map((c) => String(c.name) + '=' + String(c.value == null ? '' : c.value))
    .sort();
  if (authish.length) return { by: 'fingerprint', id_hash: hashId(authish.join('|')), display: null };
  return null;
}

// cookies -> { domain: [cookie...] }（域名统一小写；report 也复用这里）
function groupCookiesByDomain(cookies) {
  const groups = {};
  for (const c of cookies || []) {
    if (!c || !c.domain) continue;
    const d = String(c.domain).toLowerCase();
    (groups[d] = groups[d] || []).push(c);
  }
  return groups;
}

// host 与 target 的包含关系（忽略前导点，支持子域）
function domainMatches(host, target) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  const t = String(target || '').toLowerCase().replace(/^\./, '');
  return h === t || h.endsWith('.' + t);
}

// 账号身份白名单（只保留展示需要的四个字段）
function sanitizeAccount(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const k of ['by', 'id', 'id_hash', 'display']) {
    if (v[k] != null && String(v[k]) !== '') out[k] = String(v[k]).slice(0, 200);
  }
  return Object.keys(out).length ? out : null;
}

// cookies -> { domain: {by,id?,id_hash?,display?} }
function detectPlatforms(cookies) {
  const out = {};
  for (const [d, list] of Object.entries(groupCookiesByDomain(cookies))) {
    const det = detectForDomain(d, list);
    if (det) out[d] = det;
  }
  return out;
}

// 压缩成给人看的摘要（不打印 cookie 值）
function summarizePlatforms(platforms) {
  const out = {};
  for (const [d, v] of Object.entries(platforms || {})) {
    out[d] = sanitizeAccount(v) || {};
  }
  return out;
}

// ---------- 读写 ----------

function buildState({ accountId, nodeId, cookies, previous }) {
  const platforms = detectPlatforms(cookies);
  const primary = primaryPlatformAccount(platforms);
  const changed = [];
  const prevPlats = (previous && previous.platforms) || {};
  for (const [d, cur] of Object.entries(platforms)) {
    const old = prevPlats[d];
    if (!old) continue;
    const a = old.id || old.id_hash || null;
    const b = cur.id || cur.id_hash || null;
    if (a && b && a !== b) changed.push({ domain: d, from: old.display || old.id || old.id_hash, to: cur.display || cur.id || cur.id_hash });
  }
  return {
    version: 2,
    account_id: safeId(accountId),
    node_id: nodeId || null,
    saved_at: new Date().toISOString(),
    cookie_count: (cookies || []).length,
    primary_account: primary ? {
      domain: primary.domain, label: primary.label, by: primary.by,
      id: primary.id, id_hash: primary.id_hash, display: primary.display, key: primary.key
    } : null,
    platforms,
    changed_platform_accounts: changed,
    cookies: cookies || []
  };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

// 读账号包；账号包不存在时回退旧版扁平包（legacy=true），供迁移期 restore 用。
function readState(accountId) {
  const f = accountStateFile(accountId);
  const state = readJson(f);
  if (state) return { state: state, file: f, legacy: false };
  const legacyFile = stateFile();
  const legacy = readJson(legacyFile);
  if (legacy) {
    const normalized = Array.isArray(legacy)
      ? { version: 1, cookies: legacy, platforms: {} }
      : legacy;
    return { state: normalized, file: legacyFile, legacy: true };
  }
  return { state: null, file: f, legacy: false };
}

// 写账号包：目录 0700、文件 0600；覆盖前把旧包备份成 state.json.bak-<ts>。
function writeState(accountId, state, opts) {
  opts = opts || {};
  const file = opts.file || accountStateFile(accountId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let backup = null;
  if (fs.existsSync(file)) {
    backup = file + '.bak-' + new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 17);
    try { fs.copyFileSync(file, backup); } catch (_) { backup = null; }
  }
  fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  return { file: file, backup: backup };
}

// 列出本机所有账号包（只回元数据，不回 cookie 值）。
function listAccounts() {
  const out = [];
  const root = accountsDir();
  let ids = [];
  try { ids = fs.readdirSync(root); } catch (_) { return out; }
  for (const id of ids) {
    const f = path.join(root, id, 'state.json');
    const st = readJson(f);
    if (!st) continue;
    out.push({
      account_id: st.account_id || id,
      node_id: st.node_id || null,
      saved_at: st.saved_at || null,
      cookies: (st.cookies || []).length,
      primary_account: st.primary_account || null,
      platforms: summarizePlatforms(st.platforms)
    });
  }
  const legacy = readJson(stateFile());
  if (legacy) {
    const list = Array.isArray(legacy) ? legacy : (legacy.cookies || []);
    out.push({
      account_id: 'legacy(未迁移)',
      node_id: null,
      saved_at: legacy.saved_at || null,
      cookies: list.length,
      platforms: (legacy.platforms && summarizePlatforms(legacy.platforms)) || {},
      legacy: true
    });
  }
  return out;
}

module.exports = {
  dir, ensure, stateFile, exportFile,
  safeId, resolveAccountId, setDefaultAccount, getDefaultAccount, resolveNodeId,
  primaryPlatformAccount,
  accountsDir, accountDir, accountStateFile,
  hashId, mask, isSafeIdentifier, detectForDomain, detectPlatforms, summarizePlatforms,
  groupCookiesByDomain, domainMatches, sanitizeAccount,
  buildState, readState, writeState, listAccounts
};
