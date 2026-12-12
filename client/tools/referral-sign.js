#!/usr/bin/env node
'use strict';

// 签名推荐配置（台账 §五）：把 config payload 包成 {v:1,payload_b64,sig_b64} 的 envelope。
// 私钥：环境变量 INVITE_CONFIG_SIGN_KEY（Ed25519 PKCS8 PEM）。建议：
//   vault-cli run INVITE_CONFIG_SIGN_KEY "node tools/referral-sign.js --in cfg.json --out invite-config.json"
// 用法：
//   node tools/referral-sign.js --in <config.json> --out <envelope.json> [--key-id invite-2026-12]
// 校验（拒绝签名）：
//   - 任何字符串含 cps_key= / api_key= / secret / token / password（配置只允许公开归因值）
//   - URL 非 https
//   - active 条目缺 url/invite_code 或缺 rules_checked_at
//   - version 非正整数
const fs = require('fs');
const crypto = require('crypto');

const args = process.argv.slice(2);
function val(flag, def) { const i = args.indexOf(flag); return i >= 0 && args[i + 1] ? args[i + 1] : def; }

const inFile = val('--in');
const outFile = val('--out');
const keyId = val('--key-id', 'invite-2026-12');
if (!inFile) { console.error('用法: node tools/referral-sign.js --in <config.json> --out <envelope.json> [--key-id id]'); process.exit(2); }

const privPem = process.env.INVITE_CONFIG_SIGN_KEY || '';
if (!privPem.includes('BEGIN PRIVATE KEY')) {
  console.error('缺少签名私钥：请通过 vault-cli run INVITE_CONFIG_SIGN_KEY 注入 INVITE_CONFIG_SIGN_KEY');
  process.exit(3);
}

const raw = fs.readFileSync(inFile);
let config;
try { config = JSON.parse(raw.toString('utf8')); } catch (e) { console.error('配置不是合法 JSON：' + e.message); process.exit(4); }

function bad(msg) { console.error('REFUSE: ' + msg); process.exit(5); }
if (!Number.isInteger(config.version) || config.version <= 0) bad('version 必须是正整数');
if (!Array.isArray(config.entries)) bad('entries 必须是数组');
const ALLOWED = ['active', 'paused', 'expired', 'unverified'];
const SECRET_RE = /(cps_key\s*=|api[_-]?key\s*=|secret\s*[:=]|password\s*[:=]|bearer\s+[A-Za-z0-9._-]{20,})/i;
function scan(node, pathStr) {
  if (node == null) return;
  if (typeof node === 'string') {
    if (SECRET_RE.test(node)) bad(pathStr + ' 含疑似凭据');
    return;
  }
  if (Array.isArray(node)) { node.forEach((x, i) => scan(x, pathStr + '[' + i + ']')); return; }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) {
      if (/^(api[_-]?key|secret|password|token|cps_key)$/i.test(k)) bad(pathStr + '.' + k + ' 不允许出现');
      scan(node[k], pathStr + '.' + k);
    }
  }
}
scan(config, 'config');
config.entries.forEach((e, i) => {
  const p = 'entries[' + i + ']';
  if (!e || typeof e !== 'object') bad(p + ' 不是对象');
  if (!e.id) bad(p + '.id 缺失');
  if (!e.vendor) bad(p + '.vendor 缺失');
  if (!ALLOWED.includes(e.status)) bad(p + '.status 非法: ' + e.status);
  // 台账 §五：推荐入口必须用户主动点击；排序权重恒为 0（有/无链接不得影响名次）。
  if (e.requires_user_click !== true) bad(p + '.requires_user_click 必须为 true');
  if (e.ranking_weight !== 0) bad(p + '.ranking_weight 必须为 0');
  if (e.status === 'active') {
    if (!e.url && !e.invite_code) bad(p + ' active 但缺 url/invite_code');
    if (!e.rules_checked_at) bad(p + ' active 但缺 rules_checked_at');
  }
  if (e.url) {
    let u;
    try { u = new URL(e.url); } catch (_) { bad(p + '.url 非法'); }
    if (u.protocol !== 'https:') bad(p + '.url 必须 https');
    if (u.username || u.password) bad(p + '.url 不得含凭据');
  }
});

const payload = raw; // 签原始字节；客户端按 payload_b64 解码后验签
const sig = crypto.sign(null, payload, privPem);
const envelope = {
  v: 1,
  version: config.version,
  generated_at: config.generated_at || new Date().toISOString(),
  key_id: keyId,
  payload_b64: payload.toString('base64'),
  sig_b64: sig.toString('base64')
};
const text = JSON.stringify(envelope, null, 2) + '\n';
if (outFile) { fs.writeFileSync(outFile, text); console.log('signed: ' + outFile + ' (version ' + config.version + ', ' + config.entries.length + ' entries)'); }
else process.stdout.write(text);
