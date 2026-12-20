'use strict';

// 模型支持包（model-support/v1）：publish / video 两条线的模型支持清单。
// - 边界：srvprice = cookie（账号 cookie 快照/保活/转移/上报）；tokenexchage = 模型路由。
// - 随包数据：data/model-support.json（唯一的默认来源，离线可用）。
// - 可选远端更新：模型路由面归 tokenexchage，默认
//   https://tokenexchage.com/api/gateway/model-support（需在 tokenexchage 后端部署，当前 404）；
//   SRVPRICE_MODEL_SUPPORT_URL / TOKENEXCHAGE_MODEL_SUPPORT_URL 可覆盖。
//   只在显式 refresh() 时拉取；验 schema 后写本地缓存，版本号不比随包旧才采用。
// - 只读：本模块不调用任何模型、不碰 key。

const fs = require('fs');
const path = require('path');
const https = require('https');
const cfg = require('./config');

const SCHEMA = 'model-support/v1';
const BUNDLED = path.join(__dirname, '..', 'data', 'model-support.json');
const DEFAULT_URL = process.env.SRVPRICE_MODEL_SUPPORT_URL
  || process.env.TOKENEXCHAGE_MODEL_SUPPORT_URL
  || 'https://tokenexchage.com/api/gateway/model-support';

// 远端/缓存数据里的 base_url 会成为带 key 的请求目标，必须限制在已知 https 主机内。
const ALLOWED_URL_HOSTS = ['alli.website', 'tokenexchage.com', 'open.mxapi.org'];
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_DATA_BYTES = 512 * 1024;

function cachePath() {
  return path.join(cfg.appDir(), 'model-support.cache.json');
}

function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (_) { return resolve({ ok: false, error: 'bad url' }); }
    if (u.protocol !== 'https:') return resolve({ ok: false, error: 'https required' });
    const req = https.request({
      hostname: u.hostname, port: u.port ? Number(u.port) : 443, path: u.pathname + u.search, method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'srvprice-client/model-support' },
      timeout: timeoutMs || 10000
    }, (res) => {
      let b = '';
      let over = false;
      res.on('data', (d) => {
        if (over) return;
        b += d;
        if (b.length > MAX_BODY_BYTES) { over = true; try { res.destroy(); } catch (_) {} resolve({ ok: false, error: 'response too large' }); }
      });
      res.on('end', () => {
        if (over) return;
        if (res.statusCode !== 200) return resolve({ ok: false, error: 'http ' + res.statusCode });
        let j = null;
        try { j = JSON.parse(b); } catch (_) { return resolve({ ok: false, error: 'bad json' }); }
        resolve({ ok: true, data: j });
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.end();
  });
}

function urlAllowed(u) {
  if (typeof u !== 'string' || !u) return false;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && ALLOWED_URL_HOSTS.includes(x.hostname);
  } catch (_) { return false; }
}

// 数字分段比较（"2026-12-19.1" > "2026-12-19"）。
function compareVersion(a, b) {
  const pa = String(a || '').match(/\d+/g) || [];
  const pb = String(b || '').match(/\d+/g) || [];
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = Number(pa[i] || 0);
    const y = Number(pb[i] || 0);
    if (x !== y) return x - y;
  }
  return 0;
}

