'use strict';

// client 固定动作执行器（/api/client/tasks/pending 的 actions[]）：
// - site_hook_apply：把营销挂点（GA4 / 像素 / 商品 feed）片段注入/移除本地静态快照（带 jxz-hook 标记，可逆幂等）；
// - site_auto_update_apply：静态站没有包可更新 → 如实报 noop（不假装修了 Woo 插件）；
// - sales_feed_submit：按 Google Merchant feed 口径生成 TSV + 校验 payload_hash；上传由用户本人浏览器完成，不代交。
// 红线：不替用户过人工门、不编造平台受理；证据只写本机文件/哈希，不含密钥。

const fs = require('fs');
const path = require('path');
const S = require('./state');
const R = require('./runner');
const siteops = require('./siteops');

function nowIso() { return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); }

function escAttr(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const HOOK_SPECS = {
  ga4: {
    label: 'GA4 统计',
    requires: 'measurement_id',
    validate: (c) => /^G-[A-Za-z0-9]{4,20}$/.test(String(c.measurement_id || '')),
    build: (c) => '<script async src="https://www.googletagmanager.com/gtag/js?id=' + escAttr(c.measurement_id) + '"></script>\n' +
      '<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag(\'js\',new Date());' +
      'gtag(\'config\',\'' + escAttr(c.measurement_id) + '\');</script>',
  },
  pixel: {
    label: '广告像素',
    requires: 'pixel_id',
    validate: (c) => /^\d{5,20}$/.test(String(c.pixel_id || '')),
    build: (c) => '<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?' +
      'n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;' +
      'n.version=\'2.0\';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];' +
      's.parentNode.insertBefore(t,s)}(window,document,\'script\',\'https://connect.facebook.net/en_US/fbevents.js\');' +
      'fbq(\'init\',\'' + escAttr(c.pixel_id) + '\');fbq(\'track\',\'PageView\');</script>',
  },
  feed: {
    label: '商品 feed',
    requires: 'feed_url',
    validate: (c) => /^https:\/\/[^\s"'<>]{4,300}$/.test(String(c.feed_url || '')),
    build: (c) => '<link rel="alternate" type="application/rss+xml" title="Products feed" href="' + escAttr(c.feed_url) + '">',
  },
  email: {
    label: '邮件订阅（须同意）',
    requires: null,
    validate: () => false,
    build: () => '',
  },
};

function markers(hook) {
  return { start: `<!-- jxz-hook:${hook}:start -->`, end: `<!-- jxz-hook:${hook}:end -->` };
}

function stripHook(html, hook) {
  const re = new RegExp(`<!-- jxz-hook:${hook}:start -->[\\s\\S]*?<!-- jxz-hook:${hook}:end -->\\n?`, 'g');
  return html.replace(re, '');
}

function hookBlock(hook, config) {
  const spec = HOOK_SPECS[hook];
  if (!spec) return { ok: false, failure_class: 'unknown_hook', message: `不认识的挂点：${hook}` };
  if (spec.requires && !config[spec.requires]) {
    return { ok: false, failure_class: 'hook_config_missing', message: `挂点 ${hook} 缺少配置 ${spec.requires}` };
  }
  const snippet = spec.build(config || {});
  if (!snippet) return { ok: false, failure_class: 'hook_not_supported', message: `挂点 ${hook} 还没有本机可执行片段（不假装已应用）` };
  if (!spec.validate(config || {})) {
    return { ok: false, failure_class: 'hook_config_invalid', message: `挂点 ${hook} 的配置不合法：${JSON.stringify(config)}`.slice(0, 200) };
  }
  const m = markers(hook);
  return { ok: true, snippet, block: `${m.start}\n${snippet}\n${m.end}` };
}

function htmlFiles(dir) {
  const out = [];
  const walk = (d, base) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = base ? `${base}/${ent.name}` : ent.name;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile() && /\.html?$/i.test(ent.name)) out.push({ abs, rel });
    }
  };
  walk(dir, '');
  return out;
}

