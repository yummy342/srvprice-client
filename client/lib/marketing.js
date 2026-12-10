'use strict';

// 营销发布固定管路运行器。
// agent 只负责：选管路、填槽、转述人工门、把结果讲给用户。
// 执行顺序、门禁、验证、落盘、续跑全部在这里，不允许 agent 跳步或改顺序。
//
// 步骤来自 pipelines/marketing-publish.json；发布腿复用 `srvprice-client publish`
// （MCP worker / publisher），本模块不重写发布实现。

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const cfg = require('./config');
const formats = require('./formats');
const pipeline = require('./pipeline');

const BIN = path.join(__dirname, '..', 'bin', 'srvprice-client.js');
const RUNS_DIR = path.join(cfg.appDir(), 'runs');

function now() {
  return new Date().toISOString();
}

function newRunId() {
  const t = new Date();
  const stamp = t.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `mk-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function runDir(runId) {
  return path.join(RUNS_DIR, runId);
}

function stateFile(runId) {
  return path.join(runDir(runId), 'state.json');
}

function loadState(runId) {
  return JSON.parse(fs.readFileSync(stateFile(runId), 'utf8'));
}

function saveState(state) {
  cfg.ensureDir(runDir(state.run_id));
  state.updated_at = now();
  fs.writeFileSync(stateFile(state.run_id), JSON.stringify(state, null, 2) + '\n');
  return state;
}

function listRuns() {
  try {
    const ids = fs.readdirSync(RUNS_DIR).filter((d) => d.startsWith('mk-'));
    return ids.map((id) => {
      try { return loadState(id); } catch (_) { return { run_id: id, status: 'unknown' }; }
    }).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  } catch (_) {
    return [];
  }
}

function splitList(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

function normalizeInputs(opts) {
  return {
    product: String(opts.product || '').trim(),
    audience: String(opts.audience || '').trim(),
    platforms: splitList(opts.platforms),
    file: opts.file ? path.resolve(String(opts.file)) : '',
    body: String(opts.body || ''),
    images: splitList(opts.images),
    cover_url: String(opts.coverUrl || '').trim(),
    draft_only: opts.draftOnly !== false,
    confirm: !!opts.confirm,
    account_id: String(opts.accountId || 'default'),
    wait_timeout: Number(opts.waitTimeout || 600),
    mode: opts.new ? 'new' : (opts.file || opts.body ? 'existing' : ''),
    draft_cmd: opts.new
      ? String(opts.draftCmd || process.env.SRVPRICE_GENERATE_CMD || '').trim()
      : '',
  };
}

function resumeInputs(base, opts) {
  // resume 只覆盖“本次显式给了”的槽位；否则会把 --publish 等状态冲回默认值。
  const has = (k) => Object.prototype.hasOwnProperty.call(opts, k);
  const raw = normalizeInputs(opts);
  const patch = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'draft_only') {
      if (has('draftOnly') || has('publish')) patch[k] = v;
      continue;
    }
    if (k === 'confirm') {
      if (has('confirm')) patch[k] = !!opts.confirm;
      continue;
    }
    if (k === 'wait_timeout') {
      if (has('waitTimeout')) patch[k] = v;
      continue;
    }
    if (k === 'account_id') {
      if (has('accountId')) patch[k] = v;
      continue;
    }
    if (Array.isArray(v) ? v.length : v) patch[k] = v;
  }
  return Object.assign({}, base, patch);
}

function isUrl(u) {
  return /^https?:\/\//i.test(String(u || ''));
}

function absolutizeImages(md, baseDir) {
  // 草稿会被复制到 run 目录；相对图片先转绝对路径，发布腿才能内联。
  return String(md || '').replace(
    /(!\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
    (m, pre, src, post) => {
      if (/^(https?:|data:)/i.test(src)) return m;
      try { return pre + path.resolve(baseDir, decodeURIComponent(src)) + post; }
      catch (_) { return m; }
    });
}

function readTitle(md, fallback) {
  const text = String(md || '');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (fm) {
    const t = /^title\s*:\s*(.+)$/m.exec(fm[1]);
    if (t) return t[1].trim().replace(/^["']|["']$/g, '');
  }
  const m = /^\s*#\s+(.+)$/m.exec(text);
  return (m && m[1].trim()) || fallback || '未命名推广稿';
}

function extractJson(text) {
  const s = String(text || '');
  let i = s.lastIndexOf('{');
  while (i >= 0) {
    try {
      const obj = JSON.parse(s.slice(i));
      if (obj && typeof obj === 'object') return obj;
    } catch (_) { /* keep searching */ }
    i = s.lastIndexOf('{', i - 1);
  }
  return null;
}

function runNode(argv, timeoutMs) {
  return new Promise((resolve) => {
    const cp = spawn(process.execPath, [BIN, ...argv], {
      cwd: path.join(__dirname, '..'),
      env: process.env,
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { cp.kill(); } catch (_) { /* ignore */ }
      resolve({ code: 124, stdout: out, stderr: err + '\n(timeout)' });
    }, timeoutMs);
    cp.stdout.on('data', (d) => { out += d; });
    cp.stderr.on('data', (d) => { err += d; });
    cp.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
    cp.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout: out, stderr: String(e && e.message || e) });
    });
  });
}

function httpOk(url, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let lib;
    try { lib = new URL(url).protocol === 'https:' ? https : http; } catch (_) { return resolve(false); }
    const req = lib.get(url, { timeout: timeoutMs, headers: { 'user-agent': 'srvprice-marketing/0.2' } }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

// ------------------------------------------------------------------ steps

async function stepIntake(state) {
  const inp = state.inputs;
  const questions = [];
  if (inp.mode === 'new') {
    // 新建文稿是固定管路：草稿只能由生成步骤产出，不接受手写正文。
    if (inp.file || inp.body) {
      questions.push('--new 模式不接受 --file/--body；发布已有内容请改用 --file/--body（existing 模式）');
    }
  } else if (!inp.file && !inp.body) {
    questions.push('选择模式：--new 走生成管路，或 --file/--body 发布已有内容');
  }
  if (!inp.platforms.length) questions.push('想发到哪些平台（--platforms 知乎,CSDN…）');
  if (!inp.product) questions.push('推广的产品/服务是什么（--product）');
  if (questions.length) {
    return { status: 'needs_input', message: '开始前还缺几项信息', questions };
  }
  return { status: 'done', message: '输入已齐' };
}

async function stepFacts(state) {
  const inp = state.inputs;
  if (!inp.file && !inp.body && !inp.draft_cmd && inp.mode !== 'new') {
    return { status: 'needs_input', message: '没有可用的推广稿来源', questions: ['提供 --file 或 --body'] };
  }
  state.artifacts.facts = {
    source: inp.file ? inp.file
      : (inp.body ? 'inline-body' : (inp.mode === 'new' ? 'generated' : 'draft-cmd')),
  };
  return { status: 'done', message: '事实来源已记录（客户端不做事实库校验，发布端仍会走合规门禁）' };
}

async function stepDraft(state, deps) {
  const inp = state.inputs;
  const dir = runDir(state.run_id);
  cfg.ensureDir(dir);
  const draftPath = path.join(dir, 'draft.md');
  if (fs.existsSync(draftPath) && state.steps.draft && state.steps.draft.status === 'done') {
    return { status: 'done', message: '沿用已生成的草稿' };
  }
  if (inp.mode === 'new') {
    // 固定管路：draft 只能由生成步骤产出并带管路清单；不接受 agent 手写内容。
    const manPath = path.join(dir, 'draft.manifest.json');
    if (inp.draft_cmd) {
      const env = Object.assign({}, process.env, {
        MARKETING_PRODUCT: inp.product,
        MARKETING_AUDIENCE: inp.audience,
        MARKETING_PLATFORMS: inp.platforms.join(','),
        MARKETING_OUT: draftPath,
        MARKETING_MANIFEST: manPath,
      });
      const r = await new Promise((resolve) => {
        const cp = spawn(inp.draft_cmd, { shell: true, cwd: dir, env, windowsHide: true });
        let err = '';
        cp.stderr.on('data', (d) => { err += d; });
        cp.on('close', (code) => resolve({ code, err }));
        cp.on('error', (e) => resolve({ code: 1, err: String(e.message || e) }));
      });
      if (r.code !== 0 || !fs.existsSync(draftPath)) {
        return { status: 'failed', message: `生成器失败（exit ${r.code}）`, error: r.err.slice(0, 800) };
      }
    } else {
      // 客户端内置写作器：不让 agent 自己写，也不要求新用户配环境变量。
      const gen = await deps.generate({
        product: inp.product, audience: inp.audience, platforms: inp.platforms,
      });
      if (!gen || !gen.ok) {
        if (gen && gen.human) {
          return { status: 'needs_human', message: '写作模型 key 未就绪', actions: [gen.human] };
        }
        return { status: 'failed', message: '内置写作失败',
                 error: String((gen && gen.error) || '').slice(0, 500) };
      }
      fs.writeFileSync(draftPath, gen.markdown);
      fs.writeFileSync(manPath, JSON.stringify(gen.manifest, null, 2));
    }
    if (!fs.existsSync(manPath)) {
      return { status: 'failed', message: '生成步骤没有产出管路清单（draft.manifest.json）',
               error: 'new 模式只接受生成管线的产物，拒绝手写稿' };
    }
    let man;
    try { man = JSON.parse(fs.readFileSync(manPath, 'utf8')); }
    catch (e) { return { status: 'failed', message: '管路清单不是合法 JSON', error: e.message }; }
    if (!man || !man.qid) {
      return { status: 'failed', message: '管路清单缺 qid', error: JSON.stringify(man).slice(0, 300) };
    }
    state.artifacts.generation = man;
  } else if (inp.file) {
    const md = absolutizeImages(fs.readFileSync(inp.file, 'utf8'), path.dirname(inp.file));
    fs.writeFileSync(draftPath, md);
  } else if (inp.body) {
    fs.writeFileSync(draftPath, absolutizeImages(inp.body, process.cwd()));
  } else {
    return { status: 'needs_input', message: '没有草稿',
             questions: ['--new 走生成管路，或 --file/--body 发布已有内容'] };
  }
  const md = fs.readFileSync(draftPath, 'utf8');
  state.artifacts.draft = draftPath;
  state.artifacts.title = readTitle(md, inp.product);
  return { status: 'done', message: `草稿就绪：${state.artifacts.title}` };
}

async function stepAssets(state, deps) {
  const inp = state.inputs;
  const draft = state.artifacts.draft;
  let md = draft && fs.existsSync(draft) ? fs.readFileSync(draft, 'utf8') : '';
  // 正文里的 Markdown 图片：发布腿会把相对路径内联成 data URI（articlefile 已实现）。
  let bodyImgs = [...md.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]);
  const baseDir = draft ? path.dirname(draft) : process.cwd();
  const missing = bodyImgs.filter((src) => {
    if (/^(https?:|data:)/i.test(src)) return false;
    try { return !fs.existsSync(path.resolve(baseDir, decodeURIComponent(src))); }
    catch (_) { return true; }
  });
  if (missing.length) {
    return {
      status: 'needs_input',
      message: '正文引用的本地图片找不到（发布腿会内联相对路径）',
      questions: [`补齐图片或改成公网 URL：${missing.slice(0, 5).join(', ')}`],
    };
  }
  const urlImgs = inp.images.filter((x) => !isUrl(x));
  if (urlImgs.length) {
    return {
      status: 'needs_input',
      message: '--images 只接受公网 URL；正文里的本地图片可直接写相对路径，由发布腿内联',
      questions: [`把 --images 换成公网 URL：${urlImgs.join(', ')}`],
    };
  }
  // 新建文稿且正文没图：用设置里的生图 key 自动配一张（失败/无 key 都显式记录）。
  if (inp.mode === 'new' && !bodyImgs.length && deps && deps.generateImage) {
    const outPath = path.join(baseDir, 'assets', 'gen1.jpg');
    const prompt = `为文章《${state.artifacts.title || inp.product}》生成一张简洁专业的场景示意图，`
      + `主题：${inp.product}；画面中不要出现任何文字、字母或数字。`;
    const g = await deps.generateImage({ prompt, outPath, size: '1K', aspect: '16:9' });
    if (g && g.ok) {
      const rel = path.relative(baseDir, outPath).split(path.sep).join('/');
      md = md.replace(/\s*$/, '') + `\n\n![配图](${rel})\n`;
      fs.writeFileSync(draft, md);
      bodyImgs = bodyImgs.concat(rel);
    } else if (g && g.no_key) {
      state.warnings = (state.warnings || []).concat('未配置生图 key，本次按纯文本提交');
    } else if (g) {
      state.warnings = (state.warnings || []).concat(
        `配图生成失败：${String(g.error || '').slice(0, 120)}`);
    }
  }
  state.artifacts.assets = {
    body_images: bodyImgs.length,
    provided_urls: inp.images,
    cover_url: inp.cover_url || null,
  };
  if (!bodyImgs.length && !inp.images.length) {
    state.warnings = (state.warnings || []).concat('无正文图：本次按纯文本提交（显式记录，不静默）');
  }
  return {
    status: 'done',
    message: bodyImgs.length ? `正文图片 ${bodyImgs.length} 张（将内联上传）` : '纯文本稿',
  };
}

async function stepPreview(state) {
  const dir = runDir(state.run_id);
  const draft = state.artifacts.draft;
  const preview = path.join(dir, 'preview.md');
  fs.writeFileSync(preview, fs.readFileSync(draft, 'utf8'));
  state.artifacts.preview = preview;
  if (!state.inputs.confirm) {
    return {
      status: 'needs_human',
      message: `预览已生成：${preview}。确认稿子后再继续。`,
      actions: [{ kind: 'confirm', message: '确认稿子和平台后继续发布', preview }],
      resume_hint: '--confirm',
    };
  }
  return { status: 'done', message: '预览已确认' };
}

function platformLoginUrl(id) {
  const conf = formats.platformConf(id) || {};
  return conf.login_url || '';
}

async function stepLogin(state, deps) {
  let status;
  try { status = await deps.getStatus(); } catch (e) {
    return { status: 'failed', message: `读取本地客户端状态失败：${e.message}` };
  }
  const svc = (status && status.services) || {};
  const logged = (status && status.platforms) || {};
  const platforms = state.inputs.platforms;
  const actions = [];
  // 本机 worker 只轮询它配置的账号（如 acc2）；默认 default 会让 job 永远 queued。
  const workerAccounts = ((svc.worker || {}).account_ids) || [];
  if (state.inputs.account_id === 'default' && workerAccounts.length) {
    state.inputs.account_id = String(workerAccounts[0]);
    state.warnings = (state.warnings || []).concat(
      `发布账号自动采用本机 worker 的账号：${state.inputs.account_id}`);
  }
  if (!((svc.chrome || {}).extension_loaded)) {
    actions.push({
      kind: 'authorization', platform: 'chrome',
      message: '专用 Chrome 的扩展未连接：先运行 srvprice-client up / chrome',
      url: '',
    });
  }
  for (const p of platforms) {
    const entry = logged[p];
    if (entry && entry.authenticated === false) {
      actions.push({
        kind: 'login', platform: p,
        message: `请在专用 Chrome 里登录 ${p}`,
        url: platformLoginUrl(p),
      });
    }
  }
  if (actions.length) {
    return { status: 'needs_human', message: '还有平台没登录/扩展没连上', actions };
  }
  return { status: 'done', message: '平台登录态已就绪' };
}

async function stepSubmit(state, deps) {
  const inp = state.inputs;
  const args = ['publish', '--file', state.artifacts.draft, '--wait', '--json',
    '--account-id', inp.account_id, '--wait-timeout', String(inp.wait_timeout)];
  if (inp.platforms.length) args.push('--platforms', inp.platforms.join(','));
  if (inp.draft_only) args.push('--draft-only');
  const r = await deps.publish(args);
  if (!r || typeof r !== 'object') {
    return { status: 'failed', message: '发布命令没有返回可解析的 JSON', error: String(r).slice(0, 300) };
  }
  state.submit = r;
  const human = r.human_actions || [];
  if (human.length) {
    return { status: 'needs_human', message: '发布过程中需要人工处理', actions: human };
  }
  if (!r.ok) {
    const failed = (r.jobs || []).filter((j) => j.status === 'failed');
    return {
      status: 'failed',
      message: failed.length ? `有 ${failed.length} 个平台失败` : '发布未成功',
      error: failed.map((j) => `${j.platform}: ${j.note || ''}`).join('；').slice(0, 500),
      jobs: r.jobs || [],
    };
  }
  return { status: 'done', message: `已提交 ${(r.jobs || []).length} 个平台` };
}

async function stepVerify(state, deps) {
  const jobs = (state.submit && state.submit.jobs) || [];
  const items = [];
  for (const j of jobs) {
    const item = { platform: j.platform, status: j.status, url: j.url || null };
    if (j.status === 'published' && j.url) {
      item.url_ok = await deps.verifyUrl(j.url);
      item.verify = item.url_ok ? 'ok' : 'url_failed';
    } else if (j.status === 'drafted') {
      item.verify = 'draft_not_public';
    } else {
      item.verify = 'skipped';
    }
    items.push(item);
  }
  state.verify = { items, checked: items.filter((i) => i.verify !== 'skipped' && i.verify !== 'draft_not_public').length };
  return { status: 'done', message: `验证完成：${state.verify.checked} 个公开页` };
}

async function stepReport(state) {
  const dir = runDir(state.run_id);
  const mdPath = path.join(dir, 'report.md');
  const jobs = (state.submit && state.submit.jobs) || [];
  const lines = [
    `# 营销发布报告 ${state.inputs.product || ''}`.trim(),
    '', `- 标题：${state.artifacts.title || ''}`,
    `- 平台：${state.inputs.platforms.join(', ') || '(默认)'}`,
    `- 图片：${(state.inputs.images || []).length}；封面：${state.inputs.cover_url || '无'}`,
    `- 提交：${jobs.length} 个任务`,
  ];
  for (const j of jobs) {
    lines.push(`  - ${j.platform}: ${j.status}${j.url ? ' ' + j.url : ''}${j.note ? ' — ' + j.note : ''}`);
  }
  if ((state.warnings || []).length) lines.push(`- 警告：${state.warnings.join('；')}`);
  fs.writeFileSync(mdPath, lines.join('\n') + '\n');
  state.artifacts.report = mdPath;
  return { status: 'done', message: `报告：${mdPath}` };
}