function validate(data) {
  const errs = [];
  if (!data || typeof data !== 'object') return ['不是对象'];
  if (data.schema_version !== SCHEMA) errs.push(`schema_version 必须是 ${SCHEMA}`);
  try { if (JSON.stringify(data).length > MAX_DATA_BYTES) errs.push('数据过大'); } catch (_) { errs.push('不可序列化'); }
  const gw = data.gateway;
  if (gw && typeof gw === 'object') {
    for (const k of ['base_url', 'base_url_intl']) {
      if (gw[k] !== undefined && !urlAllowed(gw[k])) errs.push(`gateway.${k} 不在允许的 https 主机内：${gw[k]}`);
    }
  }
  const profiles = data.profiles;
  if (!profiles || typeof profiles !== 'object') return errs.concat('缺 profiles');
  for (const name of ['publish', 'video']) {
    const p = profiles[name];
    if (!p || typeof p !== 'object') { errs.push(`缺 profile: ${name}`); continue; }
    const roles = p.roles;
    if (!roles || typeof roles !== 'object' || !Object.keys(roles).length) {
      errs.push(`profile ${name} 没有 roles`);
      continue;
    }
    for (const [rid, role] of Object.entries(roles)) {
      if (!role || typeof role !== 'object') { errs.push(`${name}.${rid} 不是对象`); continue; }
      if (!('default' in role)) errs.push(`${name}.${rid} 缺 default 字段`);
      for (const k of ['base_url', 'alt_base_url']) {
        if (role[k] !== undefined && role[k] !== null && !urlAllowed(role[k])) {
          errs.push(`${name}.${rid}.${k} 不在允许的 https 主机内：${role[k]}`);
        }
      }
      if (role.billing !== undefined && !['free', 'paid', 'mixed'].includes(role.billing)) {
        errs.push(`${name}.${rid}.billing 非法：${role.billing}`);
      }
      if (role.candidates !== undefined && !Array.isArray(role.candidates)) {
        errs.push(`${name}.${rid}.candidates 必须是数组`);
      } else if (Array.isArray(role.candidates)) {
        for (const c of role.candidates) {
          if (c && typeof c === 'object' && c.billing !== undefined
              && !['free', 'paid'].includes(c.billing)) {
            errs.push(`${name}.${rid}.candidates[${c.id}].billing 非法：${c.billing}`);
          }
        }
      }
    }
    // packs：可购买点数包（video 线全模态组合包；可选字段）
    if (p.packs !== undefined) {
      const pk = p.packs;
      if (!pk || typeof pk !== 'object') {
        errs.push(`${name}.packs 不是对象`);
      } else {
        if (pk.call_base_url !== undefined && pk.call_base_url !== null && !urlAllowed(pk.call_base_url)) {
          errs.push(`${name}.packs.call_base_url 不在允许的 https 主机内：${pk.call_base_url}`);
        }
        if (pk.purchase && pk.purchase.url !== undefined && !urlAllowed(pk.purchase.url)) {
          errs.push(`${name}.packs.purchase.url 不在允许的 https 主机内：${pk.purchase.url}`);
        }
        if (!Array.isArray(pk.items) || !pk.items.length) {
          errs.push(`${name}.packs.items 必须是非空数组`);
        } else {
          for (const it of pk.items) {
            if (!it || typeof it !== 'object') { errs.push(`${name}.packs.items 含非对象`); continue; }
            if (!it.id || !it.name) errs.push(`${name}.packs.items 缺 id/name`);
            if (!['free', 'paid', 'mixed'].includes(it.billing)) {
              errs.push(`${name}.packs[${it.id}].billing 非法：${it.billing}`);
            }
            if (!it.quota || typeof it.quota !== 'object' || !Object.keys(it.quota).length) {
              errs.push(`${name}.packs[${it.id}].quota 缺失`);
            }
          }
        }
      }
    }
  }
  return errs;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function bundled() {
  const j = readJson(BUNDLED);
  if (!j) throw new Error('随包 data/model-support.json 缺失或不是合法 JSON');
  const errs = validate(j);
  if (errs.length) throw new Error('随包 model-support.json 校验失败：' + errs.join('；'));
  return j;
}

// 同步加载：随包数据，或缓存里版本更新的远端数据。不联网。
function load() {
  const base = bundled();
  const cached = readJson(cachePath());
  if (cached && !validate(cached).length
      && compareVersion(cached.version, base.version) > 0) {
    return { data: cached, source: 'cache', bundled_version: base.version };
  }
  return { data: base, source: 'bundled', bundled_version: base.version };
}

// 显式刷新：拉远端 → 校验 → 版本不旧于当前才写缓存。失败不改缓存，返回 {ok:false}。
async function refresh(opts = {}) {
  const url = opts.url || DEFAULT_URL;
  const cur = load();
  const getJson = typeof opts.getJson === 'function' ? opts.getJson : httpsGetJson;
  const r = await getJson(url, opts.timeoutMs || 10000);
  if (!r.ok) return { ok: false, error: r.error, url, source: cur.source, version: cur.data.version };
  const errs = validate(r.data);
  if (errs.length) return { ok: false, error: '远端数据校验失败：' + errs.join('；'), url, source: cur.source };
  if (compareVersion(r.data.version, cur.data.version) <= 0) {
    return { ok: true, updated: false, reason: 'remote not newer',
             url, source: cur.source, version: cur.data.version, remote_version: r.data.version };
  }
  try {
    cfg.ensureDir(cfg.appDir());
    fs.writeFileSync(cachePath(), JSON.stringify(r.data, null, 2));
  } catch (e) {
    return { ok: false, error: '写缓存失败：' + e.message, url };
  }
  return { ok: true, updated: true, url, source: 'cache', version: r.data.version };
}

function profileNames(data) {
  return Object.keys((data || bundled()).profiles || {});
}

// 单 profile 的完整载荷（CLI / MCP / video support 共用同一形状）。
function payload(profileName, loaded) {
  const l = loaded || load();
  return Object.assign({ source: l.source, version: l.data.version }, getProfile(profileName, l.data));
}

function getProfile(pname, data) {
  const d = data || load().data;
  const p = (d.profiles || {})[pname];
  if (!p) throw new Error(`未知 profile：${pname}（可选：${profileNames(d).join(' / ')}）`);
  return p;
}

function resolveRole(profile, role) {
  const data = load().data;
  const p = getProfile(profile, data);
  const r = (p.roles || {})[role];
  if (!r) throw new Error(`profile ${profile} 没有角色 ${role}（可选：${Object.keys(p.roles || {}).join(' / ')}）`);
  return {
    profile,
    role,
    label: r.label || role,
    kind: r.kind || null,
    default: r.default === undefined ? null : r.default,
    fallbacks: r.fallbacks || [],
    billing: r.billing || null,
    paid_options: r.paid_options || [],
    candidates: (r.candidates || []).map((c) => (typeof c === 'string' ? { id: c } : c)),
    base_url: r.base_url || null,
    alt_base_url: r.alt_base_url || null,
    endpoint: r.endpoint || null,
    auth: r.auth || null,
    provider: r.provider || null,
    model: r.model || null,
    submit_path: r.submit_path || null,
    task_path: r.task_path || null,
    size: r.size || null,
    aspect: r.aspect || null,
    alternatives: r.alternatives || [],
    override_env: r.override_env || [],
    status: r.status || (r.default ? 'ok' : 'unavailable'),
    notes: r.notes || [],
    availability_as_of: r.availability_as_of || data.verified_at || null
  };
}

// 给 marketing_config / marketing_llm 取默认值用：只返回非空的默认模型名。
function roleDefault(profile, role) {
  try {
    const r = resolveRole(profile, role);
    return typeof r.default === 'string' ? r.default : '';
  } catch (_) { return ''; }
}

function roleField(profile, role, field) {
  try {
    const r = resolveRole(profile, role);
    return r[field] === undefined ? null : r[field];
  } catch (_) { return null; }
}

function usableCandidates(role) {
  const cs = (role && role.candidates) || [];
  return cs.filter((c) => String(c.status || 'available').startsWith('available'));
}

// 可购买点数包（profiles.<name>.packs）：返回归一化的 SKU 列表；没有 packs 的 profile 返回 []。
function packs(profile) {
  const data = load().data;
  const pname = typeof profile === 'string' ? profile : 'video';
  const p = (data.profiles || {})[pname] || {};
  const pk = p.packs;
  if (!pk || !Array.isArray(pk.items)) return [];
  return pk.items.map((it) => ({
    id: it.id,
    name: it.name,
    billing: it.billing || 'paid',
    price_cny: it.price_cny === undefined ? null : it.price_cny,
    price_points: it.price_points === undefined ? null : it.price_points,
    validity_days: it.validity_days === undefined ? null : it.validity_days,
    quota: Object.assign({}, it.quota || {}),
    status: it.status || 'planned'
  }));
}

const BILLING_TAG = { free: '［免费］', paid: '［付费］', mixed: '［免费+付费］' };
const CAND_BILLING = { free: '免费', paid: '付费' };
const PACK_STATUS = { planned: '（未上线）', live: '（在售）' };

function text(profileFilter) {
  const { data, source } = load();
  const lines = [`模型支持包（${data.schema_version} · ${data.version} · ${source}）`];
  const names = profileFilter ? [profileFilter] : Object.keys(data.profiles || {});
  for (const pname of names) {
    const p = (data.profiles || {})[pname];
    if (!p) throw new Error(`未知 profile：${pname}（可选：${profileNames(data).join(' / ')}）`);
    lines.push(`${pname} — ${p.title || ''}`.trim());
    for (const [rid, r] of Object.entries(p.roles || {})) {
      let line = `  ${rid.padEnd(7)}${r.billing ? BILLING_TAG[r.billing] + ' ' : ''}${r.label || ''}：`;
      if (r.default) {
        line += `默认 ${r.default}`;
        if (r.fallbacks && r.fallbacks.length) line += `（兜底 ${r.fallbacks.join(' → ')}）`;
        if (r.candidates && r.candidates.length) {
          const ok = usableCandidates(r).length;
          const first = usableCandidates(r).slice(0, 4)
            .map((c) => (c.billing && CAND_BILLING[c.billing] ? `${c.id}（${CAND_BILLING[c.billing]}）` : c.id))
            .join(' → ');
          line += `  [可用 ${ok}/${r.candidates.length}${first ? '：' + first : ''}]`;
        }
        if (r.paid_options && r.paid_options.length) line += ` +付费选项 ${r.paid_options.length} 个`;
      } else {
        line += `${r.status || 'unavailable'}${r.alternatives ? '（替代：' + r.alternatives.join('；') + '）' : ''}`;
      }
      lines.push(line);
    }
    if (p.packs && Array.isArray(p.packs.items) && p.packs.items.length) {
      lines.push(`  模型包：${p.packs.title || '可购买点数包'}`);
      for (const it of p.packs.items) {
        const q = it.quota || {};
        const qs = Object.keys(q).map((k) => `${k}=${q[k]}`).join(' ');
        lines.push(`    ［付费］ ${it.name || it.id}：¥${it.price_cny}（${it.price_points} 积分，${it.validity_days} 天）${PACK_STATUS[it.status] || ''} ${qs}`);
      }
      if (p.packs.note) lines.push(`    ${p.packs.note}`);
    }
  }
  if (data.gateway) lines.push(`网关：${data.gateway.base_url || ''}（可用性核对日 ${data.verified_at || data.updated_at || ''}）`);
  return lines.join('\n');
}

module.exports = {
  SCHEMA, BUNDLED, DEFAULT_URL, ALLOWED_URL_HOSTS, cachePath,
  validate, compareVersion, load, refresh, bundled, urlAllowed,
  profileNames, getProfile, resolveRole, roleDefault, roleField, payload,
  usableCandidates, packs, text
};
