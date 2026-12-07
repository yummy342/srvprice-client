'use strict';

// 发布编排：预检 → 人工确认 → GitHub Release → npm(OIDC) → 企微/飞书通知 → 台账。
// 默认 dry-run；publish 必须显式 yes=true。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const configlib = require('./config');
const credentials = require('./credentials');
const ledger = require('./ledger');
const oauth = require('./oauth');
const github = require('./github');
const wecom = require('./wecom');
const feishu = require('./feishu');
const npmrel = require('./npm');
const { ReleaseHttpError } = require('./http');

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function sha256FileSync(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function requiredItems(config, channels) {
  const items = [];
  if (channels.includes('github') || channels.includes('npm')) items.push(credentials.ITEMS.githubToken);
  if (channels.includes('wecom')) items.push(credentials.ITEMS.wecomWebhook);
  if (channels.includes('feishu')) {
    items.push(credentials.ITEMS.feishuAppId, credentials.ITEMS.feishuAppSecret);
    if (!(config.channels && config.channels.feishu && config.channels.feishu.chat_id)) items.push(credentials.ITEMS.feishuChatId);
  }
  return [...new Set(items)];
}

function readNotes(opts) {
  if (opts.notes) return String(opts.notes);
  if (opts.notesFile) {
    try { return fs.readFileSync(path.resolve(opts.cwd || process.cwd(), opts.notesFile), 'utf8'); } catch (_) { return ''; }
  }
  return '';
}

function buildPlan(opts = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const overrides = {};
  if (opts.repo) overrides.repo = opts.repo;
  if (opts.artifact) overrides.artifact = { path: opts.artifact };
  if (opts.workdir) overrides.workdir = opts.workdir;
  if (opts.repoRoot) overrides.repo_root = opts.repoRoot;
  if (opts.feishuChat) overrides.channels = { feishu: { chat_id: opts.feishuChat } };

  const config = opts.config || configlib.load({ cwd, configPath: opts.configPath, overrides });
  const pkg = configlib.packageInfo(config.workdir);
  const version = String(opts.version || (pkg && pkg.version) || '');
  const tag = String(opts.tag || configlib.tagFor(version, config));
  const channels = configlib.enabledChannels(config, opts.only, opts.skip);
  const artifact = configlib.artifactPath(config);
  const files = (opts.files || []).map((f) => path.resolve(cwd, f));

  const checks = [];
  const add = (name, ok, level, message) => checks.push({ name, ok: !!ok, level: level || (ok ? 'info' : 'error'), message: message || '' });

  add('package.json', !!pkg, 'error', pkg ? pkg.file : '未找到 package.json');
  add('version', SEMVER.test(version), 'error', version ? `version=${version}` : '缺少版本号');
  if (pkg && version && pkg.version && pkg.version !== version) add('version-consistency', false, 'error', `package.json=${pkg.version} ≠ 目标 ${version}`);
  else add('version-consistency', true, 'info', '版本一致');
  add('artifact', artifact && fs.existsSync(artifact), 'error', artifact || '未配置 artifact');
  let bytes = 0;
  let sha256 = '';
  if (artifact && fs.existsSync(artifact)) {
    const st = fs.statSync(artifact);
    bytes = st.size;
    sha256 = sha256FileSync(artifact);
    add('artifact-size', bytes > 0, 'error', `${bytes} 字节`);
    if (bytes > Number(config.policy.max_asset_bytes)) add('github-asset-limit', false, 'error', `超过 GitHub 单资产 ${config.policy.max_asset_bytes} 字节`);
    else add('github-asset-limit', true, 'info', 'Within 2 GiB');
  }
  for (const f of files) add('extra:' + path.basename(f), fs.existsSync(f), 'error', f);

  const missing = credentials.checkItems(requiredItems(config, channels)).filter((x) => !x.exists);
  if (missing.length) add('vault-items', false, 'warn', '缺少 vault 条目：' + missing.map((x) => x.name).join(', '));
  else add('vault-items', true, 'info', 'vault 条目齐全');

  const key = ledger.idempotencyKey({ repo: config.repo, tag, artifactSha256: sha256, pkg: config.npm.package, version });
  const actions = [];
  if (channels.includes('github')) actions.push(`github: release ${config.repo} ${tag} + ${path.basename(artifact || 'artifact')}`);
  if (channels.includes('npm')) actions.push(`npm: github actions OIDC publish ${config.npm.package}@${version}`);
  if (channels.includes('wecom')) actions.push('wecom: markdown_v2 + file');
  if (channels.includes('feishu')) actions.push('feishu: app-bot card + file');

  const errors = checks.filter((c) => c.level === 'error' && !c.ok);
  return {
    ok: errors.length === 0,
    key,
    config,
    package: pkg,
    version,
    tag,
    channels,
    artifact: artifact ? { path: artifact, name: configlib.artifactName(config, version), bytes, sha256 } : null,
    files: files.map((f) => ({ path: f, name: path.basename(f), bytes: fs.existsSync(f) ? fs.statSync(f).size : 0, sha256: fs.existsSync(f) ? sha256FileSync(f) : '' })),
    notes: readNotes(opts),
    checks,
    actions,
    errors,
  };
}

function ensureMaterialized(plan, argv) {
  const items = requiredItems(plan.config, plan.channels);
  return credentials.materialize(items, argv);
}

function ghClient(plan, opts = {}) {
  return github.createClient({ token: credentials.envValue(credentials.ITEMS.githubToken), fetchImpl: opts.fetchImpl });
}

function releaseNotesInfo(plan, gh, npmResult) {
  return {
    key: plan.key,
    title: `${(plan.package && plan.package.name) || 'release'}`,
    version: plan.version,
    prerelease: !!(plan.config.github && plan.config.github.prerelease),
    lines: String(plan.notes || '').split(/\r?\n/).filter(Boolean).slice(0, 10),
    releaseUrl: gh && gh.release ? gh.release.html_url : '',
    npmUrl: plan.config.npm && plan.config.npm.package
      ? `https://www.npmjs.com/package/${plan.config.npm.package}/v/${plan.version}` : '',
    artifactName: plan.artifact ? plan.artifact.name : '',
    artifactBytes: plan.artifact ? plan.artifact.bytes : 0,
    artifactSha256: plan.artifact ? plan.artifact.sha256 : '',
    npmResult,
  };
}

async function publish(opts = {}) {
  const plan = buildPlan(opts);
  if (!plan.ok) return { ok: false, code: 4, stage: 'preflight', plan };
  if (!opts.yes) return { ok: false, code: 7, stage: 'approval', plan, message: '未确认：加 --yes 执行；当前为 dry-run' };

  const mat = opts.materialize ? opts.materialize(plan) : ensureMaterialized(plan, opts.argv || process.argv.slice(2));
  if (mat && !mat.skipped) return { ok: mat.ok, code: mat.ok ? 0 : (mat.code || 6), stage: 'materialize', delegated: true, error: mat.error || null };

  const record = {
    key: plan.key,
    repo: plan.config.repo,
    package: plan.config.npm && plan.config.npm.package,
    version: plan.version,
    tag: plan.tag,
    artifact: plan.artifact,
    extra_assets: plan.files,
    status: 'running',
    steps: {},
    error: null,
  };
  for (const c of ['github', 'npm', 'wecom', 'feishu']) {
    record.steps[c] = { state: plan.channels.includes(c) ? 'pending' : 'skipped' };
  }
  ledger.upsert(record);

  // re-check artifact hash immediately before executing
  if (plan.artifact) {
    const nowHash = sha256FileSync(plan.artifact.path);
    if (nowHash !== plan.artifact.sha256) {
      ledger.setStatus(plan.key, 'failed', { error: '产物在批准后发生变化，请重新 plan/publish' });
      return { ok: false, code: 7, stage: 'hash', error: '产物在批准后发生变化' };
    }
  }

  let gh = null;
  if (plan.channels.includes('github')) {
    ledger.setStep(plan.key, 'github', { state: 'running' });
    try {
      const client = ghClient(plan, opts);
      const data = {
        tag_name: plan.tag,
        name: plan.tag,
        body: plan.notes || '',
        draft: !!(plan.config.github && plan.config.github.draft),
        prerelease: !!(plan.config.github && plan.config.github.prerelease),
        generate_release_notes: !!(plan.config.github && plan.config.github.generate_release_notes),
      };
      if (plan.config.github && plan.config.github.target) data.target_commitish = plan.config.github.target;
      const ensured = await github.ensureRelease(client, plan.config.repo, data);
      const files = [plan.artifact.path, ...plan.files.map((f) => f.path)];
      const assets = await github.uploadAssets({
        client, repo: plan.config.repo, release: ensured.release, files,
        maxAssetBytes: plan.config.policy.max_asset_bytes,
        replace: !!opts.replaceAssets,
      });
      gh = { release: ensured.release, created: ensured.created, assets };
      const assetsOk = assets.every((a) => a.ok);
      ledger.setStep(plan.key, 'github', {
        state: assetsOk ? 'done' : 'failed',
        release_id: ensured.release.id,
        url: ensured.release.html_url,
        assets,
        error: assetsOk ? null : '部分资产上传失败',
      });
      if (!assetsOk) {
        ledger.setStatus(plan.key, 'failed', { error: 'GitHub 资产上传失败' });
        return { ok: false, code: 5, stage: 'github', plan, github: gh };
      }
    } catch (e) {
      ledger.setStep(plan.key, 'github', { state: 'failed', error: e.message });
      ledger.setStatus(plan.key, 'failed', { error: e.message });
      return { ok: false, code: 5, stage: 'github', plan, error: e.message };
    }
  }

  let npmResult = null;
  if (plan.channels.includes('npm')) {
    ledger.setStep(plan.key, 'npm', { state: 'running' });
    try {
      const existing = await npmrel.registryVersion(plan.config.npm.package, plan.version, opts);
      if (existing.found) {
        npmResult = { ok: true, skipped: 'already_published', version: plan.version };
      } else {
        const client = ghClient(plan, opts);
        const run = await npmrel.dispatchAndWait(client, plan.config, {
          version: plan.version,
          distTag: plan.config.npm.dist_tag,
          fetchImpl: opts.fetchImpl,
          sleep: opts.sleep,
          timeoutMs: opts.npmTimeoutMs,
        });
        if (!run.ok) {
          ledger.setStep(plan.key, 'npm', { state: 'failed', run_id: run.runId || null, run_url: run.url || null, error: run.error || run.conclusion || 'run 失败' });
          ledger.setStatus(plan.key, 'partial', { error: 'npm 发布失败' });
          npmResult = run;
        } else {
          const verified = await npmrel.verifyPublished(plan.config, plan.version, { fetchImpl: opts.fetchImpl, sleep: opts.sleep, timeoutMs: opts.npmVerifyTimeoutMs });
          npmResult = Object.assign({}, run, { verified });
          ledger.setStep(plan.key, 'npm', {
            state: verified.ok ? 'done' : 'failed',
            run_id: run.runId || null,
            run_url: run.url || null,
            verified: !!verified.ok,
            error: verified.ok ? null : 'npm registry 未查到版本（可能仍在传播）',
          });
          if (!verified.ok) ledger.setStatus(plan.key, 'partial', { error: 'npm registry 未查到版本' });
        }
      }
      if (npmResult && npmResult.ok) ledger.setStep(plan.key, 'npm', Object.assign({}, (ledger.get(plan.key).steps || {}).npm || {}, { state: 'done' }));
    } catch (e) {
      ledger.setStep(plan.key, 'npm', { state: 'failed', error: e.message });
      ledger.setStatus(plan.key, 'partial', { error: 'npm 发布异常：' + e.message });
      npmResult = { ok: false, error: e.message };
    }
  }

  const current = ledger.get(plan.key);
  const coreFailed = ['github', 'npm'].some((c) => plan.channels.includes(c) && current.steps[c] && current.steps[c].state === 'failed');
  const canAnnounce = !coreFailed || !!(plan.config.policy && plan.config.policy.announce_on_partial) || !!opts.announcePartial;
  const info = releaseNotesInfo(plan, gh, npmResult);

  if (plan.channels.includes('wecom')) {
    if (!canAnnounce) {
      ledger.setStep(plan.key, 'wecom', { state: 'skipped', reason: 'core failed' });
    } else {
      ledger.setStep(plan.key, 'wecom', { state: 'running' });
      try {
        const r = await wecom.notify({
          webhook: credentials.envValue(credentials.ITEMS.wecomWebhook),
          info,
          file: plan.artifact ? plan.artifact.path : null,
          maxBytes: plan.config.policy.wecom_file_max_bytes,
          fetchImpl: opts.fetchImpl,
          sleep: opts.sleep,
        });
        const ok = r.announcement && r.announcement.ok;
        ledger.setStep(plan.key, 'wecom', { state: ok ? 'done' : 'failed', announcement: r.announcement, file: r.file, error: ok ? null : (r.announcement && r.announcement.error) });
      } catch (e) {
        ledger.setStep(plan.key, 'wecom', { state: 'failed', error: e.message });
      }
    }
  }

  if (plan.channels.includes('feishu')) {
    if (!canAnnounce) {
      ledger.setStep(plan.key, 'feishu', { state: 'skipped', reason: 'core failed' });
    } else {
      ledger.setStep(plan.key, 'feishu', { state: 'running' });
      try {
        const chatId = (plan.config.channels && plan.config.channels.feishu && plan.config.channels.feishu.chat_id) || credentials.envValue(credentials.ITEMS.feishuChatId);
        const r = await feishu.notify({
          appId: credentials.envValue(credentials.ITEMS.feishuAppId),
          appSecret: credentials.envValue(credentials.ITEMS.feishuAppSecret),
          chatId,
          info,
          file: plan.artifact ? plan.artifact.path : null,
          maxBytes: plan.config.policy.feishu_file_max_bytes,
          uuidSeed: plan.key,
          fetchImpl: opts.fetchImpl,
          sleep: opts.sleep,
        });
        ledger.setStep(plan.key, 'feishu', { state: r.ok ? 'done' : 'failed', card: r.card, file: r.file, error: r.ok ? null : (r.error || (r.card && r.card.msg)) });
      } catch (e) {
        ledger.setStep(plan.key, 'feishu', { state: 'failed', error: e.message });
      }
    }
  }

  const finalRec = ledger.get(plan.key);
  const states = Object.fromEntries(Object.entries(finalRec.steps || {}).map(([k, v]) => [k, v.state]));
  const failed = Object.values(states).some((s) => s === 'failed');
  const done = Object.values(states).filter((s) => s === 'done').length;
  const status = failed ? 'partial' : 'completed';
  ledger.setStatus(plan.key, status);
  return {
    ok: !failed,
    code: failed ? 5 : 0,
    key: plan.key,
    status,
    steps: states,
    done,
    github: gh ? { url: gh.release && gh.release.html_url, created: gh.created, assets: gh.assets } : null,
    npm: npmResult,
    ledger_file: ledger.ledgerFile(),
  };
}

async function login(opts = {}) {
  const overrides = {};
  if (opts.clientId || opts.scopes) {
    overrides.oauth = {};
    if (opts.clientId) overrides.oauth.client_id = String(opts.clientId);
    if (opts.scopes) overrides.oauth.scopes = String(opts.scopes);
  }
  const config = configlib.load({ cwd: opts.cwd || process.cwd(), configPath: opts.configPath, overrides });
  const clientId = String(opts.clientId || config.oauth.client_id || '');
  if (!clientId) return { ok: false, code: 2, error: '缺少 GitHub OAuth App client_id（--client-id 或 release.json oauth.client_id）' };
  const started = await oauth.startDeviceFlow({ clientId, scopes: opts.scopes || config.oauth.scopes, fetchImpl: opts.fetchImpl });
  if (opts.onCode) opts.onCode(started);
  const polled = await oauth.pollForToken({
    clientId,
    deviceCode: started.deviceCode,
    expiresIn: started.expiresIn,
    interval: started.interval,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
    now: opts.now,
  });
  if (!polled.ok) return { ok: false, code: 5, error: polled.error };
  const saved = await (opts.vaultAdd || require('../vault').vaultAdd)(
    credentials.ITEMS.githubToken, credentials.ITEMS.githubToken, polled.token,
    { localOnly: true, reason: 'srvprice release：GitHub Device Flow token' }
  );
  if (!saved.ok) return { ok: false, code: 6, error: '写入 vault 失败：' + (saved.message || '') };
  credentials.writeOauthMeta({
    client_id: clientId,
    scopes: polled.scope,
    token_type: polled.tokenType,
    expires_in: polled.expiresIn || null,
    refresh_expires_in: polled.refreshExpiresIn || null,
  });
  return { ok: true, client_id: clientId, scopes: polled.scope, vault_item: credentials.ITEMS.githubToken };
}

function status(opts = {}) {
  const rec = opts.key ? ledger.get(opts.key) : (ledger.list(1)[0] || null);
  if (!rec) return { ok: false, code: 4, error: '没有发布记录' };
  return { ok: true, record: rec };
}

function listLedger(opts = {}) {
  return { ok: true, records: ledger.list(opts.limit || 20), file: ledger.ledgerFile() };
}

async function npmWorkflow(opts = {}) {
  const config = configlib.load({ cwd: opts.cwd || process.cwd(), configPath: opts.configPath, overrides: {} });
  if (opts.write) {
    const file = npmrel.writeWorkflow(config);
    return { ok: true, written: file };
  }
  const checked = npmrel.checkWorkflow(config);
  return checked.ok ? { ok: true, file: checked.file } : { ok: false, code: 5, error: checked.error, file: checked.file };
}

async function npmDispatch(opts = {}) {
  const config = configlib.load({ cwd: opts.cwd || process.cwd(), configPath: opts.configPath, overrides: {} });
  if (opts.ref) config.npm.ref = String(opts.ref);
  const plan = { config, channels: ['npm'] };
  const mat = opts.materialize ? opts.materialize(plan) : ensureMaterialized(plan, opts.argv || process.argv.slice(2));
  if (mat && !mat.skipped) return { ok: mat.ok, code: mat.ok ? 0 : (mat.code || 6), stage: 'materialize', error: mat.error || null };
  const client = ghClient({ config }, opts);
  const version = String(opts.version || '');
  if (!version) return { ok: false, code: 2, error: '缺少 --version' };
  if (!opts.yes) return { ok: false, code: 7, message: '未确认：加 --yes 触发 npm workflow', version };
  const run = await npmrel.dispatchAndWait(client, config, { version, distTag: opts.distTag, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
  const verified = run.ok ? await npmrel.verifyPublished(config, version, { fetchImpl: opts.fetchImpl, sleep: opts.sleep }) : null;
  return { ok: !!(run.ok && verified && verified.ok), code: run.ok ? 0 : 5, run, verified };
}

async function npmVerify(opts = {}) {
  const config = configlib.load({ cwd: opts.cwd || process.cwd(), configPath: opts.configPath, overrides: {} });
  const version = String(opts.version || '');
  if (!version) return { ok: false, code: 2, error: '缺少 --version' };
  const verified = await npmrel.verifyPublished(config, version, { fetchImpl: opts.fetchImpl, sleep: opts.sleep, timeoutMs: opts.timeoutMs });
  return Object.assign({ ok: verified.ok }, verified);
}

function npmBootstrap(opts = {}) {
  const config = configlib.load({ cwd: opts.cwd || process.cwd(), configPath: opts.configPath, overrides: {} });
  return { ok: true, text: npmrel.bootstrapText(config) };
}

async function channelsDiscover(opts = {}) {
  if (!['feishu'].includes(opts.channel || 'feishu')) return { ok: false, code: 2, error: '目前只支持 --feishu' };
  const appId = credentials.envValue(credentials.ITEMS.feishuAppId);
  const appSecret = credentials.envValue(credentials.ITEMS.feishuAppSecret);
  if (!appId || !appSecret) return { ok: false, code: 6, error: '缺少飞书 app_id/app_secret（先做凭据引导）' };
  const client = feishu.createClient({ appId, appSecret, fetchImpl: opts.fetchImpl });
  return client.listChats(opts.name);
}

async function channelsTest(opts = {}) {
  const channel = String(opts.channel || '');
  const info = { title: 'srvprice release 测试', version: 'test', lines: ['这是一条发布通道连通性测试'], releaseUrl: '', npmUrl: '', artifactName: '' };
  if (channel === 'wecom') {
    const webhook = credentials.envValue(credentials.ITEMS.wecomWebhook);
    if (!webhook) return { ok: false, code: 6, error: '缺少企业微信 webhook' };
    if (!opts.yes) return { ok: false, code: 7, message: '未确认：加 --yes 发送测试消息', channel };
    return wecom.notify({ webhook, info, fetchImpl: opts.fetchImpl, sleep: opts.sleep });
  }
  if (channel === 'feishu') {
    const appId = credentials.envValue(credentials.ITEMS.feishuAppId);
    const appSecret = credentials.envValue(credentials.ITEMS.feishuAppSecret);
    const chatId = opts.chatId || credentials.envValue(credentials.ITEMS.feishuChatId);
    if (!appId || !appSecret || !chatId) return { ok: false, code: 6, error: '缺少飞书 app_id/app_secret/chat_id' };
    if (!opts.yes) return { ok: false, code: 7, message: '未确认：加 --yes 发送测试消息', channel };
    return feishu.notify({ appId, appSecret, chatId, info, uuidSeed: 'release-test-' + Date.now(), fetchImpl: opts.fetchImpl, sleep: opts.sleep });
  }
  return { ok: false, code: 2, error: '未知 channel（wecom|feishu）' };
}

module.exports = {
  buildPlan,
  requiredItems,
  ensureMaterialized,
  publish,
  login,
  status,
  listLedger,
  npmWorkflow,
  npmDispatch,
  npmVerify,
  npmBootstrap,
  channelsDiscover,
  channelsTest,
};
