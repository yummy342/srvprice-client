'use strict';
// 模型额度/余额查询：只覆盖「按 key 可查」的厂商；查不到的返回 unknown。
// 值来自厂商 API；不打印 key。
const { execFileSync } = require('child_process');

function httpGetJson(url, key, proxy) {
  const lines = [
    'header = "Authorization: Bearer ' + key + '"',
    'url = "' + url + '"',
    'silent', 'show-error', 'max-time = 20',
    'write-out = "\\n%{http_code}"'
  ];
  if (proxy) lines.push('proxy = "' + proxy + '"');
  try {
    const out = execFileSync('curl', ['--config', '-'], { input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 30000 });
    const i = out.lastIndexOf('\n');
    const body = out.slice(0, i);
    const status = Number(out.slice(i + 1).trim()) || 0;
    let json = null;
    try { json = JSON.parse(body); } catch (_) {}
    return { status, json, bodyLen: body.length };
  } catch (e) {
    return { status: 0, json: null, error: String((e && e.message) || e).slice(0, 120) };
  }
}

function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

const ADAPTERS = {
  openrouter: async (key, o) => {
    const r = httpGetJson('https://openrouter.ai/api/v1/key', key, o.proxy);
    const d = r.json && r.json.data;
    if (r.status !== 200 || !d) return { ok: false, status: r.status, error: r.error || null };
    return {
      ok: true, source: 'openrouter:/api/v1/key', status: r.status,
      remaining: toNum(d.limit_remaining), unlimited: d.limit_remaining == null,
      usage: toNum(d.usage), is_free_tier: !!d.is_free_tier,
      free_model_daily_requests: d.free_model_daily_requests || null,
      rate_limit: d.rate_limit || null, limit_reset: d.limit_reset || null
    };
  },
  deepseek: async (key, o) => {
    const r = httpGetJson('https://api.deepseek.com/user/balance', key, o.proxy);
    const j = r.json;
    if (r.status !== 200 || !j) return { ok: false, status: r.status, error: r.error || null };
    const b = Array.isArray(j.balance_infos) ? j.balance_infos[0] : null;
    return {
      ok: true, source: 'deepseek:/user/balance', status: r.status,
      available: !!j.is_available,
      remaining: b ? toNum(b.total_balance) : null,
      currency: b ? b.currency || null : null,
      granted: b ? toNum(b.granted_balance) : null,
      topped_up: b ? toNum(b.topped_up_balance) : null
    };
  },
  kimi: async (key, o) => {
    const r = httpGetJson('https://api.moonshot.cn/v1/users/me/balance', key, o.proxy);
    const d = r.json && r.json.data;
    if (r.status !== 200 || !d) return { ok: false, status: r.status, error: r.error || null };
    return {
      ok: true, source: 'kimi:/v1/users/me/balance', status: r.status,
      remaining: toNum(d.available_balance), voucher: toNum(d.voucher_balance),
      cash: toNum(d.cash_balance), currency: 'CNY'
    };
  },
  'kimi-intl': async (key, o) => {
    const r = httpGetJson('https://api.moonshot.ai/v1/users/me/balance', key, o.proxy);
    const d = r.json && r.json.data;
    if (r.status !== 200 || !d) return { ok: false, status: r.status, error: r.error || null };
    return {
      ok: true, source: 'kimi-intl:/v1/users/me/balance', status: r.status,
      remaining: toNum(d.available_balance), voucher: toNum(d.voucher_balance),
      cash: toNum(d.cash_balance), currency: 'USD'
    };
  }
};

const ENV = {
  openrouter: 'OPENROUTER_API_KEY', deepseek: 'DEEPSEEK_API_KEY',
  kimi: 'MOONSHOT_API_KEY', 'kimi-intl': 'MOONSHOT_API_KEY',
  mistral: 'MISTRAL_API_KEY', novita: 'NOVITA_API_KEY', aihubmix: 'AIHUBMIX_API_KEY',
  siliconflow: 'SILICONFLOW_API_KEY', poixe: 'POIXE_API_KEY', qiniu: 'QINIU_API_KEY',
  dmx: 'DMX_API_KEY', modelverse: 'MODELVERSE_API_KEY', zhipu: 'ZHIPUAI_API_KEY',
  'aliyun-bailian': 'DASHSCOPE_API_KEY', minimax: 'MODEL_API_KEY', baichuan: 'BAICHUAN_API_KEY'
};

async function checkQuota(vendor, opts = {}) {
  const fn = ADAPTERS[vendor];
  const envName = ENV[vendor];
  const key = opts.key || (envName ? process.env[envName] : '') || '';
  if (!fn) return { ok: false, vendor, unknown: true, error: 'no key-based quota API' };
  if (!key) return { ok: false, vendor, error: 'missing key: ' + envName };
  const r = await fn(key, opts);
  return Object.assign({ vendor, checked_at: new Date().toISOString() }, r);
}

module.exports = { checkQuota, ADAPTERS, ENV };
