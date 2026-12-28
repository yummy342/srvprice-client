'use strict';

// publisher 外部 worker：领取 MCP 渠道任务 → 本机 Chrome 扩展建草稿 → 桥接点发布。
// 依赖全部注入，便于测试（pub / mcp / bridge / loadFlow / verifyUrl）。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const formats = require('./formats');
const flowhealth = require('./flowhealth');
const platformstate = require('./platformstate');
const publishpolicy = require('./publishpolicy');
const jobmarkers = require('./jobmarkers');

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

// publisher 渠道名 → CSDN 同步助手平台 id（默认同名）。
function extPlatform(job, cfgs) {
  const cfg = (cfgs || {})[job && job.platform] || {};
  return String(cfg.mcp_id || (job && job.platform) || '');
}

function idempotencyKey(articleId, platforms, contentHash) {
  const ps = [...new Set(platforms)].sort().join('|');
  // 内容变了必须换键：MCP 服务端同键会直接返回上次的（可能是失败）结果，
  // 改了标题/正文/封面后不换键会一直复用旧错误（2026-11-27 实测）。
  const seed = ps + '|' + String(contentHash || '');
  return ('mcp-' + articleId + '-' + sha1(seed).slice(0, 12)).slice(0, 128);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isAuthed(r) {
  if (r === true) return true;
  if (!r || typeof r !== 'object') return false;
  if (r.authenticated === true || r.loggedIn === true || r.logged_in === true) return true;
  if (r.success === true || r.ok === true) return true;
  if (r.auth && typeof r.auth === 'object') return isAuthed(r.auth);
  return false;
}

function resultOf(task, platform) {
  const t = task || {};
  const candidates = [];
  if (Array.isArray(t.results)) candidates.push(...t.results);
  else if (t.results && typeof t.results === 'object') candidates.push(...Object.values(t.results));
  if (Array.isArray(t.platformResults)) candidates.push(...t.platformResults);
  if (t.result && typeof t.result === 'object') {
    if (t.result[platform]) candidates.push(t.result[platform]);
    if (Array.isArray(t.result.results)) candidates.push(...t.result.results);
  }
  const hit = candidates.find((r) => r && (r.platform === platform || r.platformId === platform));
  if (hit) return hit;
  if (t[platform] && typeof t[platform] === 'object') return t[platform];
  if (t.success !== undefined || t.articleUrl || t.error) return t;
  return null;
}

function taskDone(task, platforms) {
  const t = task || {};
  if (t.status === 'completed' || t.status === 'failed') return true;
  return platforms.every((p) => {
    const r = resultOf(t, p);
    return r && (r.success !== undefined || r.error !== undefined);
  });
}

function taskFailedRetryable(task) {
  return !!(task && (task.retryable === true || task.retryable === 'true'));
}

// 单平台结果是否可重试：扩展侧把 retryable 放在 r.failure.retryable（如小红书的 Tab load timeout），
// 之前只看 r.retryable 顶层 → attempts=1 就直接 failed。
function resultRetryable(r, task) {
  if (taskFailedRetryable(task)) return true;
  if (!r) return false;
  if (r.retryable === true || r.retryable === 'true') return true;
  const f = r.failure;
  return !!(f && (f.retryable === true || f.retryable === 'true'));
}

function subst(value, vars) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k) =>
      (vars[k] === undefined ? '' : String(vars[k])));
  }
  if (Array.isArray(value)) return value.map((v) => subst(v, vars));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = subst(value[k], vars);
    return out;
  }
  return value;
}

function loadFlowFile(flowsDir, platform) {
  const file = path.join(flowsDir || '', platform + '.publish.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return null;
  }
}

