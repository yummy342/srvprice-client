#!/usr/bin/env node
'use strict';

// 模型支持包目录对账（只读、不需要 key）：
//   把 data/model-support.json 里出现的 default/fallbacks/candidates
//   与两面网关实时 /v1/models（tokenexchage.com 43 面、alli.website sg 面）比对。
// 用法：node tools/check-model-support.js [--json]
// 退出码：0=无缺失（已知例外除外），1=有缺失，2=拉目录失败。
//
// 已知例外（不算缺失）：
//   - mxapi/nano-pro   不走网关（MXAPI 自有付费 key）
//   - agnes-video/agnes-video-2.5-flash  不在 /v1/models（staticModels=[]，可直呼）

const https = require('https');
const ms = require('../lib/model_support');

const FACES = {
  tokenexchage: 'https://tokenexchage.com/v1/models',
  alli: 'https://alli.website/v1/models',
};
const EXEMPT = new Set(['mxapi/nano-pro', 'agnes-video/agnes-video-2.5-flash']);

function getJson(url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        try { resolve({ ok: res.statusCode === 200, status: res.statusCode, json: JSON.parse(b) }); }
        catch (_) { resolve({ ok: false, status: res.statusCode, error: 'bad json' }); }
      });
    });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

// alli 面模型名：fm-v1-* / auto/* 同名；其余取最后一段加 fm/ 前缀（52pojie/mimo-v2.5-tts → fm/mimo-v2.5-tts）
function alliName(id) {
  if (/^(fm-v1-|auto\/)/.test(id)) return id;
  const parts = String(id).split('/');
  return 'fm/' + parts[parts.length - 1];
}

function collectRefs(data) {
  const refs = [];
  for (const [pname, p] of Object.entries(data.profiles || {})) {
    for (const [rid, r] of Object.entries(p.roles || {})) {
      if (typeof r.default === 'string' && r.default) refs.push({ profile: pname, role: rid, kind: 'default', id: r.default });
      for (const f of r.fallbacks || []) refs.push({ profile: pname, role: rid, kind: 'fallback', id: f });
      for (const c of r.candidates || []) refs.push({ profile: pname, role: rid, kind: 'candidate', id: typeof c === 'string' ? c : c.id });
    }
  }
  return refs;
}

async function main() {
  const { data, source } = ms.load();
  const refs = collectRefs(data);
  const report = { version: data.version, source, checked: refs.length, faces: {}, missing: {}, exempt: [] };
  for (const [face, url] of Object.entries(FACES)) {
    const r = await getJson(url);
    if (!r.ok || !r.json || !Array.isArray(r.json.data)) {
      report.faces[face] = { ok: false, error: r.error || ('http ' + r.status) };
      continue;
    }
    const ids = new Set(r.json.data.map((x) => x && x.id));
    report.faces[face] = { ok: true, count: ids.size };
    const missing = [];
    for (const ref of refs) {
      if (EXEMPT.has(ref.id)) { if (!report.exempt.includes(ref.id)) report.exempt.push(ref.id); continue; }
      const want = face === 'alli' ? alliName(ref.id) : ref.id;
      if (!ids.has(want)) missing.push(Object.assign({ want }, ref));
    }
    report.missing[face] = missing;
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`模型支持包对账 · version ${data.version} (${source}) · 引用 ${refs.length} 个模型/别名`);
    for (const [face, f] of Object.entries(report.faces)) {
      if (!f.ok) { console.log(`  ${face}: 拉取失败 ${f.error}`); continue; }
      const miss = report.missing[face] || [];
      console.log(`  ${face}: 目录 ${f.count} 条 · 缺失 ${miss.length}`);
      for (const m of miss) console.log(`    - ${m.profile}.${m.role} ${m.kind} ${m.id}（期望 ${m.want}）`);
    }
    if (report.exempt.length) console.log(`  已知例外（不比对）：${report.exempt.join('、')}`);
  }
  const failedFetch = Object.values(report.faces).some((f) => !f.ok);
  const anyMissing = Object.values(report.missing).some((a) => a && a.length);
  process.exit(failedFetch ? 2 : (anyMissing ? 1 : 0));
}

main().catch((e) => { console.error(e.message); process.exit(2); });
