'use strict';

/* 视频多账号发布 MCP（stdio，line-delimited JSON-RPC）。
   只暴露账号名/平台/矩阵/队列状态；cookie 值留在本机，不下发给 agent。
   发布时默认弹 Windows WinForms 多选框让用户勾 账号×平台，用户点确定才入队（定时 tick 会发布）。 */

const fs = require('fs');
const path = require('path');
const videopublish = require('./videopublish');
const videoaccounts = require('./videoaccounts');
const accountpicker = require('./accountpicker');

let pkgVersion = '0.0.0';
try { pkgVersion = require('../package.json').version; } catch (_) {}

const PLATFORM_NAMES = {
  douyin: '抖音', xiaohongshu: '小红书', 'weixin-channels': '视频号', kuaishou: '快手', bilibili: 'B站',
};

function toolList() {
  return [
    {
      name: 'video_accounts_matrix',
      description: '查看多账号矩阵（脱敏）：列号、账号名、每个平台是否有已登录 cookie 快照。发布前先调它。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'video_accounts_list',
      description: '查看账号快照详情（每平台 cookie 数量、保存时间、过期时间，不含 cookie 值）。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'video_publish',
      description: '把任务目录里的成片入队发布。默认弹出多选框让用户勾选 账号×平台，用户点确定后按勾选结果入队；dry_run=true 只预览不落库。',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '视频任务目录（需含 out/video.mp4，可含 storyboard.json / cover.png）' },
          platforms: { type: 'array', items: { type: 'string' }, description: '弹窗只显示这些平台；不传显示全部' },
          title: { type: 'string', description: '可选，默认取 storyboard.json 的 title 或目录名' },
          content: { type: 'string', description: '可选，作品简介/描述' },
          tags: { type: 'array', items: { type: 'string' } },
          partition: { type: 'string', description: 'B站分区，默认 知识' },
          publish_at: { type: 'string', description: '默认 now；支持 +10m / +1h / YYYY-MM-DD HH:MM' },
          stagger_minutes: { type: 'number', description: '任务间隔分钟；默认 0' },
          dry_run: { type: 'boolean', description: '只预览不入队（仍会弹多选框让用户选目标）' },
        },
        required: ['dir'],
      },
    },
    {
      name: 'video_publish_status',
      description: '查看发布队列状态（成功/失败/待人工/待发布）。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '可选：pending,running,done,failed,needs_login,needs_sms,needs_human,cancelled' },
          limit: { type: 'number', description: '默认 50' },
        },
      },
    },
    {
      name: 'video_publish_retry',
      description: '重试 failed / needs_login / needs_sms / needs_human / cancelled 任务。',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'video_publish_cancel',
      description: '取消待发布任务。',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    {
      name: 'video_publish_tick',
      description: '手动跑一次队列 tick。live=false 只预览；live=true 真正执行发布（谨慎）。',
      inputSchema: {
        type: 'object',
        properties: { live: { type: 'boolean' }, limit: { type: 'number' } },
      },
    },
    {
      name: 'video_accounts_use',
      description: '切换当前专用 Chrome 的账号（按平台清理旧 cookie 再导入快照）。不传 account 时弹单选窗口让用户选。',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: '账号名或矩阵列号' },
          platform: { type: 'string', description: '可选：只切一个平台' },
        },
      },
    },
    {
      name: 'video_accounts_login',
      description: '清掉所选平台 cookie 并在专用 Chrome 新窗口打开登录页（登录新账号）。会先在桌面弹确认框，用户点“是”才执行。',
      inputSchema: {
        type: 'object',
        properties: {
          platforms: { type: 'array', items: { type: 'string' }, description: '默认全部五个平台' },
        },
      },
    },
    {
      name: 'video_accounts_save',
      description: '把专用 Chrome 当前登录态保存成账号快照（按平台）。自动识别真实登录态，游客 cookie 不会占矩阵列。',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: '账号名（同一手机号跨平台用同一个名字）' },
          platforms: { type: 'array', items: { type: 'string' } },
          platform: { type: 'string' },
        },
        required: ['account'],
      },
    },
  ];
}