async function defaultVerifyUrl(url) {
  const http = require('http');
  const https = require('https');
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = mod.get({
      protocol: u.protocol, hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, timeout: 15000,
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function waitTask(opts, key, platforms) {
  const deadline = Date.now() + (opts.taskTimeoutMs || 10 * 60 * 1000);
  let last = null;
  while (Date.now() < deadline) {
    await (opts.sleep || sleep)(5000);
    try {
      last = await opts.mcp.getSyncTask(key);
    } catch (e) {
      opts.log('[mcp] getSyncTask 失败：' + e.message);
      continue;
    }
    if (taskDone(last, platforms)) return last;
  }
  return last;
}

async function closeTabs(bridge, ids) {
  const uniq = [...new Set((ids || []).filter((x) => Number.isFinite(Number(x))))]
    .map(Number);
  if (!uniq.length) return false;
  try {
    await bridge.exec({
      step_id: 'close-tabs',
      do: { action: 'close', tab_ids: uniq },
      verify: { text: '' },
      fail_when: {},
    }, 15000);
    return true;
  } catch (e) {
    return false;
  }
}

// 跟踪本次 flow 打开过的 tab（detail 里的 new_tab:<id>/tab:<id>），
// 只关闭自己开的，绝不批量 query。
function trackTabs(bridge) {
  const opened = [];
  const wrapped = Object.assign({}, bridge, {
    exec: async (step, timeoutMs) => {
      const r = await bridge.exec(step, timeoutMs);
      const m = /(?:^|\s)new_tab:(\d+)/.exec(String((r && r.detail) || ''));
      if (m) opened.push(Number(m[1]));
      return r;
    },
  });
  return { opened, bridge: wrapped };
}

async function ensureAuth(platform, cfg, opts) {
  if (Array.isArray(opts.trustAuth) && opts.trustAuth.includes(platform)) return true;
  const account = (Array.isArray(opts.accountIds) && opts.accountIds[0]) || 'default';
  const persist = !(process.env.NODE_TEST_CONTEXT && !process.env.SRVPRICE_CLIENT_HOME);
  const ttlMs = opts.authCacheMs != null ? opts.authCacheMs : 5 * 60 * 1000;
  let authedNow = false;
  let probed = false;
  if (persist) {
    try {
      const cached = platformstate.get(platform, account, { maxAgeMs: ttlMs });
      if (cached && cached.reason !== 'infra_error' && cached.logged_in !== undefined) {
        authedNow = cached.logged_in === true;
        probed = true;
      }
    } catch (_) {}
  }
  if (!probed) {
    let r;
    try {
      r = await opts.mcp.checkAuth(platform);
    } catch (e) {
      if (persist) {
        try { platformstate.recordProbeResult(platform, account, { error: 'infra_error', message: e.message }, { source: 'mcp.checkAuth' }); } catch (_) {}
      }
      throw e;
    }
    authedNow = isAuthed(r);
    if (persist) {
      try { platformstate.recordProbeResult(platform, account, r, { source: 'mcp.checkAuth' }); } catch (_) {}
    }
  }
  if (authedNow) {
    if (typeof opts.onHumanAction === 'function') {
      try { opts.onHumanAction({ kind: 'login', platform, resolved: true }); } catch (_) {}
    }
    return true;
  }
  opts.log(`[mcp] ${platform} 未登录，打开登录页：${cfg.login_url || ''}`);
  // 把「需要登录」作为 human_action 暴露给 status/skill；登录成功后清掉。
  if (typeof opts.onHumanAction === 'function') {
    try {
      opts.onHumanAction({
        kind: 'login', platform,
        message: `请在 Chrome 里登录 ${cfg.name || platform}`,
        url: cfg.login_url || '',
      });
    } catch (_) {}
  }
  const loginTabs = [];
  if (cfg.login_url) {
    const openRes = await opts.bridge.exec({
      step_id: 'open-login-' + platform,
      do: { action: 'open', url: cfg.login_url, new_window: true },
      verify: { text: '' },
      fail_when: {},
    }, 45000);
    const m = /new_tab:(\d+)/.exec(String((openRes && openRes.detail) || ''));
    if (m) loginTabs.push(Number(m[1]));
  }
  const step = {
    step_id: 'login-' + platform,
    login_wall: {
      message: `请在浏览器完成 ${cfg.name || platform} 登录，完成后自动继续`,
      timeout_ms: opts.loginTimeoutMs || 600000,
      auto: { text: '', timeout_ms: opts.loginTimeoutMs || 600000 },
    },
  };
  // 登录门自动续跑：轮询 MCP checkAuth，而不是等人点按钮。
  const w = await opts.bridge.waitHuman(step, {
    reason: 'login_wall',
    autoCheck: async () => {
      try {
        const rr = await opts.mcp.checkAuth(platform);
        const okNow = isAuthed(rr);
        if (persist) { try { platformstate.recordProbeResult(platform, account, rr, { source: 'mcp.checkAuth' }); } catch (_) {} }
        return okNow;
      } catch (_) { return false; }
    },
  });
  if (!w || !w.ok) return false;   // 超时不关登录窗口（保留给人工继续登）
  let again = null;
  try { again = await opts.mcp.checkAuth(platform); } catch (_) { again = null; }
  const ok = isAuthed(again);
  if (persist && again) { try { platformstate.recordProbeResult(platform, account, again, { source: 'mcp.checkAuth' }); } catch (_) {} }
  if (ok) {
    // 登录成功 → 先把该平台 cookie 存进 cookie 包（cookies/accounts/<平台主账号>/state.json），
    // 下次掉登录可 cookies restore 回填。失败不影响本次继续。
    try {
      const saved = await saveCookiesAfterLogin(platform, cfg, opts);
      if (saved && saved.ok) {
        opts.log(`[mcp] ${platform} 登录成功，已保存 cookie 包（${saved.cookies} 条 → ${saved.account_id}）`);
      } else if (saved && saved.error) {
        opts.log(`[mcp] ${platform} 登录成功但 cookie 保存失败：${saved.error}`);
      }
    } catch (e) { opts.log(`[mcp] ${platform} cookie 保存异常：${e.message}`); }
  }
  if (ok && !opts.keepTabs) await closeTabs(opts.bridge, loginTabs);
  if (ok && typeof opts.onHumanAction === 'function') {
    try { opts.onHumanAction({ kind: 'login', platform, resolved: true }); } catch (_) {}
  }
  return ok;
}

// 登录成功后保存该平台的 cookie 包（与 `srvprice-client cookies save` 同一套逻辑）。
async function saveCookiesAfterLogin(platform, cfg, opts) {
  if (!opts || !opts.bridge || typeof opts.bridge.exec !== 'function') return { ok: false, error: 'no_bridge' };
  const cookiestore = require('./cookiestore');
  const conf = formats.platformConf(platform) || {};
  const loginUrl = String((cfg && cfg.login_url) || conf.login_url || '');
  const urls = loginUrl ? [loginUrl] : [];
  const domains = [];
  if (Array.isArray(conf.domains)) for (const d of conf.domains) if (d) domains.push(String(d));
  if (!domains.length && loginUrl) {
    try { domains.push(new URL(loginUrl).hostname.replace(/^www\./, '')); } catch (_) {}
  }
  if (!urls.length && !domains.length) return { ok: false, error: 'no_target' };
  let r;
  try {
    r = await opts.bridge.exec({
      step_id: 'cookies-save-' + platform,
      do: { action: 'cookies_export', urls, domains },
      verify: { text: '' }, fail_when: {},
    }, 120000);
  } catch (e) { return { ok: false, error: 'export_failed: ' + e.message }; }
  if (!r || !r.ok || !r.detail) return { ok: false, error: (r && r.error) || 'cookies_export_failed' };
  const cookies = r.detail.cookies || [];
  if (!cookies.length) return { ok: false, error: 'no_cookies' };
  const detected = cookiestore.detectPlatforms(cookies);
  const accountId = cookiestore.resolveAccountId(null, detected);
  if (!accountId) return { ok: false, error: 'no_account_id' };
  const prev = cookiestore.readState(accountId);
  const state = cookiestore.buildState({
    accountId, nodeId: cookiestore.resolveNodeId(), cookies, previous: prev.state,
  });
  const wrote = cookiestore.writeState(accountId, state);
  return { ok: true, account_id: accountId, cookies: cookies.length, file: wrote.file };
}

// 标题裁剪统一走 formats.clipTitle（码点安全），保留导出供旧调用方使用。
const clipTitle = formats.clipTitle;

// 已验证所有 mcp_route 平台都能接受「签名封面 URL」或「公网 cover_url」，
// 且草稿同步时也带封面，避免「需添加文章封面」。封面走签名 URL（/api/mcp/cover-signed/）不受 data URI 限制。
// 例外：NO_COVER_PLATFORMS 里的平台无条件不带封面（不论文章有没有公网 cover_url）。
// 2026-12-28: aliyun 不需要封面（publish-matrix requires.cover=false），且同步助手在阿里云编辑器里
// 上传封面等「重新上传」按钮 90s 超时 → aliyun 在集合里，建草稿/发布都跳过封面。
const NO_COVER_PLATFORMS = new Set(['aliyun']);

// 给同步助手一个带签名的封面 URL（服务端用 PUBLISHER_TOKEN 验签），
// 避免公开无鉴权接口，也避免把 Bearer 放进 URL。
function signedCoverUrl(base, aid) {
  // exp 按天取整：扩展的幂等指纹包含整个 article（含封面 URL），若 exp 精确到秒，
  // 同一任务重试时 URL 变化会被判成「不同的文章、平台或同步选项」而拒绝重试；
  // 按小时取整仍会跨整点时变化（2026-12-06 实测），故按 UTC 天取整。
  const DAY = 24 * 3600;
  const exp = Math.floor(Date.now() / 1000 / DAY) * DAY + 7 * DAY;
  const key = process.env.PUBLISHER_TOKEN || '';
  if (!key) return '';
  const sig = crypto.createHmac('sha256', key)
    .update(String(aid) + '.' + exp).digest('hex');
  return base + '/api/mcp/cover-signed/' + encodeURIComponent(aid)
    + '?exp=' + exp + '&sig=' + sig;
}

// 平台不接受相对图片路径（本地 assets/xxx.png），会把整篇判成「图片链接异常」。
// 做法：把本地配图读成 data URI（同步助手会处理 data:image 并上传到平台），
// 读不到的再丢掉，只保留 http(s) 图片。
function sanitizeMarkdown(md, localDir) {
  const mime = (p) => {
    const e = String(p).toLowerCase();
    if (e.endsWith('.png')) return 'image/png';
    if (e.endsWith('.webp')) return 'image/webp';
    if (e.endsWith('.gif')) return 'image/gif';
    return 'image/jpeg';
  };
  return String(md || '')
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m, alt, urlRaw) => {
      const url = String(urlRaw).trim();
      if (/^https?:\/\//i.test(url) || /^data:image\//i.test(url)) return m;
      // 本地相对路径：assets/xxx.png（也可能带前缀），只在给定目录里找同名文件
      const name = url.split('/').pop();
      if (!localDir || !name) return '';
      try {
        const fs = require('fs');
        const pathmod = require('path');
        const p = pathmod.join(localDir, 'assets', name);
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) return '';
        const b64 = fs.readFileSync(p).toString('base64');
        return `![${alt}](data:${mime(p)};base64,${b64})`;
      } catch (_) {
        return '';
      }
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 平台适配器对 data: URI 正文本图的处理不一致（B站/简书会静默丢图）。
// 同步前用 MCP 的 uploadImage 把图画到该平台，再把正文换成平台返回的 http URL。
async function uploadInlineImages(markdown, platform, opts) {
  const re = /!\[([^\]]*)\]\(data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)\)/g;
  const found = [...String(markdown || '').matchAll(re)];
  if (!found.length) return markdown;
  const cache = (opts._inlineImageCache = opts._inlineImageCache || new Map());
  let out = String(markdown);
  for (const m of found) {
    const [full, alt, mime, b64] = m;
    const cacheKey = platform + '|' + sha1(b64);
    try {
      let url = cache.get(cacheKey);
      if (!url) {
        const r = await opts.mcp.uploadImage(b64, mime, platform);
        url = String((r && (r.url || r.dataUrl
          || (r.data && (r.data.url || r.data.dataUrl)))) || '');
        if (url) cache.set(cacheKey, url);
      }
      if (/^https?:\/\//i.test(url)) {
        out = out.split(full).join('![' + alt + '](' + url + ')');
      } else {
        opts.log('[mcp] ' + platform + ' 图片上传未返回 URL，保留 data URI');
      }
    } catch (e) {
      opts.log('[mcp] ' + platform + ' 图片上传失败：' + e.message);
    }
  }
  return out;
}

// 从本地台账按 run_id 找文章目录（只在本机 worker 用；找不到就退化为去图）。
function localArticleDir(article) {
  const runId = String(((article || {}).meta || {}).run_id || '');
  if (!runId) return null;
  const ledger = process.env.XGEO_LOCAL_LEDGER
    || 'C:/project/article-local/drafts.json';
  try {
    const fs = require('fs');
    const data = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    const hit = (data.entries || []).find((e) => e.run_id === runId);
    return hit && hit.article_dir ? hit.article_dir : null;
  } catch (_) {
    return null;
  }
}

// 管线文章正文用 [[img:slot]] 标记 + meta.body_images 交给原生适配器插图；
// MCP 同步只吃 Markdown，这里按 body_images 把本地图片插回正文（随后
// sanitizeMarkdown 会转成 data URI）。正文已有同名图片时跳过，避免重复。
function withBodyImages(md, article) {
  const meta = article.meta || {};
  const items = Array.isArray(meta.body_images) ? meta.body_images : [];
  if (!items.length) return md;
  const bySlot = {};
  for (const it of (meta.images || [])) {
    if (it && it.slot_id) bySlot[it.slot_id] = it;
  }
  const present = new Set();
  for (const m of String(md || '').matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    const n = String(m[1]).split('/').pop();
    if (n) present.add(n);
  }
  let out = String(md || '');
  for (const im of items) {
    const info = bySlot[im.slot_id] || {};
    const rel = String(info.path || im.path || '').split('/').pop();
    if (!rel || present.has(rel)) continue;
    const alt = String(info.alt || '').replace(/[\r\n]+/g, ' ').trim();
    const line = `![${alt}](assets/${rel})`;
    const anchor = String(im.anchor || '').trim();
    let pos = -1;
    if (anchor && !anchor.startsWith('[[')) pos = out.indexOf(anchor);
    if (pos >= 0) {
      let end = out.indexOf('\n\n', pos);
      if (end < 0) end = out.length;
      out = out.slice(0, end) + '\n\n' + line + out.slice(end);
    } else {
      const faq = out.indexOf('## 常见问题');
      if (faq >= 0) out = out.slice(0, faq).replace(/\n*$/, '') + '\n\n' + line + '\n\n' + out.slice(faq);
      else out = out.replace(/\n*$/, '') + '\n\n' + line + '\n';
    }
    present.add(rel);
  }
  return out;
}

async function buildArticle(article, cfgs, platforms, opts, includeCover = true, format = 'markdown',
                            titleMaxOverride) {
  // syncGroup 已按 publisher 平台算过 titleMax；这里不要用 MCP id 去查 cfgs
  // （wechat ↔ wechat_draft 这类映射会查空，退化成 100）。
  const titleMax = Number(titleMaxOverride) ||
    Math.min(...platforms.map((p) => Number((cfgs[p] || {}).title_max) || 100));
  const meta = article.meta || {};
  let markdown = sanitizeMarkdown(withBodyImages(article.body_md, article),
                                  localArticleDir(article));
  // 纯文本平台（头条/百家号/小红书/微博…）不接受 Markdown 标记。
  if (format === 'plain') markdown = formats.markdownToPlain(markdown);
  const art = {
    title: formats.clipTitle(article.title, titleMax),
    markdown,
  };
  const tags = Array.isArray(meta.tags) ? meta.tags : null;
  if (tags) art.tags = tags;
  if (meta.category) art.category = String(meta.category);
  if (!includeCover) {
    // 明确跳过封面上传
  } else if (article.cover_url && /^https?:\/\//.test(article.cover_url)) {
    art.cover = article.cover_url;
  } else if (article.cover_path && article.id) {
    // 同步助手的封面上传对 data URI 会静默失败；给一个签名 URL 让它自己拉。
    const base = String((opts.pub && opts.pub.baseUrl) || '').replace(/\/+$/, '');
    if (base) art.cover = signedCoverUrl(base, article.id);
  } else if (opts.pub && opts.fetchCover !== false) {
    try {
      const c = await opts.pub.fetchCover(article.id);
      if (c && c.buffer && c.buffer.length <= 2 * 1024 * 1024) {
        art.cover = 'data:' + c.contentType + ';base64,' + c.buffer.toString('base64');
      }
    } catch (_) { /* 封面缺失不阻断草稿 */ }
  }
  return art;
}

function noteForbiddenCandidate(platform, text) {
  const file = path.join(__dirname, '..', 'data', 'forbidden_candidates.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let data = { updated_at: new Date().toISOString(), items: [] };
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { /* 首次 */ }
    const msg = String(text || '').slice(0, 200);
    const key = platform + '|' + msg;
    data.items = data.items || [];
    if (!data.items.some((x) => x.key === key)) {
      data.items.push({ key, platform, text: msg, at: new Date().toISOString() });
      data.items = data.items.slice(-200);
      data.updated_at = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    }
  } catch (_) { /* 候选词表写失败不影响发布 */ }
}

async function report(opts, job, outcome, extra = {}) {
  // 失败分类只做归因：login→开登录窗、forbidden→进违禁候选词表、network→退避、
  // platform_changed→能力降级（由监控页与告警消费）。
  if (outcome === 'failed' || outcome === 'needs_human') {
    const msg = extra.note || (extra.raw && extra.raw.error) || '';
    const failure = require('./failure').classify(msg);
    extra.raw = Object.assign({}, extra.raw || {}, { failure });
    if (failure.kind === 'forbidden') noteForbiddenCandidate(job.platform, msg);
    if (outcome === 'needs_human') {
      const ha = require('./humanactions');
      const kind = (extra.raw.human_action && extra.raw.human_action.kind) || ha.classify(msg);
      const url = (extra.raw.human_action && extra.raw.human_action.url) || extra.raw.draftUrl || '';
      extra.raw = Object.assign(extra.raw, {
        code: extra.raw.reason || kind,
        human_action: Object.assign(
          { kind, platform: job.platform, message: msg || '需要人工处理', url },
          extra.raw.human_action || {}
        ),
      });
    }
  }
  if (extra.note && !(extra.raw && extra.raw.reason_code)) {
    extra.raw = Object.assign({}, extra.raw || {}, { reason_code: publishpolicy.classifyReason(extra.note) });
  }
  const payload = Object.assign({ worker_id: opts.workerId, outcome }, extra);
  try {
    await opts.pub.result(job.id, payload);
    try { jobmarkers.set(job.id, outcome, { platform: job.platform, note: extra.note || '' }); } catch (_) {}
    opts.log(`[mcp] ${job.platform} → ${outcome}`);
    return true;
  } catch (e) {
    opts.log(`[mcp] ${job.platform} 回填失败：${e.message}`);
    return false;
  }
}

// 已验证可自动发布的平台（简书：直接点「发布文章」即发，不需要 debugger）。
// 其他平台默认仍只建草稿；--auto-publish 可全开，--draft-only 可强制草稿。
// MANUAL_ONLY：缺封面确认/平台流程不适合无人值守的平台，即使 --auto-publish 也不点发布。
const DEFAULT_AUTO_PUBLISH = publishpolicy.DEFAULT_AUTO_PUBLISH;
// oschina：2026-11-30 用户要求「只建草稿、永不自动发布」——点发布会被平台
// 内容安全判「内容异常」，反复自动重试反而触发风控。留草稿给人工处理。
const MANUAL_ONLY = publishpolicy.MANUAL_ONLY;

// 连续失败的 flow 降级成 draft（只改用户副本；包内 flows/ 不动）。
function downgradeFlow(opts, platform, flow, reason) {
  const dir = opts.flowsDir;
  if (!dir) return false;
  const file = path.join(dir, platform + '.publish.json');
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur.status !== 'active') return false;
    cur.status = 'draft';
    cur.downgraded_at = new Date().toISOString();
    cur.downgraded_reason = String(reason || '').slice(0, 200);
    fs.writeFileSync(file, JSON.stringify(cur, null, 2) + '\n');
    opts.log(`[flow] ${platform} 连续失败，已降级为 draft：${reason}`);
    return true;
  } catch (_) {
    return false;
  }
}