// 对快照目录套用/取消挂点：先去掉同名旧块再注入（幂等）；禁用只去块。
function applyHookToDir(snapDir, hook, { enable = true, config = {} } = {}) {
  if (!fs.existsSync(snapDir) || !fs.statSync(snapDir).isDirectory()) {
    return { ok: false, failure_class: 'snapshot_missing', message: '快照目录不存在：' + snapDir };
  }
  let block = null;
  let snippetSha = null;
  if (enable) {
    const b = hookBlock(hook, config || {});
    if (!b.ok) return b;
    block = b.block;
    snippetSha = R.sha256(b.snippet);
  }
  const files = htmlFiles(snapDir);
  if (!files.length) return { ok: false, failure_class: 'no_html', message: '快照里没有 HTML 文件' };
  let modified = 0;
  for (const f of files) {
    const before = fs.readFileSync(f.abs, 'utf8');
    let after = stripHook(before, hook);
    if (enable) {
      const m = /<\/head>/i.exec(after);
      if (m) after = after.slice(0, m.index) + block + '\n' + after.slice(m.index);
      else after = block + '\n' + after;
    }
    if (after !== before) {
      fs.writeFileSync(f.abs, after, 'utf8');
      modified += 1;
    }
  }
  return { ok: true, files_modified: modified, files_total: files.length, snippet_sha256: snippetSha };
}

