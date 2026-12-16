'use strict';

// workflow 运行适配层：给 MCP 工具/其他入口复用 CLI 的同一套 deps。
// 只做路径/配置解析和调用现有模块（publish CLI 子进程、publisher API、platformstate、flowdoctor）。

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const userconfig = require('./userconfig');
const secrets = require('./secrets');
const publisherlib = require('./publisher');
const platformstate = require('./platformstate');
const flowdoctor = require('./flowdoctor');
const workflowconfig = require('./workflowconfig');
const formats = require('./formats');
const publishflow = require('./publishflow');
const publishledger = require('./publishledger');

function parseOut(txt) {
  const t = String(txt || '').trim();
  try { return JSON.parse(t); } catch (_) {}
  const i = t.indexOf('{'); const j = t.lastIndexOf('}');
  if (i >= 0 && j > i) { try { return JSON.parse(t.slice(i, j + 1)); } catch (_) {} }
  return null;
}

function verifyUrl(url, title) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.get({
        protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search, timeout: 12000, headers: { 'user-agent': 'Mozilla/5.0 srvprice-client' },
      }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 300000) body += c; });
        res.on('end', () => {
          const statusOk = res.statusCode >= 200 && res.statusCode < 400;
          const needle = String(title || '').slice(0, 12);
          const titleOk = !needle || body.includes(needle);
          resolve({ ok: statusOk && titleOk, http_status: res.statusCode, final_url: res.responseUrl || url, title_matched: titleOk });
        });
      });
      req.on('error', () => resolve({ ok: false, http_status: null }));
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, http_status: null }); });
    } catch (_) { resolve({ ok: false, http_status: null }); }
  });
}

function flowFor(platform) {
  const uDir = flowdoctor.userFlowsDir();
  const pDir = flowdoctor.packageFlowsDir();
  return fs.existsSync(path.join(uDir, platform + '.publish.json'))
    ? flowdoctor.readFlow(uDir, platform) : flowdoctor.readFlow(pDir, platform);
}

function buildDeps({ accountId = 'default', binPath = path.join(__dirname, '..', 'bin', 'srvprice-client.js'), waitTimeoutSec = 240 } = {}) {
  const pubBase = ((userconfig.load() || {}).publisher || {}).base_url || 'https://pub.xgeo.asia';
  const fetchJobs = async (ids) => {
    const session = secrets.getPublisherSession();
    if (!session) return [];
    let rows;
    try { rows = await publisherlib.listJobs(session.base_url || pubBase, session.token, { limit: 300 }); }
    catch (_) { return []; }
    const arr = Array.isArray(rows) ? rows : (rows.jobs || []);
    const want = new Set(ids || []);
    return want.size ? arr.filter((j) => want.has(j.id)) : arr;
  };
  return {
    accountId,
    getAuth: async (platform) => {
      const rec = platformstate.get(platform, accountId, { maxAgeMs: 5 * 60 * 1000 });
      if (!rec) return { logged_in: null, reason: 'not_probed', detail: '登录态未探测：先运行 srvprice-client platforms probe' };
      return { logged_in: rec.logged_in, reason: rec.reason, detail: rec.reason === 'login_wall' ? '未登录：请在专用 Chrome 登录 ' + platform : null };
    },
    getFlow: async (platform) => flowFor(platform),
    submit: async (req) => {
      const file = req.file || '';
      if (!file) return { ok: false, error: '缺文章文件' };
      const argv = [binPath, 'publish', '--file', file, '--account-id', req.account_id || accountId,
        '--wait', '--wait-timeout', String(waitTimeoutSec), '--json'];
      if (req.platforms && req.platforms.length) argv.push('--platforms', req.platforms.join(','));
      if (req.draft_only) argv.push('--draft-only');
      if (req.tags && req.tags.length) argv.push('--tags', req.tags.join(','));
      if (req.category) argv.push('--category', req.category);
      if (req.cover_url) argv.push('--cover', req.cover_url);
      const r = spawnSync(process.execPath, argv, { encoding: 'utf8', timeout: 600000, env: process.env, windowsHide: true });
      const j = parseOut((r.stdout || '') + '\n' + (r.stderr || ''));
      if (!j) return { ok: false, error: 'publish 输出无法解析：' + String(r.stderr || r.stdout || '').slice(0, 200) };
      try {
        const sess = secrets.getPublisherSession();
        if (sess && j.article_id) {
          const rows = await publisherlib.listJobs(sess.base_url || pubBase, sess.token, { limit: 300 });
          const arr = Array.isArray(rows) ? rows : (rows.jobs || []);
          const ids = new Set((j.jobs || []).map((x) => x.id));
          const mine = arr.filter((x) => ids.has(x.id) || x.article_id === j.article_id);
          if (mine.length) j.jobs = mine;
        }
      } catch (_) {}
      return j;
    },
    verifyUrl: (url, title) => verifyUrl(url, title || ''),
    pollJobs: fetchJobs,
  };
}

// 解析 MCP/CLI 传入的 workflow 参数：未显式给出的用 workflow.json 默认值；date/--today 解析当天文章。
function resolveOptions(args = {}) {
  const cfg = workflowconfig.load();
  const useCfg = args.today === true || !!args.date;
  const dateStr = String(args.date || workflowconfig.todayStr());
  let file = String(args.file || '');
  if (!file && useCfg) file = workflowconfig.resolveArticleFile(cfg, dateStr);
  if (!file && !args.resume) {
    // 没有显式文件时按配置当天文章兜底
    file = workflowconfig.resolveArticleFile(cfg, dateStr);
  }
  let platforms = Array.isArray(args.platforms)
    ? args.platforms.slice()
    : String(args.platforms || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!platforms.length && cfg.platforms.length) platforms = cfg.platforms.slice();
  if (!platforms.length) {
    const m = formats.matrix().platforms || {};
    for (const [id, v] of Object.entries(m)) if (v && v.mcp_route) platforms.push(id);
  }
  const tags = Array.isArray(args.tags)
    ? args.tags.slice()
    : (args.tags ? String(args.tags).split(',').map((s) => s.trim()).filter(Boolean) : cfg.tags.slice());
  const publish = args.publish != null ? !!args.publish : cfg.publish !== false;
  return {
    file,
    date: dateStr,
    platforms,
    publish,
    tags,
    category: args.category != null ? String(args.category) : cfg.category,
    cover_url: args.cover_url != null ? String(args.cover_url) : cfg.cover_url,
    account_id: args.account_id || cfg.account_id || 'default',
    dryRun: args.dry_run === true || args.dryRun === true,
  };
}

async function runWorkflow(args = {}) {
  const cfg = workflowconfig.load();
  const accountId = args.account_id || cfg.account_id || 'default';
  const deps = buildDeps({ accountId });
  const opts = resolveOptions(args);
  if (args.resume) {
    return publishflow.resume(String(args.resume), { publish: args.publish != null ? !!args.publish : undefined, force: args.force === true }, deps);
  }
  return publishflow.run(opts, deps);
}

module.exports = { buildDeps, resolveOptions, runWorkflow, verifyUrl, flowFor };