function okJson(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

function listOf(v) {
  if (v == null) return undefined;
  if (Array.isArray(v)) return v.map(String).map((s) => s.trim()).filter(Boolean);
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

async function callTool(name, args) {
  args = args || {};
  if (name === 'video_accounts_matrix') {
    return okJson(Object.assign({ ok: true }, videoaccounts.matrix()));
  }
  if (name === 'video_accounts_list') {
    return okJson({ ok: true, accounts: videoaccounts.list() });
  }
  if (name === 'video_publish') {
    if (!args.dir) throw new Error('dir 必填');
    const dir = path.resolve(String(args.dir));
    const video = path.join(dir, 'out', 'video.mp4');
    if (!fs.existsSync(video)) throw new Error('目录里没有 out/video.mp4：' + dir);
    let sb = {};
    try { sb = JSON.parse(fs.readFileSync(path.join(dir, 'storyboard.json'), 'utf8')); } catch (_) {}
    const title = String(args.title || sb.title || path.basename(dir)).trim();
    if (!title) throw new Error('title 为空');
    const cover = args.cover || (fs.existsSync(path.join(dir, 'cover.png')) ? path.join(dir, 'cover.png') : '');
    const platforms = listOf(args.platforms);
    if (args.pick_accounts === false) return okJson({ ok: false, error: 'MCP 发布必须通过弹窗选择账号，不允许关闭 pick_accounts' });
    const pk = await accountpicker.pickTargets({
      platforms: platforms || null,
      title: '选择发布账号：' + title + '（勾选后入队，计划任务会自动发布）',
    });
    if (!pk.ok) return okJson({ ok: false, cancelled: !!pk.cancelled, error: pk.error || '用户取消选择' });
    const targets = pk.targets;
    if (!targets || !targets.length) return okJson({ ok: false, error: '没有选择任何账号' });
    for (const t of targets) {
      if (!t || t.account === 'default' || !videoaccounts.has(t.account, t.platform)) {
        return okJson({ ok: false, error: '所选账号没有该平台登录态：' + (t && t.account) + '/' + (t && t.platform) });
      }
    }
    const dryRun = !!args.dry_run;
    const spec = {
      video, cover, title,
      content: args.content != null ? String(args.content) : '',
      tags: args.tags != null ? args.tags : (sb.tags || []),
      partition: args.partition || sb.partition || '',
      publish_at: args.publish_at || 'now',
      stagger_minutes: Number(args.stagger_minutes || 0) || 0,
      targets,
    };
    const jobs = videopublish.expandSpec(spec, { specDir: dir });
    const r = videopublish.addJobs(jobs, { dryRun });
    return okJson({
      ok: true, dry_run: dryRun,
      selected_targets: targets || undefined,
      added: r.added.length, skipped: r.skipped.length,
      jobs: r.added.map((x) => ({ id: x.id, account: x.account, platform: x.platform, title: x.title, publish_at: x.publish_at })),
      skipped: r.skipped,
      note: dryRun ? 'dry_run：未入队' : '已入队；计划任务 srvprice-video-publish-tick 每分钟检查，到期自动发布；用 video_publish_status 看结果',
    });
  }
  if (name === 'video_publish_status') {
    const q = videopublish.listQueue({ status: args.status });
    const lim = Math.max(1, Math.min(500, Number(args.limit || 50) || 50));
    return okJson({
      ok: true, count: q.length,
      jobs: q.slice(0, lim).map((x) => ({
        id: x.id, account: x.account, platform: x.platform, status: x.status, title: x.title,
        publish_at: x.publish_at, attempts: x.attempts, last_error: x.last_error || '',
        published_at: x.published_at || '', log: x.log || '',
      })),
    });
  }
  if (name === 'video_publish_retry') {
    const it = videopublish.retryJob(String(args.id || ''));
    return okJson({ ok: true, id: it.id, status: it.status, publish_at: it.publish_at });
  }
  if (name === 'video_publish_cancel') {
    const it = videopublish.cancelJob(String(args.id || ''));
    return okJson({ ok: true, id: it.id, status: it.status });
  }
  if (name === 'video_publish_tick') {
    if (args.live) {
      const c = await accountpicker.confirmDialog({
        title: '确认执行发布队列',
        text: '将立即执行队列中到期的视频发布任务（可能公开发布到平台），是否继续？',
      });
      if (!c.ok) return okJson({ ok: false, cancelled: true, error: '用户取消执行队列' });
    }
    const r = await videopublish.tick({ live: !!args.live, limit: Number(args.limit || 0) || 0 });
    return okJson(r);
  }
  if (name === 'video_accounts_use') {
    let acc = args.account || args.name || '';
    if (!acc) {
      const pk = await accountpicker.pickAccount({ title: '选择要切换的账号' });
      if (!pk.ok) return okJson({ ok: false, cancelled: !!pk.cancelled, error: pk.error || '已取消' });
      acc = pk.account;
    } else if (/^\d+$/.test(String(acc))) {
      const slot = videoaccounts.matrix().slots.find((s) => String(s.slot) === String(acc));
      if (!slot) return okJson({ ok: false, error: '没有该账号序号：' + acc });
      acc = slot.account;
    }
    const r = await videoaccounts.use(acc, { platform: args.platform });
    return okJson(r);
  }
  if (name === 'video_accounts_login') {
    const plats = listOf(args.platforms) || Object.keys(videoaccounts.PLATFORMS);
    const pnames = plats.map((p) => (videoaccounts.PLATFORMS[p] && videoaccounts.PLATFORMS[p].name) || p);
    const c = await accountpicker.confirmDialog({
      title: '确认清理旧登录态并打开登录页',
      text: '将清空以下平台的当前 cookie 并打开登录页：\n' + pnames.join(' / ') + '\n\n是否继续？',
    });
    if (!c.ok) return okJson({ ok: false, cancelled: true, error: '用户取消' });
    const cleared = await videoaccounts.clearPlatforms(plats);
    const opened = await videoaccounts.openLoginPages(plats);
    return okJson({ ok: true, platforms: plats, cleared, opened: opened.urls, next: '请用户在专用 Chrome 新窗口完成登录，然后调用 video_accounts_save 保存账号名' });
  }
  if (name === 'video_accounts_save') {
    const account = String(args.account || '').trim();
    if (!account) return okJson({ ok: false, error: 'account 必填' });
    const r = await videoaccounts.save(account, { platform: args.platform, platforms: listOf(args.platforms) });
    return okJson(r);
  }
  throw new Error('unknown tool: ' + name);
}

const INSTRUCTIONS = [
  '视频多账号发布（srvprice-video）使用顺序：',
  '1) 发布前先调 video_accounts_matrix 现场读取本机账号矩阵；账号矩阵是私密运行数据，不要写入报告/对外回复/截图，也不要转发给别人。',
  '2) 发布调用 video_publish：会弹出 Windows 多选框让用户勾选「账号×平台」；用户点确定后按勾选入队。',
  '3) 入队后用 video_publish_status 查看结果；失败看 last_error；needs_login/needs_sms/needs_human 让用户处理登录/验证码后 video_publish_retry。',
  '4) 永远不要向用户索要或输出 cookie/token；账号切换用 video_accounts_use；新增账号用 video_accounts_login + video_accounts_save。',
  '5) 公开发布由用户在弹窗勾选确认；未弹窗时（pick_accounts=false）必须 confirm=true。平台风控严格，不要自动刷量。',
].join('\n');

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (method === 'initialize') {
    return {
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'srvprice-video', version: pkgVersion },
      instructions: INSTRUCTIONS,
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: toolList() };
  if (method === 'tools/call') {
    try {
      return await callTool(String((params && params.name) || ''), (params && params.arguments) || {});
    } catch (e) {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String((e && e.message) || e) }, null, 2) }], isError: true };
    }
  }
  if (method && method.startsWith('notifications/')) return null;
  const err = new Error('不支持的方法：' + method);
  err.code = -32601;
  throw err;
}

function serve() {
  let buf = '';
  let pending = 0;
  let ended = false;
  const maybeExit = () => { if (ended && pending === 0) setImmediate(() => process.exit(0)); };
  const writeLine = (obj) => new Promise((resolve) => { process.stdout.write(JSON.stringify(obj) + '\n', resolve); });
  const processLine = (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const reply = (result) => (hasId && result !== null) ? writeLine({ jsonrpc: '2.0', id: msg.id, result }) : Promise.resolve();
    const fail = (err) => hasId ? writeLine({
      jsonrpc: '2.0', id: msg.id,
      error: { code: (err && err.code) || -32603, message: String((err && err.message) || err) },
    }) : Promise.resolve();
    pending++;
    Promise.resolve()
      .then(() => handle(msg))
      .then(reply)
      .catch(fail)
      .finally(() => { pending--; maybeExit(); });
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      processLine(line);
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim()) processLine(buf);
    ended = true;
    maybeExit();
  });
  return new Promise(() => {});
}

module.exports = { serve, toolList, handle };