function refreshSnapshotManifest(snapDir) {
  const mfPath = path.join(snapDir, 'manifest.json');
  const old = S.readJson(mfPath, {}) || {};
  const files = R._internal.buildManifest(snapDir).filter((f) => f.path !== 'manifest.json');
  const artifactHash = R.hashObj(files);
  const manifest = Object.assign({}, old, {
    snapshot_id: old.snapshot_id || path.basename(snapDir),
    artifact_hash: artifactHash, files, updated_at: nowIso(),
    note: old.note || 'artifact_hash 会随挂点注入更新（挂点标记可逆）',
  });
  fs.writeFileSync(mfPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { artifact_hash: artifactHash, file_count: files.length };
}

function resolveSiteArtifact(config, siteId) {
  const s = (config && config.sites && config.sites[siteId]) || null;
  if (s && s.task_id) return { runDir: R.runDirFor(s.task_id), via: 'config.sites.task_id' };
  if (s && s.artifact_dir) {
    const d = path.resolve(String(s.artifact_dir));
    if (fs.existsSync(path.join(d, 'current.txt'))) return { artifactsDir: d, via: 'config.sites.artifact_dir' };
    return { snapshotDir: d, via: 'config.sites.artifact_dir' };
  }
  const runsRoot = path.join(S.stateDir(), 'runs');
  if (fs.existsSync(runsRoot)) {
    for (const name of fs.readdirSync(runsRoot)) {
      const rs = S.readJson(path.join(runsRoot, name, 'run.json'), null);
      if (rs && rs.site_id === siteId) return { runDir: path.join(runsRoot, name), via: 'run.json' };
    }
  }
  return null;
}

function currentSnapshotDir(target) {
  if (target.snapshotDir) return fs.existsSync(target.snapshotDir) ? target.snapshotDir : null;
  const artDir = target.artifactsDir || path.join(target.runDir, 'artifacts');
  const curPtr = path.join(artDir, 'current.txt');
  if (!fs.existsSync(curPtr)) return null;
  const snap = String(fs.readFileSync(curPtr, 'utf8')).trim();
  if (!snap) return null;
  const d = path.join(artDir, snap);
  return fs.existsSync(d) ? d : null;
}

function tsvCell(v) {
  return String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ').trim();
}

const FEED_COLUMNS = ['id', 'title', 'description', 'product_type', 'price', 'availability',
  'image_link', 'identifier_exists', 'gtin', 'brand'];

function prepareGoogleFeed(action) {
  const payload = action.payload || {};
  const feed = payload.feed || {};
  const items = Array.isArray(feed.items) ? feed.items : [];
  if (!items.length) return { ok: false, failure_class: 'feed_empty', message: '动作里没有可用的 feed items。' };
  if (!feed.payload_hash) return { ok: false, failure_class: 'feed_hash_missing', message: '动作缺 payload_hash，先对账。' };
  const actual = R.hashObj(items);
  if (actual !== feed.payload_hash) {
    return { ok: false, failure_class: 'feed_hash_mismatch',
      message: `feed 内容与下发时的 payload_hash 不一致（下发 ${String(feed.payload_hash).slice(0, 12)}…，本机算 ${actual.slice(0, 12)}…）；先对账，不提交。` };
  }
  const dir = path.join(S.stateDir(), 'runs', 'actions', String(action.id).replace(/[^A-Za-z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const lines = [FEED_COLUMNS.join('\t')];
  for (const it of items) lines.push(FEED_COLUMNS.map((c) => tsvCell(it[c])).join('\t'));
  const file = path.join(dir, 'google-feed.tsv');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  const meta = {
    action_id: action.id, kind: 'google_feed', channel_id: payload.channel_id || action.channel_id || null,
    run_id: payload.run_id || action.run_id || null, site_id: payload.site_id || action.site_id || null,
    site_domain: payload.site_domain || null, item_count: items.length, payload_hash: actual,
    file, generated_at: nowIso(),
    note: '本机只生成 feed 文件并校验哈希；上传由你本人在已登录的浏览器里完成（client 不代交）。',
  };
  fs.writeFileSync(path.join(dir, 'feed-meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');
  return { ok: true, file, item_count: items.length, payload_hash: actual, meta_file: path.join(dir, 'feed-meta.json'),
    manual_submit_required: true,
    instructions: '用你已登录的浏览器在平台后台手动上传这个 TSV；拿到平台受理引用后跑 report-action 回报（见 next_command）。',
    next_command: `srvc jxz report-action ${action.id} --status done --evidence-ref <平台证据引用> --json '{"platform_ref":"<平台受理号>","item_count":${items.length},"submitted_at":"<ISO时间>"}'` };
}

async function runAction({ action, api, config, dryRun = false, deps = {}, upload = false, uploadWaitMs = 180000 } = {}) {
  if (!action || !action.id) throw Object.assign(new Error('缺少 action。'), { code: 'BAD_ACTION' });
  const cfg = config || R.loadConfig();
  const kind = action.kind;
  const payload = action.payload || {};
  let ackDone;
  // 只有要当场收尾的动作才 ack；sales_feed_submit 等人工上传的动作保持 queued 留在待办里
  const ensureAck = async () => {
    if (ackDone !== undefined) return ackDone;
    ackDone = (api && !dryRun) ? await api.ackAction(action.id).catch(() => null) : null;
    return ackDone;
  };

  const report = async (body) => {
    if (!api || dryRun) return { skipped: true };
    const out = await api.reportAction(action.id, body);
    return out;
  };

  if (kind === 'site_hook_apply') {
    const hook = payload.hook || action.payload.hook;
    const desired = payload.desired === 'enable';
    const siteId = payload.site_id || action.site_id;
    const hookCfg = payload.config || payload.config_ref || {};
    const target = resolveSiteArtifact(cfg, siteId);
    if (!target) {
      const evidence_ref = `local:no_snapshot:${siteId}`;
      const rep = await report({ status: 'failed', failure_class: 'local_snapshot_not_found', evidence_ref });
      return { ok: false, action_id: action.id, kind, failure_class: 'local_snapshot_not_found',
        message: `站点 ${siteId} 在本机没有静态构建快照（先 srvc jxz run <task_id>，或在 config.json 的 sites.${siteId} 配 task_id/artifact_dir）。`,
        reported: !rep.skipped, report: rep };
    }
    const snapDir = currentSnapshotDir(target);
    if (!snapDir) {
      const evidence_ref = `local:no_current_snapshot:${siteId}`;
      const rep = await report({ status: 'failed', failure_class: 'local_snapshot_not_found', evidence_ref });
      return { ok: false, action_id: action.id, kind, failure_class: 'local_snapshot_not_found',
        message: `站点 ${siteId} 的本地快照没有 current（还没跑过 isolated_deploy）。`, reported: !rep.skipped, report: rep };
    }
    if (dryRun) {
      return { ok: true, dry_run: true, action_id: action.id, kind, hook, desired: desired ? 'enable' : 'disable',
        snapshot: path.basename(snapDir) };
    }
    const res = applyHookToDir(snapDir, hook, { enable: desired, config: hookCfg });
    if (!res.ok) {
      const evidence_ref = `local:hook_failed:${hook}:${res.failure_class}`;
      const rep = await report({ status: 'failed', failure_class: res.failure_class, evidence_ref, result: { hook, message: res.message } });
      return { ok: false, action_id: action.id, kind, hook, failure_class: res.failure_class, message: res.message,
        reported: !rep.skipped, report: rep };
    }
    const mf = refreshSnapshotManifest(snapDir);
    const evidence_ref = `local:hook:${hook}:${path.basename(snapDir)}:${desired ? 'on' : 'off'}:${(res.snippet_sha256 || 'none').slice(0, 8)}`;
    const at = nowIso();
    const result = {
      applied: desired, hook, snapshot_id: path.basename(snapDir),
      files_modified: res.files_modified, snippet_sha256: res.snippet_sha256 || null,
      artifact_hash: mf.artifact_hash, at, source: 'local_static_snapshot',
    };
    const rep = await report({ status: 'done', evidence_ref, result, at });
    const ack = await ensureAck();
    return { ok: true, action_id: action.id, kind, hook, desired: desired ? 'enable' : 'disable',
      snapshot: path.basename(snapDir), files_modified: res.files_modified,
      artifact_hash: mf.artifact_hash, evidence_ref, reported: !rep.skipped, report: rep, ack };
  }

  if (kind === 'site_auto_update_apply') {
    const siteId = payload.site_id || action.site_id;
    const desired = payload.desired === 'enable' ? 'enable' : 'disable';
    const wpSite = siteops.wpSiteFor(cfg, siteId);
    if (wpSite) {
      if (dryRun) return { ok: true, dry_run: true, action_id: action.id, kind, desired,
        target: 'wordpress', host: wpSite.host, web_root: wpSite.web_root };
      const upd = await siteops.runWpUpdate({ siteId, api, config: cfg, dryRun: false, deps });
      if (!upd.ok) {
        const rep = await report({ status: 'failed', failure_class: upd.failure_class || 'wp_update_failed',
          evidence_ref: upd.evidence_ref || `local:auto_update_failed:${siteId}`,
          result: { applied: false, error: String(upd.message || '').slice(0, 200) } }).catch((e) => ({ error: e.message }));
        return { ok: false, action_id: action.id, kind, failure_class: upd.failure_class,
          message: upd.message, reported: true, report: rep, update_report: upd.update_report };
      }
      const ack = await ensureAck();
      const rep = await report({ status: 'done', evidence_ref: upd.evidence_ref,
        result: { applied: desired === 'enable', kind: 'wordpress_update', backup_ref: upd.backup_ref,
          from_version: upd.from_version, to_version: upd.to_version, update_reported: !!upd.reported } });
      return { ok: true, action_id: action.id, kind, desired, target: 'wordpress',
        backup_ref: upd.backup_ref, from_version: upd.from_version, to_version: upd.to_version,
        evidence_ref: upd.evidence_ref, reported: !rep.skipped, report: rep, update_report: upd.update_report, ack };
    }
    const target = resolveSiteArtifact(cfg, siteId);
    const snapDir = target ? currentSnapshotDir(target) : null;
    if (!snapDir) {
      return { ok: false, action_id: action.id, kind, failure_class: 'auto_update_unsupported_locally',
        message: '这个站点在本机没有静态快照可操作；WordPress 自动更新（备份→更新→回报）还没接本机执行器，动作保留在队列里。', reported: false };
    }
    if (dryRun) return { ok: true, dry_run: true, action_id: action.id, kind, desired, snapshot: path.basename(snapDir) };
    const evidence_ref = `local:auto_update_noop:${siteId}:${path.basename(snapDir)}`;
    const result = { applied: desired === 'enable', noop: true, reason: 'static_site_has_no_packages',
      snapshot_id: path.basename(snapDir), at: nowIso() };
    const rep = await report({ status: 'done', evidence_ref, result });
    const ack = await ensureAck();
    return { ok: true, action_id: action.id, kind, desired, noop: true, reason: result.reason,
      evidence_ref, reported: !rep.skipped, report: rep, ack };
  }

  if (kind === 'sales_feed_submit') {
    const prep = prepareGoogleFeed(action);
    if (!prep.ok) {
      if (!dryRun && api) {
        const rep = await report({ status: 'failed', failure_class: prep.failure_class,
          evidence_ref: `local:feed_prep_failed:${prep.failure_class}` }).catch(() => ({ error: true }));
        return Object.assign({}, prep, { action_id: action.id, kind, reported: true, report: rep });
      }
      return Object.assign({ action_id: action.id, kind }, prep);
    }
    if (dryRun) return { ok: true, dry_run: true, action_id: action.id, kind, file: prep.file,
      item_count: prep.item_count, payload_hash: prep.payload_hash };
    const autoUpload = !!upload || !!(cfg.sales_feed && cfg.sales_feed.auto_upload === true);
    if (!autoUpload) return Object.assign({ action_id: action.id, kind, reported: false }, prep);

    // 自动上传：经本机桥让扩展到用户本人已登录的浏览器里按固定流程操作（找不到按钮就如实失败，页面保留）
    const port = S.loadState().port;
    const runCmd = (deps && deps.runCommand) || require('./bridgeclient').runCommand;
    let br;
    try {
      br = await runCmd(port, { type: 'run_flow', flow: 'google_feed_upload_v1', file_path: prep.file,
        action_id: action.id, params: { site_domain: payload.site_domain || null,
          channel_id: payload.channel_id || action.channel_id || null } }, { timeoutMs: uploadWaitMs });
    } catch (e) {
      return { action_id: action.id, kind, ok: false, auto_uploaded: false, reported: false,
        upload_blocked: e.code || 'bridge_error', message: e.message,
        file: prep.file, item_count: prep.item_count, payload_hash: prep.payload_hash,
        manual_submit_required: true, instructions: prep.instructions, next_command: prep.next_command };
    }
    if (!br.done) {
      return { action_id: action.id, kind, ok: false, auto_uploaded: false, reported: false,
        upload_blocked: 'flow_timeout', command_id: br.id,
        message: '扩展流程超时没回报；动作留在队列里，稍后看结果或手动上传。',
        file: prep.file, item_count: prep.item_count, payload_hash: prep.payload_hash,
        manual_submit_required: true, instructions: prep.instructions, next_command: prep.next_command };
    }
    const inner = (br.result && br.result.result) || {};
    if (!br.ok) {
      const evidence_ref = `ext:feed_failed:${action.id}:${br.id}`;
      const err = (br.result && br.result.error) || 'flow_failed';
      const rep = await report({ status: 'failed', failure_class: 'upload_flow_failed', evidence_ref,
        result: { error: String(err).slice(0, 200), steps_done: inner.steps_done || null } })
        .catch((e) => ({ error: e.message }));
      return { action_id: action.id, kind, ok: false, auto_uploaded: false, failure_class: 'upload_flow_failed',
        error: err, evidence_ref, reported: true, report: rep,
        file: prep.file, item_count: prep.item_count, payload_hash: prep.payload_hash,
        manual_submit_required: true, instructions: prep.instructions, next_command: prep.next_command };
    }
    const submitted_at = inner.finished_at || nowIso();
    const platform_ref = inner.platform_ref || null;
    const evidence_ref = `ext:feed:google:${action.id}:${br.id}`;
    const ack = await ensureAck();
    const rep = await report({ status: 'done', evidence_ref,
      platform_ref, submitted_at, item_count: prep.item_count,
      result: { platform_ref, submitted_at, item_count: prep.item_count,
        evidence_url: inner.evidence_url || null, via: 'extension_flow', flow: 'google_feed_upload_v1',
        steps_done: inner.steps_done || null } }).catch((e) => ({ error: e.message }));
    return { action_id: action.id, kind, ok: true, auto_uploaded: true, manual_submit_required: false,
      evidence_ref, platform_ref, item_count: prep.item_count, payload_hash: prep.payload_hash,
      submitted_at, file: prep.file, reported: true, report: rep, ack };
  }

  throw Object.assign(new Error('未知的固定动作类型：' + kind), { code: 'UNKNOWN_ACTION_KIND' });
}

module.exports = {
  HOOK_SPECS, FEED_COLUMNS, hookBlock, applyHookToDir, refreshSnapshotManifest,
  resolveSiteArtifact, currentSnapshotDir, prepareGoogleFeed, runAction, stripHook,
};