const STEP_FNS = {
  intake: stepIntake,
  facts: stepFacts,
  draft: stepDraft,
  assets: stepAssets,
  preview: stepPreview,
  login: stepLogin,
  submit: stepSubmit,
  verify: stepVerify,
  report: stepReport,
};

function defaultDeps() {
  return {
    getStatus: async () => {
      const r = await runNode(['status', '--json'], 60000);
      return extractJson(r.stdout) || {};
    },
    publish: async (args) => {
      const r = await runNode(args, 900000);
      const obj = extractJson(r.stdout);
      if (!obj) return { ok: false, error: (r.stderr || r.stdout || '').slice(0, 500) };
      return obj;
    },
    verifyUrl: httpOk,
    generate: (opts) => require('./marketing_llm').generate(opts),
    generateImage: (opts) => require('./marketing_image').generate(opts),
    entitlementApi: require('./marketing_api'),
  };
}

function envelope(state, status, step, message, extra = {}) {
  const out = {
    ok: status === 'done',
    status,
    step,
    run_id: state.run_id,
    plain_message: message,
    artifacts: state.artifacts || {},
    state_file: stateFile(state.run_id),
    warnings: state.warnings || [],
  };
  if (status === 'needs_input') {
    out.questions = extra.questions || [];
    out.next_action = {
      type: 'needs_input',
      questions: out.questions,
      resume: `srvprice-client marketing run --resume ${state.run_id} <answers>`,
    };
  } else if (status === 'needs_human') {
    out.human_actions = extra.actions || [];
    out.next_action = {
      type: 'human_gates',
      actions: out.human_actions,
      resume: `srvprice-client marketing run --resume ${state.run_id}${extra.resume_hint ? ' ' + extra.resume_hint : ''}`,
    };
  } else if (status === 'failed') {
    out.error = extra.error || message;
    out.next_action = { type: 'failed', error: out.error };
  } else {
    out.next_action = { type: 'report', report: state.artifacts.report || null };
  }
  if (extra.jobs) out.jobs = extra.jobs;
  return out;
}

