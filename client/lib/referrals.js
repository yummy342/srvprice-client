'use strict';

// 运行时邀请配置：邀请链接/码不进代码、不进打包产物。
// 位置：$SRVPRICE_INVITE_CONFIG 或 <appDir>/invite-links.json
// 结构：
// { "version": 1, "vendors": { "poixe": { "invite_url": "...", "invite_code": "..." } } }

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

function configPath() {
  return process.env.SRVPRICE_INVITE_CONFIG ||
    path.join(cfg.appDir(), 'invite-links.json');
}

function load() {
  const file = configPath();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || !data.vendors || typeof data.vendors !== 'object') {
      return { ok: false, path: file, data: null, error: '配置缺少 vendors 对象' };
    }
    return { ok: true, path: file, data, error: null };
  } catch (e) {
    return { ok: false, path: file, data: null, error: e.code === 'ENOENT' ? '配置文件不存在' : String(e.message || e) };
  }
}

function get(vendor) {
  const key = String(vendor || '').trim();
  if (!key) return null;
  const r = load();
  if (!r.ok) return null;
  const v = r.data.vendors[key];
  if (!v || typeof v !== 'object') return null;
  const url = typeof v.invite_url === 'string' ? v.invite_url.trim() : '';
  if (!url) return null;
  return { invite_url: url, invite_code: v.invite_code || null };
}

// flow 声明了 invite_url 变量、且调用方没提供时，从运行时配置注入。
function injectInviteVars(flow, provided) {
  const vars = (flow && flow.variables) || {};
  if (!Object.prototype.hasOwnProperty.call(vars, 'invite_url')) return null;
  if (provided && provided.invite_url) return null;
  const hit = get(flow.vendor);
  if (!hit) return null;
  return { invite_url: hit.invite_url };
}

module.exports = { configPath, load, get, injectInviteVars };