async function publishFromDraft(platform, cfg, articleUrl, title, job, opts, coverUrl, meta = {}) {
  // 按篇 opt-out：产品线首篇等场景显式传 false，未被设置的旧稿保持原行为。
  if (opts.articleAutoPublish === false) return { ok: false, reason: 'draft_only' };
  const deny = publishpolicy.autoPublishReason(platform, opts);
  if (deny) return { ok: false, reason: deny };
  // 没有 publish flow 的平台本来就只建草稿，重试时不该判成 needs_human。
  const flow = (opts.loadFlow || ((p) => loadFlowFile(opts.flowsDir, p)))(platform);
  if (!flow) return { ok: false, reason: 'no_flow' };
  // status=draft 的 flow 只允许用 `flow run` 手工测，不能被 worker 自动跑。
  if (flow.status !== 'active') return { ok: false, reason: 'flow_not_active' };
  if (Number(job.attempts) > 1 && !opts.forceRepublish) {
    const prev = jobmarkers.get(job.id);
    const prevOutcome = prev && prev.outcome;
    // 上一次只是 requeue（同步瞬态失败，没点过发布）时允许重试自动发布；
    // 其余（已点过发布或没有标记无法判断）仍转人工，避免重复帖。
    if (prevOutcome !== 'requeue') {
      return { ok: false, reason: 'retry_needs_human', detail: '重试任务不自动点发布，避免重复' };
    }
  }
  const runFlow = opts.runFlow;
  if (!runFlow) return { ok: false, reason: 'no_runner' };
  try { jobmarkers.set(job.id, 'publish_clicked', { platform, at: new Date().toISOString() }); } catch (_) {}
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const replaced = subst(flow, {
    url: articleUrl, title: title || '',
    cover: coverUrl || '', cover_url: coverUrl || '',
    category: meta.category || '',
    tag: tags[0] || '',
    tags: tags.join(','),
  });
  // 只跟踪本 flow 自己打开的 tab；发布成功后关闭，失败/人机门保留给人工看。
  const tracker = trackTabs(opts.bridge);
  const timeoutMs = Number(opts.jobTimeoutMs) || 15 * 60 * 1000;
  const controller = new AbortController();
  let timer = null;
  const res = await Promise.race([
    runFlow(replaced, {
      bridge: tracker.bridge,
      waitHuman: (step, ctx) => opts.bridge.waitHuman(step, ctx),
      signal: controller.signal,
      onEvent: (ev) => opts.log('[flow] ' + (ev.type || '') + ' ' + (ev.step_id || '')),
    }).catch((e) => ({ ok: false, reason: 'flow_failed', detail: e.message, thrown: true })),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch (_) {}
        resolve({ ok: false, reason: 'job_timeout', stoppedAt: 'timeout' });
      }, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  const flowId = flow.id || (platform + '.publish');
  const flowVersion = flow.version || 1;
  if (!res || !res.ok) {
    const reason = (res && res.reason) || 'flow_failed';
    try {
      const h = flowhealth.failure(flowId, flowVersion, { reason, stoppedAt: res && res.stoppedAt });
      if (flowhealth.shouldDowngrade(h) && opts.mutableFlows) {
        downgradeFlow(opts, platform, flow, reason);
      }
    } catch (_) { /* 记账失败不影响回填 */ }
    return {
      ok: false,
      reason: reason === 'job_timeout' ? 'job_timeout' : 'flow_failed',
      detail: res && (res.reason || res.stoppedAt),
    };
  }
  try { flowhealth.success(flowId, flowVersion); } catch (_) {}
  const re = cfg.article_url_re ? new RegExp(cfg.article_url_re) : null;
  const deadline = Date.now() + (opts.publishWaitMs || 60000);
  while (Date.now() < deadline) {
    await (opts.sleep || sleep)(2000);
    const r = await opts.bridge.exec({
      step_id: 'report', do: { action: 'report' }, verify: { text: '' }, fail_when: {},
    }, 15000);
    const url = (r && r.detail && r.detail.url) || '';
    if (url && re && re.test(url)) {
      const verify = opts.verifyUrl || defaultVerifyUrl;
      const ok = await verify(url);
      if (!opts.keepTabs) await closeTabs(opts.bridge, tracker.opened);
      return { ok: true, url, verified: ok };
    }
  }
  return { ok: false, reason: 'publish_url_not_found' };
}

// 非自动发布渠道：把草稿页在新标签打开并保留，等人工点发布。
async function openDraftPage(platform, draftUrl, opts) {
  if (opts.openDrafts === false || !draftUrl) {
    return { opened: false, reason: opts.openDrafts === false ? 'disabled' : 'no-url' };
  }
  try {
    const r = await opts.bridge.exec({
      step_id: 'open-draft-' + platform,
      do: { action: 'open', url: draftUrl, new_tab: true },
      verify: { text: '' },
      fail_when: {},
    }, 60000);
    return { opened: !!(r && r.ok), detail: (r && (r.detail || r.error)) || '' };
  } catch (e) {
    return { opened: false, detail: e.message };
  }
}

async function processBatch(payload, opts) {
  const article = payload.article || {};
  const jobs = (payload.batch && payload.batch.jobs) || [];
  const cfgs = payload.platform_configs || {};
  if (!article.id || !jobs.length) return { processed: 0 };

  const leaseSec = Number(opts.leaseSeconds) || 600;
  // 心跳至少每 lease/3 一次，避免长任务在租约到期前没有续约；上限 60s。
  const hbMs = opts.heartbeatMs || Math.max(15000, Math.min(60000, Math.floor(leaseSec * 1000 / 3)));
  const heartbeat = setInterval(async () => {
    try {
      await opts.pub.heartbeat({
        worker_id: opts.workerId, job_ids: jobs.map((j) => j.id),
        lease_seconds: leaseSec,
      });
    } catch (e) {
      opts.log('[mcp] heartbeat 失败：' + e.message);
    }
  }, hbMs);
  if (heartbeat.unref) heartbeat.unref();

  const authed = [];
  try {
    for (const j of jobs) {
      const cfg = cfgs[j.platform] || {};
      const xp = extPlatform(j, cfgs);
      let ok = false;
      let authError = null;
      try { ok = await ensureAuth(xp, cfg, opts); }
      catch (e) { authError = e; opts.log(`[mcp] ${j.platform} 登录检查失败：${e.message}`); }
      if (ok) { authed.push(j); continue; }
      if (authError) {
        await report(opts, j, 'requeue', {
          note: `执行端不可用：${String(authError.message || authError).slice(0, 160)}`,
          raw: { infra_error: String(authError.message || authError).slice(0, 300) },
        });
        continue;
      }
      await report(opts, j, 'needs_human', {
        note: `${cfg.name || j.platform} 未登录（本机 Chrome）`,
        raw: { actionRequired: 'login', reason_code: 'login_required', editor_url: (formats.platformConf(j.platform) || {}).editor_url || '' },
      });
    }
    if (!authed.length) return { processed: jobs.length };

    // 不同平台的标题上限/正文格式不同（小红书 20、头条/抖音 30 且纯文本、知乎 100…）。
    // MCP 一次只接受一个标题和一份正文，所以按 title_max + format 分组同步。
    const groups = new Map();
    // 正文图是 data URI 时各平台要先各自上传（URL 平台相关），只能一平台一组。
    const hasInlineImages = /data:image\//i.test(String(article.body_md || article.markdown || ''))
      || (Array.isArray((article.meta || {}).body_images)
        && (article.meta.body_images || []).length > 0);
    for (const j of authed) {
      const conf = formats.platformConf(j.platform) || {};
      const tm = Number((cfgs[j.platform] || {}).title_max || conf.title_max) || 100;
      const format = conf.format === 'plain' ? 'plain' : 'markdown';
      const xp = extPlatform(j, cfgs);
      // NO_COVER_PLATFORMS 里的平台无条件跳过封面；其他平台配了公开 cover_url 时照常带封面，
      // 避免「需添加文章封面」。
      const publicCover = /^https?:\/\//i.test(String(article.cover_url || ''));
      const forceNoCover = NO_COVER_PLATFORMS.has(xp) || NO_COVER_PLATFORMS.has(j.platform);
      const noCover = forceNoCover || !publicCover;
      const key = tm + '|' + format + '|' + (noCover ? '0' : '1')
        + (hasInlineImages ? '|' + xp : '');
      if (!groups.has(key)) groups.set(key, { tm, format, cover: !noCover, jobs: [] });
      groups.get(key).jobs.push(j);
    }
    for (const g of [...groups.values()].sort((a, b) => b.tm - a.tm)) {
      await syncGroup(article, g.jobs, cfgs, g.tm, g.cover, opts, g.format);
    }
    return { processed: jobs.length };
  } finally {
    clearInterval(heartbeat);
  }
}

// 一个 title_max 组：一次 MCP sync → 逐任务回填/发布。
async function syncGroup(article, authed, cfgs, titleMax, includeCover, opts, format = 'markdown') {
  const platforms = [...new Set(authed.map((j) => extPlatform(j, cfgs)))];
  const art = await buildArticle(article, cfgs, platforms, opts, includeCover, format, titleMax);
  // 封面用稳定标识（cover_path）参与哈希：签名 URL 每次不同，不能直接进哈希，
  // 否则每次重跑都会生成新任务、重复建草稿。
  const coverId = art.cover ? ('cover:' + (article.cover_path || article.id || '1')) : '';
  // 幂等键必须基于上传前的正文：上传返回的 CDN URL 可能随请求变化。
  const contentHash = sha1([art.title, art.markdown, coverId].join('\n'));
  const key = idempotencyKey(article.id, platforms, contentHash);
  if (platforms.length === 1) {
    art.markdown = await uploadInlineImages(art.markdown, platforms[0], opts);
  }
  opts.log(`[mcp] sync title<=${titleMax}${includeCover ? '' : ' 无封面'} ${platforms.join(',')} key=${key}`);
  let task = null;
  try { task = await opts.mcp.getSyncTask(key); } catch (_) { task = null; }
  // 失败但 retryable 的任务（如“预处理时没有可用 http 标签页”）也要重新 sync；
  // 否则 worker 会反复 requeue 同一错误直到 attempts 用尽。不可重试的失败绝不能重发
  // （可能已建草稿，扩展的 get() 会拒绝非 retryable 的重发）。
  const retryableFailure = !!(task && task.status === 'failed' && task.retryable === true);
  if (!task || !taskDone(task, platforms) || retryableFailure) {
    const retry = !!task; // 只有确实存在旧任务时才允许 retry
    try {
      await opts.mcp.syncArticle({
        idempotencyKey: key,
        platforms,
        retry,
        article: art,
      });
      task = await waitTask(opts, key, platforms);
    } catch (e) {
      opts.log('[mcp] sync 异常：' + e.message);
      try { task = await opts.mcp.getSyncTask(key); } catch (_) { task = null; }
    }
  }
  // 预处理要求有可用的 http(s) 标签页：只剩 about:blank 时整批会失败。
  // 这里自动开一个普通页面并重发一次，避免「预处理需要标签页」反复出现。
  if (task && task.status === 'failed' &&
      /HTTP\/HTTPS|标签页|tab/i.test(String(task.error || ''))) {
    try {
      await opts.bridge.exec({
        step_id: 'ensure_http_tab',
        do: { action: 'open', url: 'https://www.srvprice.com/', new_tab: true },
      }, 20000);
      opts.log('[mcp] 已补开 http 标签页，重试本组同步');
    } catch (_) {}
    try {
      await opts.mcp.syncArticle({ idempotencyKey: key, platforms, retry: true, article: art });
      task = await waitTask(opts, key, platforms);
    } catch (_) {}
  }

  // 瞬态失败先在同一个 job attempt 内退避重试，避免一次网络抖动被 publisher 记成 attempts=2，
  // 第二次再被 retry_needs_human 保护挡住自动发布。
  const transientTask = (t) => {
    if (!t) return false;
    if (t.status === 'failed' && (t.retryable === true || taskFailedRetryable(t))) return true;
    return authed.some((j) => {
      const rr = resultOf(t, extPlatform(j, cfgs)) || {};
      return rr.retryable === true;
    });
  };
  let internalTry = 0;
  while (task && transientTask(task) && internalTry < 2) {
    internalTry++;
    await (opts.sleep || sleep)(internalTry * 3000);
    opts.log('[mcp] 瞬态失败，同 attempt 内重试 #' + internalTry);
    try {
      await opts.mcp.syncArticle({ idempotencyKey: key, platforms, retry: true, article: art });
      task = await waitTask(opts, key, platforms);
    } catch (_) {}
  }

  if (!task) {
    for (const j of authed) {
      await report(opts, j, 'requeue', { note: 'MCP 任务状态未知，稍后重试' });
    }
    return;
  }

  const openEditorIfAny = async (platform) => {
    const conf = formats.platformConf(platform) || {};
    const editorUrl = conf.editor_url || conf.draft_url || '';
    if (!editorUrl || opts.openDrafts === false || !opts.bridge || typeof opts.bridge.exec !== 'function') return { editorUrl, opened: null };
    try {
      const res = await opts.bridge.exec({
        step_id: 'open_editor_' + platform,
        do: { action: 'open', url: editorUrl, new_tab: true },
        verify: { text: '' }, fail_when: {},
      }, 30000);
      return { editorUrl, opened: !!(res && res.ok), detail: (res && res.detail) || '' };
    } catch (e) { return { editorUrl, opened: false, detail: e.message }; }
  };

  for (const j of authed) {
    const xp = extPlatform(j, cfgs);
    const r = resultOf(task, xp) || {};
    const cfg = cfgs[j.platform] || {};
    if (r.actionRequired) {
      const ed = await openEditorIfAny(j.platform);
      await report(opts, j, 'needs_human', {
        note: String(r.actionRequired).slice(0, 500),
        raw: { actionRequired: r.actionRequired, task: r, reason_code: publishpolicy.classifyReason(r.actionRequired), editor_url: ed.editorUrl || '', editor_opened: ed.opened },
      });
      continue;
    }
    if (r.success === false || r.error) {
      const attempts = Number(j.attempts) || 1;
      const max = opts.maxAttempts || 3;
      if (resultRetryable(r, task) && attempts < max) {
        await report(opts, j, 'requeue', { note: String(r.error || 'MCP 失败，可重试'), raw: { error: r.error } });
      } else {
        const ed = await openEditorIfAny(j.platform);
        await report(opts, j, 'failed', {
          note: String(r.error || 'MCP 同步失败'),
          raw: { error: r.error, reason_code: publishpolicy.classifyReason(r.error || 'MCP 同步失败'), editor_url: ed.editorUrl || '', editor_opened: ed.opened },
        });
      }
      continue;
    }
    const draftUrl = r.articleUrl || r.url || '';
    if (!draftUrl) {
      await report(opts, j, 'drafted', { note: 'MCP 已同步，但未返回草稿链接', raw: r });
      continue;
    }
    let pub = { ok: false, reason: 'draft_only' };
    const pubOpts = Object.assign({}, opts, {
      articleAutoPublish: article.meta ? article.meta.auto_publish : undefined,
      // 按篇的 draft_only（publish --draft-only）必须和全局 --draft-only 等价，
      // 否则 active flow 会违背用户意图直接点发布。
      draftOnly: opts.draftOnly || !!(article.meta && article.meta.draft_only),
    });
    try {
      pub = await publishFromDraft(j.platform, cfg, draftUrl, art.title, j, pubOpts, art.cover,
        article.meta || {});
    } catch (e) {
      pub = { ok: false, reason: 'publish_error', detail: e.message };
    }
    if (pub.ok) {
      await report(opts, j, 'published', {
        url: pub.url, note: '发布成功 ' + pub.url,
        raw: { draftUrl, publishedUrl: pub.url, verified: !!pub.verified, mcp: r },
      });
      continue;
    }
    // 没自动发出去：把草稿页打开并保留，人工点发布
    const open = await openDraftPage(xp, draftUrl, opts);
    if (pub.reason === 'publish_url_not_found') {
      // 流程已点发布但没抓到公网链接（简书实测页面显示“已发布”，URL 留在 writer）。
      await report(opts, j, 'needs_human', {
        note: `已点击发布但未抓到公网链接：${draftUrl}；请到平台确认后回填 URL`
              + (open.opened ? '；页面已打开' : ''),
        raw: { draftUrl, reason: pub.reason, opened: open, mcp: r },
      });
    } else if (pub.reason === 'retry_needs_human') {
      await report(opts, j, 'needs_human', {
        note: `草稿已建：${draftUrl}；${pub.detail || '重试任务需人工确认后发布'}`
              + (open.opened ? '；页面已打开' : ''),
        raw: { draftUrl, reason: pub.reason, opened: open, mcp: r },
      });
    } else {
      await report(opts, j, 'drafted', {
        note: `草稿已建：${draftUrl}`
              + (pub.reason ? `（未自动发布：${pub.reason}）` : '')
              + (open.opened ? '；页面已打开，等待人工点发布' : ''),
        raw: { draftUrl, draftOnly: true, publish: pub, opened: open, mcp: r },
      });
    }
  }
}

let bridgeWasDown = false;

async function runOnce(opts) {
  const down = !!(opts.bridge && typeof opts.bridge.connected === 'function'
    && !opts.bridge.connected());
  if (down) {
    if (!bridgeWasDown && typeof opts.onHumanAction === 'function') {
      try {
        opts.onHumanAction({
          kind: 'authorization', platform: 'chrome',
          message: '浏览器扩展未连接，发布已暂停；恢复连接后自动继续',
          url: 'chrome://extensions',
        });
      } catch (_) {}
    }
    bridgeWasDown = true;
    return { ok: true, processed: 0, skipped: 'bridge_disconnected' };
  }
  if (bridgeWasDown) {
    bridgeWasDown = false;
    if (typeof opts.onHumanAction === 'function') {
      try { opts.onHumanAction({ kind: 'authorization', platform: 'chrome', resolved: true }); } catch (_) {}
    }
  }
  const payload = await opts.pub.claim({
    worker_id: opts.workerId,
    node_id: opts.nodeId || opts.workerId,
    version: opts.version || 'srvprice-client',
    lease_seconds: opts.leaseSeconds || 600,
    platforms: opts.platforms || null,
    account_ids: opts.accountIds && opts.accountIds.length ? opts.accountIds : null,
  });
  if (!payload || !payload.ok || !payload.batch) return { ok: true, processed: 0 };
  const r = await processBatch(payload, opts);
  return { ok: true, processed: r.processed, article_id: payload.batch.article_id };
}

async function loop(opts) {
  const intervalMs = Math.max(5, Number(opts.intervalSec) || 15) * 1000;
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  while (!stopping) {
    try {
      const r = await runOnce(opts);
      if (r.processed) opts.log(`[mcp] 本轮处理 ${r.processed} 个任务`);
    } catch (e) {
      opts.log('[mcp] 本轮失败：' + e.message);
    }
    if (opts.once) break;
    if (!stopping) await sleep(intervalMs);
  }
  return { ok: true, stopped: stopping };
}

module.exports = {
  runOnce, loop, processBatch, idempotencyKey, isAuthed, resultOf, loadFlowFile, subst,
  clipTitle, extPlatform, sanitizeMarkdown, withBodyImages, uploadInlineImages,
  trackTabs, closeTabs,
};