async function run(opts = {}, deps = {}) {
  const d = Object.assign(defaultDeps(), deps);
  let state;
  if (opts.resume) {
    state = loadState(String(opts.resume));
    state.inputs = resumeInputs(state.inputs, opts);
  } else {
    state = {
      run_id: newRunId(),
      pipeline: 'marketing.publish',
      registry_version: require('./capabilities').version(),
      created_at: now(),
      updated_at: now(),
      status: 'running',
      step: 'intake',
      inputs: normalizeInputs(opts),
      steps: {},
      artifacts: {},
      warnings: [],
      entitlement: null,
      entitlement_reserved: false,
    };
  }
  saveState(state);
  const order = pipeline.stepIds();
  for (const step of order) {
    if (state.steps[step] && state.steps[step].status === 'done') continue;
    // 新建文稿在 draft 前必须从服务端预扣额度；本地不记额度。
    if (step === 'draft' && state.inputs.mode === 'new' && !state.entitlement_reserved) {
      const ent = await d.entitlementApi.reserve(state.run_id);
      if (!ent || !ent.ok) {
        const loginIssue = ent && ['no_session', 'session_expired'].includes(ent.error);
        const url = loginIssue
          ? 'https://www.srvprice.com/login'
          : ((ent && ent.entitlement && ent.entitlement.upgrade && ent.entitlement.upgrade.url)
            || 'https://www.srvprice.com/account#plan');
        const status = loginIssue || (ent && ent.error === 'quota_exhausted')
          ? 'needs_human' : 'failed';
        state.status = status;
        saveState(state);
        return envelope(state, status, 'draft',
          loginIssue ? '需要登录 srvprice 账号才能使用生成额度'
            : (ent && ent.error === 'quota_exhausted' ? '免费 10 篇已用完' : '额度预扣失败'),
          { actions: status === 'needs_human' ? [{
            kind: loginIssue ? 'login' : 'upgrade',
            platform: 'srvprice',
            message: loginIssue ? '请先运行 srvprice-client login 登录 srvprice 账号'
              : '免费额度已用完：¥29/月解锁不限量生成 + 邮件/用量提醒',
            url,
          }] : [], error: ent && ent.error });
      }
      state.entitlement_reserved = true;
      state.entitlement = ent.entitlement || state.entitlement;
      saveState(state);
    }
    state.step = step;
    state.status = 'running';
    saveState(state);
    let res;
    try {
      res = await STEP_FNS[step](state, d);
    } catch (e) {
      res = { status: 'failed', message: `${step} 异常：${e.message}`, error: String(e.stack || e).slice(0, 800) };
    }
    if (step === 'draft' && state.inputs.mode === 'new' && state.entitlement_reserved) {
      const fin = res.status === 'done'
        ? await d.entitlementApi.commit(state.run_id)
        : await d.entitlementApi.refund(state.run_id);
      state.entitlement_reserved = false;
      if (fin && fin.entitlement) state.entitlement = fin.entitlement;
      if (!fin || !fin.ok) {
        state.warnings = (state.warnings || []).concat(
          `额度${res.status === 'done' ? ' commit' : ' refund'} 失败：${(fin && fin.error) || 'unknown'}`);
      }
      saveState(state);
    }
    state.steps[step] = { status: res.status, at: now(), message: res.message };
    if (res.status !== 'done') {
      state.status = res.status;
      saveState(state);
      return envelope(state, res.status, step, res.message, res);
    }
    saveState(state);
  }
  state.status = 'done';
  saveState(state);
  return envelope(state, 'done', 'report', '营销发布管路完成');
}

module.exports = { run, loadState, listRuns, stateFile, runDir, normalizeInputs };
