'use strict';

// GEO 报告：从 xgeo 看板拉项目状态（体检 / 工单 / 验收 / 采样 / 发布 / 蓝图），输出摘要报告。
//
// 取数通道（按顺序试）：
//   1) 直连 xgeo 看板 HTTP API：--base（或 env XGEO_BASE，默认 http://127.0.0.1:8765）+ XGEO_TOKEN（X-Xgeo-Token 头）
//   2) 经本机 srv-vault 远控（~/.srv/remote.json → /api/exec <server>）：在 101 上 curl 本机 8765，
//      token 从 /opt/xgeo/.env 取、不出主机。
// 只读：不改 xgeo 任何状态。

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const DEFAULT_SLUG = 'srvprice';
const DEFAULT_SERVER = 'mkt-ali';
const SEP = '@@GEO-SEP@@';

function httpRequest(url, { method = 'GET', headers = {}, body, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: Object.assign({}, headers, payload ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      } : {}),
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* keep text */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function readRemoteConfig() {
  const p = process.env.SRV_REMOTE || path.join(os.homedir(), '.srv', 'remote.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function safeSlug(slug) {
  const s = String(slug || '').trim();
  if (!/^[a-zA-Z0-9_.-]+$/.test(s)) throw new Error('slug 不合法：' + slug);
  return s;
}

async function viaDirect(base, token, slug) {
  const b = String(base).replace(/\/+$/, '');
  const h = { 'X-Xgeo-Token': token };
  const a = await httpRequest(b + '/api/p/' + encodeURIComponent(slug), { headers: h, timeoutMs: 20000 });
  if (a.status !== 200 || !a.json) throw new Error('xgeo 看板 /api/p 返回 ' + a.status);
  const p = await httpRequest(b + '/api/publish/' + encodeURIComponent(slug), { headers: h, timeoutMs: 20000 });
  return { project: a.json, publish: p.json || {} };
}

async function viaRemote(server, slug) {
  const rem = readRemoteConfig();
  if (!rem || !rem.apiUrl || !rem.token) throw new Error('没有 ~/.srv/remote.json（srv-vault 远控配置）');
  const cmd = 'cd /opt/xgeo && T=$(grep \'^XGEO_TOKEN=\' .env | cut -d= -f2-) && ' +
    'curl -s -m 20 -H "X-Xgeo-Token: $T" http://127.0.0.1:8765/api/p/' + slug +
    ' && echo && echo ' + SEP + ' && ' +
    'curl -s -m 20 -H "X-Xgeo-Token: $T" http://127.0.0.1:8765/api/publish/' + slug;
  const r = await httpRequest(String(rem.apiUrl).replace(/\/+$/, '') + '/api/exec', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + rem.token },
    body: { server, command: cmd },
    timeoutMs: 60000,
  });
  if (!r.json) throw new Error('srv-vault 响应非 JSON：' + r.text.slice(0, 120));
  if (r.json.blocked) throw new Error('srv-vault 拦截：' + r.json.rule);
  if (r.json.code != null && r.json.code !== 0) {
    throw new Error('远端 exec 失败(' + r.json.code + ')：' + String(r.json.stderr || '').slice(0, 200));
  }
  const out = String(r.json.stdout || '');
  const i = out.indexOf(SEP);
  if (i < 0) throw new Error('远端输出里没有分隔符（xgeo 看板不可达？）');
  const project = JSON.parse(out.slice(0, i).trim());
  const publish = JSON.parse(out.slice(i + SEP.length).trim());
  return { project, publish };
}

async function fetchPayload({ slug, base, token, server }) {
  const slugOk = safeSlug(slug);
  const tk = token || process.env.XGEO_TOKEN || '';
  const bs = base || process.env.XGEO_BASE || '';
  let firstErr = null;
  if (tk) {
    try {
      return await viaDirect(bs || 'http://127.0.0.1:8765', tk, slugOk);
    } catch (e) { firstErr = e; }
  }
  try {
    return await viaRemote(server || DEFAULT_SERVER, slugOk);
  } catch (e) {
    const m = firstErr ? firstErr.message + '；远控也失败：' + e.message : e.message;
    throw new Error(m);
  }
}

