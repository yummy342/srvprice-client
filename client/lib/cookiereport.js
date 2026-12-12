'use strict';

// 把本地 cookie 包的「元数据」上报给 srvprice console：
//   每个平台 cookie 数量 + 平台账号标识 + 机器哈希/主机名/IP（IP 以服务端看到为准）。
// ★ 绝不包含 cookie 名/值；payload 构造后自检，发现 value 字段直接抛错。

const cookiestore = require('./cookiestore');
const TARGETS = require('../data/cookie-targets.json').targets || [];

// 复用 cookiestore 的域名分组/匹配/账号白名单，避免两处漂移。
const groupByDomain = cookiestore.groupCookiesByDomain;
const domainMatches = cookiestore.domainMatches;
const sanitizeAccount = cookiestore.sanitizeAccount;

// rows: 每个 console 平台一行（按 platform 去重，避免同平台多板块重复写）。
function buildRows(opts) {
  const cookies = (opts && opts.cookies) || [];
  const platforms = (opts && opts.platforms) || {};
  const targets = (opts && opts.targets) || TARGETS;
  const groups = groupByDomain(cookies);
  const platformEntries = Object.entries(platforms);
  const seen = new Set();
  const rows = [];
  for (const t of targets) {
    const key = String(t.platform);
    if (seen.has(key)) continue;
    let count = 0;
    for (const [d, list] of Object.entries(groups)) {
      if (domainMatches(d, t.domain)) count += list.length;
    }
    // 平台账号身份：优先取同名/子域在包里的检测结果，否则就从该域 cookie 现算。
    let account = null;
    const hit = platformEntries.find(([d]) => domainMatches(d, t.domain) && platforms[d]);
    if (hit) account = sanitizeAccount(platforms[hit[0]]);
    if (!account) {
      const list = [];
      for (const [d, l] of Object.entries(groups)) if (domainMatches(d, t.domain)) list.push(...l);
      if (list.length) account = sanitizeAccount(cookiestore.detectForDomain(t.domain, list));
    }
    seen.add(key);
    // 只上报真正有 cookie 的平台：0 行会把 console 里其它平台刷成“没了”。
    if (count <= 0) continue;
    rows.push({
      board: String(t.board).slice(0, 20),
      platform: key.slice(0, 40),
      domain: String(t.domain),
      cookie_count: count,
      account: account
    });
  }
  return rows;
}

function buildPayload(opts) {
  opts = opts || {};
  const rows = opts.rows || [];
  const machine = opts.machine || null;
  const payload = {
    client: {
      account_id: opts.accountId ? String(opts.accountId) : null,
      node_id: opts.nodeId ? String(opts.nodeId) : null
    },
    machine: machine ? {
      hostname: machine.hostname || null,
      machine_hash: machine.machine_hash || null,
      public_ip: machine.public_ip || null,
      os: machine.os || null,
      client_version: machine.client_version || null
    } : null,
    saved_at: opts.savedAt || null,
    cookies: rows.map((r) => ({
      board: r.board,
      platform: r.platform,
      domain: r.domain,
      cookie_count: Number(r.cookie_count) || 0,
      account: sanitizeAccount(r.account)
    }))
  };
  const s = JSON.stringify(payload);
  // 自检：上报体里不能出现 cookie 值字段（value/name 结构）
  if (/"value"\s*:/.test(s)) throw new Error('refuse to report cookie values');
  return payload;
}

async function sendReport(payload, opts) {
  opts = opts || {};
  const call = opts.call || require('./marketing_api').cookieReport;
  const r = await call(payload);
  if (r && (r.error === 'no_session' || r.error === 'session_expired')) {
    return { ok: false, skipped: true, reason: r.error, hint: '先运行 srvprice-client login' };
  }
  return r;
}

module.exports = { TARGETS, groupByDomain, domainMatches, sanitizeAccount, buildRows, buildPayload, sendReport };