function summarize(project, publish) {
  const audit = project.audit || {};
  const tasks = project.tasks || [];
  const byStatus = {};
  for (const t of tasks) {
    const s = t.status || 'unknown';
    byStatus[s] = (byStatus[s] || 0) + 1;
  }
  const a = project.analytics || {};
  const health = a.health || {};
  const trend = a.trend || [];
  const engines = (a.engines || []).map((e) => ({
    platform: e.platform, label: e.label, samples: e.samples,
    mention: e.mention, cite_share: e.cite_share,
  }));
  const recs = (publish && publish.records) || [];
  const recByState = {};
  let pubWithUrl = 0;
  for (const r of recs) {
    const s = r.state || '';
    recByState[s] = (recByState[s] || 0) + 1;
    if (r.state === 'published' && r.url) pubWithUrl++;
  }
  const bp = project.blueprint || null;
  const verify = (project.verify_history || []).slice(-1)[0] || null;
  const brand = project.brand || {};
  return {
    slug: project.slug,
    brand: brand.name || project.slug,
    site: brand.site || '',
    market: project.market || '',
    audit: {
      avg_score: audit.avg_score,
      page_count: audit.page_count,
      grade_distribution: audit.grade_distribution || {},
    },
    tickets: {
      total: tasks.length,
      by_status: byStatus,
      auto_verifiable: tasks.filter((t) => (t.acceptance || {}).type === 'auto').length,
    },
    verify_latest: verify,
    sampling: {
      latest_date: a.latest_date || null,
      sample_stats: a.sample_stats || null,
      health: { score: health.score, subs: health.subs || {} },
      trend,
      engines,
    },
    monitor: a.monitor || null,
    blueprint: bp ? (bp.coverage || null) : null,
    publish: { total: recs.length, by_state: recByState, published_with_url: pubWithUrl },
    deliverables: project.deliverables_files || [],
  };
}

function pct(v) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  return Number.isFinite(n) ? (Math.round(n * 1000) / 10) + '%' : '—';
}

function formatText(s) {
  const L = [];
  L.push(`GEO 报告 · ${s.brand}${s.site ? ' · ' + s.site : ''}`);
  L.push('');
  const a = s.audit;
  const grades = Object.entries(a.grade_distribution || {}).map(([k, v]) => `${k}×${v}`).join(' ') || '—';
  L.push(`  体检  均分 ${a.avg_score != null ? a.avg_score : '—'} · ${a.page_count != null ? a.page_count : '—'} 页 · ${grades}`);
  const ts = Object.entries(s.tickets.by_status || {}).map(([k, v]) => `${k} ${v}`).join(' / ') || '—';
  L.push(`  工单  ${s.tickets.total} 条（${ts}）· 可自动验收 ${s.tickets.auto_verifiable}`);
  if (s.verify_latest) {
    const v = s.verify_latest;
    L.push(`  验收  ${v.date}：通过 ${v.pass} / 未达标 ${v.fail} / 待人工 ${v.manual}`);
  } else {
    L.push('  验收  还没有验收记录');
  }
  const sm = s.sampling;
  if (sm.latest_date) {
    const ss = sm.sample_stats || {};
    L.push(`  采样  ${sm.latest_date} · 有效 ${ss.valid != null ? ss.valid : '—'} / 采集 ${ss.collected != null ? ss.collected : '—'}`);
    const h = sm.health || {};
    const hs = h.subs || {};
    L.push(`  健康分 ${h.score != null ? h.score : '—'} · 提及 ${pct(hs.mention)} · 引用 ${pct(hs.cite)} · 渠道 ${pct(hs.channel)} · 内容 ${pct(hs.content)}`);
    if ((sm.trend || []).length) {
      const t = sm.trend[sm.trend.length - 1];
      L.push(`  趋势  ${sm.trend.length} 期 · 最近 ${t.date} 提及 ${pct(t.mention)} · ${t.samples || 0} 样本`);
    }
    const eng = (sm.engines || []).filter((e) => e.samples).map((e) => `${e.label || e.platform} ${e.samples} 样本 ${pct(e.mention)}`);
    if (eng.length) L.push('  引擎  ' + eng.join(' · '));
  } else {
    L.push('  采样  还没有采样数据');
  }
  const p = s.publish;
  if (p.total) {
    const st = Object.entries(p.by_state).map(([k, v]) => `${k} ${v}`).join(' · ');
    L.push(`  发布  记录 ${p.total} · ${st}（已发布带链接 ${p.published_with_url}）`);
  } else {
    L.push('  发布  还没有发布记录');
  }
  if (s.blueprint) {
    const b = s.blueprint;
    L.push(`  蓝图  渠道覆盖 ${b.channel_covered}/${b.channel_total} · 内容 ${b.content_done}/${b.content_total} 已成稿`);
  }
  if (s.monitor && s.monitor.every_days) {
    L.push(`  周期复跑  每 ${s.monitor.every_days} 天 · 下次 ${s.monitor.next_run || '—'}`);
  } else {
    L.push('  周期复跑  未开启');
  }
  if ((s.deliverables || []).length) L.push('  交付物  ' + s.deliverables.join(' / '));
  return L.join('\n');
}

async function report(opts = {}) {
  const slug = opts.slug || DEFAULT_SLUG;
  try {
    const { project, publish } = await fetchPayload({
      slug,
      base: opts.base || '',
      token: opts.token || '',
      server: opts.server || DEFAULT_SERVER,
    });
    const summary = summarize(project, publish);
    const text = formatText(summary);
    let outFile = '';
    if (opts.outFile) {
      const f = String(opts.outFile);
      fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true });
      fs.writeFileSync(f, text + '\n', 'utf8');
      outFile = f;
    }
    return { ok: true, summary, text, outFile };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

module.exports = { report, summarize, formatText, fetchPayload, DEFAULT_SLUG, DEFAULT_SERVER };
